// The tools of the native loop, and the one path every call takes through the wall.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { createContext, Script } from 'node:vm';
import { findShell, runShell } from '../proc.ts';
import type { EngineContext, ExtraTool, ToolCall } from '../types.ts';

export interface ToolSpec {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, { type: string; description: string; items?: { type: string } }>; required: string[] };
}

const tool = (name: string, description: string, properties: ToolSpec['parameters']['properties'], required: string[]): ToolSpec => ({
  name,
  description,
  parameters: { type: 'object', properties, required },
});

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const bool = (description: string) => ({ type: 'boolean', description });

export const TOOLS: ToolSpec[] = [
  tool('read_file', 'Read a text file. Each line comes with its number and a tab. A long file comes in pages: the last line says where to go on.', {
    path: str('Path, relative to the project folder.'),
    offset: int('First line to return, from 1.'),
    limit: int('Most lines to return.'),
  }, ['path']),
  tool('edit_file', 'Replace exact text in a file you have read. old_text must occur exactly once, unless replace_all is true. Leave the line numbers out.', {
    path: str('Path, relative to the project folder.'),
    old_text: str('The exact text to replace, with enough lines around it to be unique.'),
    new_text: str('The text to put there.'),
    replace_all: bool('Replace every occurrence.'),
  }, ['path', 'old_text', 'new_text']),
  tool('write_file', 'Create a file, or replace the whole content of one you have read. Folders are created as needed. Prefer edit_file for a change to an existing file.', {
    path: str('Path, relative to the project folder.'),
    content: str('The whole new content.'),
  }, ['path', 'content']),
  tool('search', 'Search file contents with a JavaScript regular expression, line by line. Without a pattern it lists files. Dependency and build folders are skipped.', {
    pattern: str('Regular expression.'),
    path: str('File or folder to search. Default: the project folder.'),
    glob: str('Only files that match, for example *.ts or src/**/*.css.'),
    ignore_case: bool('Ignore upper and lower case.'),
  }, []),
  tool('shell', `Run a command in the project folder with ${findShell().kind === 'bash' ? 'bash (POSIX syntax)' : 'Windows PowerShell'}. Every call starts in the project folder with no input.`, {
    command: str('The command.'),
    timeout_seconds: int('Stop it after this time. Default 300, at most 1800.'),
  }, ['command']),
  tool('ask_user', 'Ask the person a question and wait for the answer. Only for a decision that is theirs and that you cannot settle from the files.', {
    question: str('One clear question.'),
    options: { type: 'array', items: { type: 'string' }, description: 'Answers to choose from, if there are obvious ones.' },
  }, ['question']),
  tool('recall', 'Search the full log of this run, including what is no longer in your context. Or give a handle (out-...) to read the part of a long output that was left out.', {
    query: str('Words to look for.'),
    handle: str('Name of a stored output.'),
    offset: int('With a handle: first character to return, from 0.'),
  }, []),
];

/** These change nothing, so several of them may run at the same time. */
export const READ_ONLY = new Set(['read_file', 'search', 'recall']);

/** Hash of every file as the agent last saw it, by lower-case-safe absolute path. */
export type Seen = Map<string, string>;

const PAGE = 7500; // characters; under the size at which the runner starts to cut output
const SKIP = new Set('.git .hg .svn node_modules .venv venv __pycache__ .next .turbo .cache target dist build out coverage .gradle'.split(' '));
const SECRET_FILE = /^\.env|\.(pem|key|pfx|p12)$|^id_(rsa|dsa|ecdsa|ed25519)$|^\.(npmrc|netrc|pgpass)$|^credentials/i;

const keyOf = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file);
const hashOf = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const slashed = (path: string) => path.replaceAll('\\', '/');

/** A mistake the model can correct. Its text goes back as the result. */
class ToolError extends Error {}

/** Says what is wrong with an input, or nothing. Models do send wrong types and leave fields out. */
export function checkInput(call: ToolCall, extra: ExtraTool[] = []): string | undefined {
  const other = extra.find((t) => t.name === call.name);
  if (other) {
    const missing = Array.isArray(other.schema.required) && other.schema.required.find((name) => call.input[name] === undefined);
    return missing ? `${call.name} needs "${missing}".` : undefined; // its server knows the rest
  }
  const spec = TOOLS.find((t) => t.name === call.name);
  if (!spec) return `There is no tool called "${call.name}". Available: ${[...TOOLS, ...extra].map((t) => t.name).join(', ')}.`;
  const { properties, required } = spec.parameters;
  for (const name of required) if (call.input[name] === undefined || call.input[name] === null) return `${call.name} needs "${name}".`;
  for (const [name, value] of Object.entries(call.input)) {
    const want = properties[name]?.type;
    if (!want) return `${call.name} has no field "${name}". Fields: ${Object.keys(properties).join(', ')}.`;
    if (value === null || value === undefined) continue;
    const ok = want === 'array' ? Array.isArray(value) && value.every((v) => typeof v === 'string') : want === 'integer' ? Number.isInteger(value) && (value as number) >= 0 : typeof value === want;
    if (!ok) return `"${name}" of ${call.name} must be ${want === 'integer' ? 'a whole number from 0' : want === 'array' ? 'a list of strings' : `a ${want}`}.`;
  }
  if (call.name === 'recall' && !call.input.query && !call.input.handle) return 'recall needs a "query" or a "handle".';
  return undefined;
}

/** One call from start to end: shown, judged, run, recorded. Returns what the model gets to see. */
export async function perform(ctx: EngineContext, seen: Seen, call: ToolCall, invalid?: string): Promise<{ ok: boolean; output: string }> {
  ctx.emit({ type: 'tool', call });
  let ok = false;
  let output = invalid ?? checkInput(call, ctx.tools) ?? '';
  let note: string | undefined;
  let durationMs: number | undefined;
  if (!output) {
    const { allow, reason } = await ctx.gate(call);
    if (!allow) output = reason || 'This call was refused.';
    else if (ctx.signal.aborted) output = 'Not run: the run was stopped.';
    else {
      const began = Date.now();
      try {
        ({ ok, output } = await run(ctx, seen, call));
      } catch (e) {
        output = (e as Error).message;
      }
      durationMs = Date.now() - began;
      note = await ctx.afterTool(call, ctx.redact(output));
    }
  }
  output = ctx.redact(stripVTControlCharacters(output)) || '(no output)';
  ctx.emit({ type: 'tool_result', callId: call.callId, ok, output, durationMs });
  return { ok, output: ctx.cap(output) + (note ? `\n\n${note}` : '') };
}

async function run(ctx: EngineContext, seen: Seen, { name, input }: ToolCall): Promise<{ ok: boolean; output: string }> {
  const text = (key: string) => (input[key] as string | undefined) ?? undefined;
  const number = (key: string) => (input[key] as number | undefined) ?? undefined;
  const extra = ctx.tools?.find((t) => t.name === name);
  if (extra) {
    ctx.emit({ type: 'alive', what: 'waiting for a tool' });
    return extra.call(input, ctx.signal);
  }
  const file = resolve(ctx.cwd, text('path') ?? '.');
  switch (name) {
    case 'read_file':
      return done(await readPage(seen, file, number('offset') || 1, number('limit') || Infinity));
    case 'edit_file':
      return done(await edit(seen, file, text('old_text')!, text('new_text')!, input.replace_all === true));
    case 'write_file':
      return done(await write(ctx, seen, file, text('content')!));
    case 'search':
      return done(await search(ctx, file, text('pattern'), text('glob'), input.ignore_case === true));
    case 'shell': {
      const seconds = Math.min(number('timeout_seconds') || 300, 1800);
      const r = await runShell(text('command')!, { cwd: ctx.cwd, timeoutMs: seconds * 1000, signal: ctx.signal, env: ctx.env, onData: () => ctx.emit({ type: 'alive', what: 'running a command' }) });
      const end = r.aborted ? '[stopped by the person]' : r.timedOut ? `[stopped after ${seconds} seconds]` : r.exitCode === 0 ? '' : `[exit code ${r.exitCode ?? 'unknown: it did not start'}]`;
      return { ok: r.exitCode === 0, output: [r.output.trimEnd(), end].filter(Boolean).join('\n') };
    }
    case 'ask_user':
      return done(await ctx.ask(text('question')!, input.options as string[] | undefined));
    case 'recall':
      return done(text('handle') ? ctx.readOutput(text('handle')!, number('offset') ?? 0) : ctx.recall(text('query')!));
  }
  throw new ToolError(`There is no tool called "${name}".`);
}

const done = (output: string) => ({ ok: true, output });

// ---------- files ----------

async function load(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'EISDIR') throw new ToolError('That is a folder, not a file. Use search to list it.');
    throw e;
  }
}

/** Refuses what cannot be written back byte for byte. The byte order mark stays in the text. */
function decode(data: Buffer): string {
  if (!data.includes(0))
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {}
  throw new ToolError('This is not a UTF-8 text file.');
}

async function readPage(seen: Seen, file: string, offset: number, limit: number): Promise<string> {
  const data = await load(file);
  if (!data) throw new ToolError('There is no such file.');
  const text = decode(data);
  seen.set(keyOf(file), hashOf(data));
  if (!data.length) return '(the file is empty)';
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (offset > lines.length) throw new ToolError(`The file has only ${lines.length} lines.`);
  const page: string[] = [];
  let size = 0;
  let at = offset - 1;
  for (; at < lines.length && page.length < limit; at++) {
    const line = lines[at].length > 2000 ? `${lines[at].slice(0, 2000)} [line cut, ${lines[at].length} characters]` : lines[at];
    if (size + line.length > PAGE && page.length) break;
    page.push(`${at + 1}\t${line}`);
    size += line.length + 8;
  }
  if (at < lines.length) page.push(`[lines ${offset} to ${at} of ${lines.length}; go on with offset ${at + 1}]`);
  return page.join('\n');
}

/** The current content, if the agent has seen exactly this. */
async function known(seen: Seen, file: string): Promise<Buffer | undefined> {
  const data = await load(file);
  if (!data) return undefined;
  const last = seen.get(keyOf(file));
  if (!last) throw new ToolError('Read this file first, then change it.');
  if (last !== hashOf(data)) throw new ToolError('This file changed since you read it. Read it again, then change it.');
  return data;
}

async function save(seen: Seen, file: string, text: string): Promise<void> {
  const data = Buffer.from(text);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data);
  seen.set(keyOf(file), hashOf(data));
}

const crlf = (text: string) => text.replace(/\r?\n/g, '\r\n');
const onlyCrlf = (text: string) => text.includes('\r\n') && !/(^|[^\r])\n/.test(text);

async function edit(seen: Seen, file: string, from: string, to: string, all: boolean): Promise<string> {
  const data = await known(seen, file);
  if (!data) throw new ToolError('There is no such file. Use write_file to create it.');
  if (!from) throw new ToolError('old_text is empty.');
  if (from === to) throw new ToolError('old_text and new_text are the same.');
  const text = decode(data);
  // The model sees and sends plain line ends; the file keeps its own.
  const plain = text.includes(from);
  const old = plain ? from : crlf(from);
  const next = !plain || onlyCrlf(text) ? crlf(to) : to;
  const count = text.split(old).length - 1;
  if (!count) throw new ToolError('old_text is not in the file. It must match exactly, spaces included.');
  if (count > 1 && !all) throw new ToolError(`old_text occurs ${count} times. Add lines around it to make it unique, or set replace_all.`);
  await save(seen, file, text.split(old).join(next));
  return count > 1 ? `Changed in ${count} places.` : 'Changed.';
}

async function write(ctx: EngineContext, seen: Seen, file: string, content: string): Promise<string> {
  const data = await known(seen, file);
  const before = data && !data.includes(0) ? data.toString() : '';
  // The model saw placeholders, and a whole new content would put those in place of the real values.
  if (ctx.redact(before) !== before) throw new ToolError('This file holds private values that were hidden from you, so replacing all of it would lose them. Use edit_file on the parts you can see.');
  let text = onlyCrlf(before) ? crlf(content) : content;
  if (before.startsWith('\uFEFF') && !text.startsWith('\uFEFF')) text = `\uFEFF${text}`;
  await save(seen, file, text);
  return data ? 'Replaced.' : 'Created.';
}

/** For callers that know the content by other means (the scripted engine). */
export async function markSeen(seen: Seen, file: string): Promise<void> {
  const data = await load(file);
  if (data) seen.set(keyOf(file), hashOf(data));
}

// ---------- search ----------

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // a folder that cannot be read has nothing to show
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  // Links and junctions report as links here, so they are never followed.
  for (const e of entries) if (e.isFile()) yield join(dir, e.name);
  for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) yield* walk(join(dir, e.name));
}

const lists = new Map<string, { at: number; files: Promise<string[]> }>();

/** Files of a project whose path fits what was typed, best first. */
export async function findFiles(root: string, typed: string): Promise<string[]> {
  let known = lists.get(root);
  if (!known || Date.now() - known.at > 5000) {
    const list = async () => {
      const files: string[] = [];
      for await (const file of walk(root)) if (files.push(slashed(relative(root, file))) >= 20_000) break;
      return files;
    };
    lists.clear(); // one project at a time is enough
    lists.set(root, (known = { at: Date.now(), files: list() }));
  }
  const want = typed.toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
  const rank = (path: string) => {
    const [whole, name] = [path.toLowerCase(), posix.basename(path).toLowerCase()];
    if (name.startsWith(want) || whole.startsWith(want)) return 0;
    if (name.includes(want)) return 1;
    if (whole.includes(want)) return 2;
    let at = 0;
    for (const c of whole) if (c === want[at]) at++;
    return at === want.length ? 3 : 9;
  };
  return (await known.files).map((path) => ({ path, rank: rank(path) })).filter((x) => x.rank < 9)
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || (a.path < b.path ? -1 : 1)).slice(0, 20).map((x) => x.path);
}

async function search(ctx: EngineContext, base: string, pattern?: string, glob?: string, ignoreCase = false): Promise<string> {
  const info = await stat(base).catch(() => undefined);
  if (!info) throw new ToolError('There is no such file or folder.');
  let re: RegExp | undefined;
  try {
    if (pattern) re = new RegExp(pattern, ignoreCase ? 'i' : '');
  } catch (e) {
    throw new ToolError((e as Error).message);
  }
  // A pattern can backtrack for ever, and this process also serves the page. vm is the way to put a time limit on it.
  const box = createContext({ re, lines: [] as string[] });
  const matcher = new Script('lines.flatMap((l, i) => (re.test(l) ? [i] : []))');
  const found: string[] = [];
  const notes: string[] = [];
  let visited = 0;
  let secret = 0;
  let size = 0;
  for await (const file of info.isFile() ? [base] : walk(base)) {
    if (ctx.signal.aborted) break;
    if (++visited > 20_000) {
      notes.push('[stopped after 20000 files; search a smaller folder]');
      break;
    }
    const path = slashed(relative(ctx.cwd, file)) || basename(file);
    const local = slashed(relative(base, file));
    if (glob && ![path, local].some((p) => posix.matchesGlob(glob.includes('/') ? p : posix.basename(p), glob.replace(/^\.\//, '')))) continue;
    let hits = [path];
    if (re) {
      if (!info.isFile() && SECRET_FILE.test(basename(file))) {
        secret++;
        continue;
      }
      const data = await readFile(file).catch(() => undefined);
      if (!data || data.length > 2_000_000 || data.includes(0)) continue;
      box.lines = data.toString().split(/\r?\n/);
      try {
        const at = matcher.runInContext(box, { timeout: 1000 }) as number[];
        hits = at.map((i) => `${path}:${i + 1}: ${box.lines[i].slice(0, 300)}`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new ToolError('This pattern takes too long. Use a simpler one.');
        throw e;
      }
    }
    for (const hit of hits) {
      size += hit.length + 1;
      if (size <= PAGE) found.push(hit);
    }
    if (size > PAGE) {
      notes.push('[more matches left out; narrow the search]');
      break;
    }
  }
  if (secret) notes.push(`[${secret} file${secret > 1 ? 's' : ''} that may hold secrets not searched]`);
  return [...(found.length ? found : ['Nothing found.']), ...notes].join('\n');
}
