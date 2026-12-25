// Plugins: skills, commands, MCP servers and hooks from elsewhere. The home format is the open Agent Plugins standard; packages
// made for Claude Code, Codex, Cursor and Gemini CLI are read into the same shape. Reading one never runs anything.
// A plugin works only after the person switched it on, and that yes is for exactly these files: when one changes, it is off again.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeJson } from './config.ts';
import { connectMcp, type McpServer, type ServerSpec } from './mcp.ts';
import { findProgram, findShell, killTree, safeEnv, start } from './proc.ts';
import type { ExtraTool, ToolCall } from './types.ts';

export type Format = 'agent-plugins' | 'claude' | 'codex' | 'cursor' | 'gemini' | 'mcp.json' | 'folder';
export const FORMATS: Record<Format, string> = {
  'agent-plugins': 'Agent Plugins', claude: 'Claude Code plugin', codex: 'Codex plugin', cursor: 'Cursor plugin', gemini: 'Gemini CLI extension', 'mcp.json': 'MCP server list', folder: 'folder',
};

/** A text the person or the agent can call up by name. Commands and skills differ only in who may call them. */
export interface Skill {
  /** as typed after the slash, with the plugin's name in front when it comes from one */
  name: string;
  description: string;
  hint?: string;
  file: string;
  /** folder with files that belong to it */
  dir: string;
  /** how its placeholders are written */
  dialect: 'claude' | 'opencode' | 'gemini';
  /** the agent may load it by itself */
  auto: boolean;
  /** shown in the menu */
  typed: boolean;
  source: string;
  names?: string[]; // named arguments
}

export type HookEvent = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop';
const EVENTS: HookEvent[] = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

export interface Hook {
  event: HookEvent;
  /** which contract its input and output follow */
  dialect: 'standard' | 'claude';
  command: string;
  args?: string[];
  matcher?: string;
  timeoutMs: number;
}

export interface Plugin {
  key: string;
  name: string;
  title: string;
  version?: string;
  description: string;
  format: Format;
  dir: string;
  where: 'yours' | 'project';
  enabled: boolean;
  /** it was switched on, but its files are not the ones that were agreed to */
  changed: boolean;
  skills: Skill[];
  servers: ServerSpec[];
  hooks: Hook[];
  /** instructions that go to the agent with every run */
  context?: { file: string; text: string };
  /** every program it would start and address it would reach, in words */
  runs: string[];
  /** wrong in the package: that part does not work */
  problems: string[];
  /** correct in the package, but nothing Blackwall can use */
  ignored: string[];
}

type Json = Record<string, any>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const slashed = (p: string) => p.replaceAll('\\', '/');
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));
const read = (file: string) => readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
const isDir = (p: string) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
const isFile = (p: string) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
const folders = (dir: string) => (isDir(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => isDir(join(dir, d.name))).map((d) => d.name).sort() : []);

function json(file: string): Json {
  let v: unknown;
  try {
    v = JSON.parse(read(file));
  } catch (e) {
    throw new Error(`${basename(file)} is not valid JSON: ${words(e)}`);
  }
  if (!isObject(v)) throw new Error(`${basename(file)} must hold an object.`);
  return v;
}

/** A path from a package, which may not lead out of it, also not over a link. */
function inside(root: string, path: unknown, what: string): string {
  if (typeof path !== 'string' || !path) throw new Error(`${what} must be a path.`);
  const full = resolve(root, path);
  const holds = (r: string, f: string) => f === r || f.startsWith(r + sep);
  if (isAbsolute(path) || !holds(resolve(root), full) || (existsSync(full) && !holds(realpathSync.native(root), realpathSync.native(full)))) throw new Error(`${what} leads out of the plugin: ${path}`);
  return full;
}

// ---------- texts ----------

/** The head of a Markdown file. shortcut: flat keys, lists and folded text only, take a YAML library when a real file needs more */
export function frontmatter(text: string): { data: Record<string, string | string[]>; body: string } {
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, string | string[]> = {};
  const plain = (s: string) => s.trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, value] = kv;
    const more: string[] = [];
    while (i + 1 < lines.length && /^(\s+\S|\s*$|- )/.test(lines[i + 1])) more.push(lines[++i]);
    const items = more.filter((l) => /^\s*- /.test(l));
    if (/^[>|][+-]?$/.test(value)) data[key] = more.map((l) => l.trim()).join(value[0] === '>' ? ' ' : '\n').trim();
    else if (!value && items.length) data[key] = items.map((l) => plain(l.replace(/^\s*- /, '')));
    else if (/^\[.*\]$/.test(value)) data[key] = value.slice(1, -1).split(',').map(plain).filter(Boolean);
    else data[key] = plain([value, ...more.map((l) => l.trim())].join(' '));
  }
  return { data, body: text.slice(m[0].length) };
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(', ') : v);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const firstLine = (body: string) => clip(body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '', 160);

function skillsIn(dir: string, source: string, o: { prefix?: string; strict?: boolean; problems?: string[] } = {}): Skill[] {
  return folders(dir).flatMap((name): Skill[] => {
    const file = join(dir, name, 'SKILL.md');
    if (!isFile(file)) return [];
    try {
      const { data, body } = frontmatter(read(file));
      const own = one(data.name) ?? name;
      const description = one(data.description) ?? '';
      if (o.strict && (own !== name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64)) throw new Error('its name must be the name of its folder, in small letters, digits and single hyphens');
      if (o.strict && (!description || description.length > 1024)) throw new Error('it needs a description of at most 1024 characters');
      const said = [description, one(data.when_to_use)].filter(Boolean).join(' ') || firstLine(body);
      return [{ name: (o.prefix ?? '') + name, description: said, hint: one(data['argument-hint']), file, dir: join(dir, name), dialect: 'claude', auto: data['disable-model-invocation'] !== 'true', typed: data['user-invocable'] !== 'false', source, names: listOf(data.arguments) }];
    } catch (e) {
      o.problems?.push(`The skill "${name}" was left out: ${words(e)}.`);
      return [];
    }
  });
}
const listOf = (v: string | string[] | undefined) => (v === undefined ? undefined : Array.isArray(v) ? v : v.split(/[\s,]+/).filter(Boolean));

function commandsIn(dir: string, source: string, o: { prefix?: string; ext?: RegExp; dialect?: Skill['dialect']; join?: string; problems?: string[] } = {}): Skill[] {
  if (!isDir(dir)) return [];
  const ext = o.ext ?? /\.md$/i;
  return readdirSync(dir, { recursive: true }).map((f) => slashed(String(f))).filter((f) => ext.test(f) && isFile(join(dir, f))).sort().flatMap((f): Skill[] => {
    const file = join(dir, f);
    const base = { name: (o.prefix ?? '') + f.replace(ext, '').replaceAll('/', o.join ?? ':'), file, dir, dialect: o.dialect ?? 'claude' as const, auto: false, typed: true, source };
    try {
      if (o.dialect === 'gemini') {
        const { description, prompt } = tomlTexts(read(file));
        if (!prompt) throw new Error('it has no "prompt"');
        return [{ ...base, description: description ?? firstLine(prompt) }];
      }
      const { data, body } = frontmatter(read(file));
      return [{ ...base, description: one(data.description) ?? firstLine(body), hint: one(data['argument-hint']), names: listOf(data.arguments) }];
    } catch (e) {
      o.problems?.push(`The command "${f}" was left out: ${words(e)}.`);
      return [];
    }
  });
}

/** The two texts a Gemini command file holds. shortcut: top-level strings only, which is all its format defines */
export function tomlTexts(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unescape = (s: string) => s.replace(/\\(?:\r?\n\s*|u([0-9a-fA-F]{4})|(.))/g, (_, u, c) => (u ? String.fromCharCode(Number.parseInt(u, 16)) : c === undefined ? '' : ({ n: '\n', t: '\t', r: '\r' })[c as string] ?? c));
  for (const m of text.matchAll(/^([\w-]+)[ \t]*=[ \t]*(?:"""\n?([\s\S]*?)"""|'''\n?([\s\S]*?)'''|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')/gm)) out[m[1]] = m[2] !== undefined ? unescape(m[2]) : (m[3] ?? (m[4] !== undefined ? unescape(m[4]) : m[5]));
  return out;
}

/** Splits typed arguments the way a shell would. */
const argsOf = (text: string) => [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/** The text that goes to the agent when a skill is called. Commands inside it are handed on to the agent, which has to ask; nothing runs here. */
export function expandSkill(skill: Skill, args: string, project: string): string {
  const raw = read(skill.file);
  let body = skill.dialect === 'gemini' ? tomlTexts(raw).prompt : frontmatter(raw).body;
  const given = argsOf(args);
  let used = false;
  const use = (v: string | undefined) => ((used = true), v ?? '');
  const notRun = (cmd: string) => `(run \`${cmd.trim()}\` and use its output)`;
  if (skill.dialect === 'gemini') {
    body = body.replace(/!\{((?:[^{}]|\{[^{}]*\}|\{\{args\}\})*)\}/g, (_, c: string) => notRun(c.replaceAll('{{args}}', args))).replace(/@\{([^}]*)\}/g, (_, p: string) => `(read the file ${p.trim()})`).replaceAll('{{args}}', () => use(args));
  } else {
    body = body.replace(/^```!\n([\s\S]*?)^```/gm, (_, c: string) => notRun(c.trim().replaceAll('\n', '; '))).replace(/(?<![\w`])!`([^`\n]+)`/g, (_, c: string) => notRun(c));
    if (skill.dialect === 'opencode') {
      const top = Math.max(0, ...[...body.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      body = body.replace(/\$(\d+)/g, (_, n: string) => use(Number(n) === top ? given.slice(top - 1).join(' ') : given[Number(n) - 1]));
    } else {
      body = body.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, n: string) => use(given[Number(n)]))
        .replace(/\$(\d+)(?!\w)/g, (_, n: string) => use(given[Number(n)]))
        .replace(/\$\{(?:CLAUDE_SKILL_DIR|CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}/g, () => slashed(skill.dir))
        .replace(/\$\{CLAUDE_PROJECT_DIR\}/g, () => slashed(project));
      for (const [i, name] of (skill.names ?? []).entries()) if (/^\w+$/.test(name)) body = body.replace(new RegExp(`\\$${name}(?!\\w)`, 'g'), () => use(given[i]));
    }
    body = body.replace(/\$ARGUMENTS(?!\w)/g, () => use(args));
  }
  if (args.trim() && !used) body += skill.dialect === 'opencode' ? `\n\n${args}` : `\n\nARGUMENTS: ${args}`;
  return body.trim();
}

// ---------- packages ----------

const SCHEMA = /^https:\/\/agent-plugins\.org\/schemas\/(1\.[01]\.0)\/(plugin|mcp|hooks)\.schema\.json$/;
const NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
const TOP = 'version displayName description author homepage repository license privacyPolicyUrl termsOfServiceUrl keywords extensions $schema name'.split(' ');

interface Draft extends Omit<Plugin, 'key' | 'where' | 'enabled' | 'changed' | 'runs'> {}
const draft = (dir: string, format: Format, m: Json): Draft => ({
  name: String(m.name ?? basename(dir)), title: typeof m.displayName === 'string' ? m.displayName : String(m.name ?? basename(dir)), version: typeof m.version === 'string' ? m.version : undefined,
  description: typeof m.description === 'string' ? clip(m.description, 600) : '', format, dir, skills: [], servers: [], hooks: [], problems: [], ignored: [],
});

function standard(dir: string, m: Json): Draft {
  if (!NAME.test(String(m.name))) throw new Error('plugin.json: "name" must be 1 to 64 small letters, digits, dots and single hyphens.');
  const p = draft(dir, 'agent-plugins', m);
  for (const key of Object.keys(m)) if (!TOP.includes(key)) p.problems.push(`plugin.json has the unknown field "${key}", which is not used.`);
  p.skills = skillsIn(join(dir, 'skills'), p.name, { prefix: `${p.name}:`, strict: true, problems: p.problems });
  part(p, 'mcp.json', () => {
    const file = json(join(dir, 'mcp.json'));
    if (SCHEMA.exec(file.$schema)?.[2] !== 'mcp' || !isObject(file.mcpServers)) throw new Error('mcp.json needs "$schema" of the standard and "mcpServers".');
    for (const [name, raw] of Object.entries(file.mcpServers)) addServer(p, name, () => strictServer(dir, name, raw));
  });
  part(p, 'hooks.json', () => {
    const file = json(join(dir, 'hooks.json'));
    if (SCHEMA.exec(file.$schema)?.[2] !== 'hooks' || !isObject(file.hooks)) throw new Error('hooks.json needs "$schema" of the standard and "hooks".');
    for (const [event, list] of Object.entries(file.hooks)) {
      if (!EVENTS.includes(event as HookEvent) || !Array.isArray(list)) p.problems.push(`hooks.json: "${event}" is not an event of the standard.`);
      else for (const hook of list) {
        if (!isObject(hook) || typeof hook.command !== 'string' || !(hook.args === undefined || (Array.isArray(hook.args) && hook.args.every((a: unknown) => typeof a === 'string')))) p.problems.push(`hooks.json: a hook for ${event} needs a "command" and, if any, a list of "args".`);
        else p.hooks.push({ event: event as HookEvent, dialect: 'standard', command: programIn(dir, hook.command), args: hook.args ?? [], timeoutMs: 60_000 });
      }
    }
  });
  return p;
}

/** Reads one file of a package. When it is broken, the rest of the package still works. */
function part(p: Draft, file: string, work: () => void): void {
  if (!existsSync(join(p.dir, file))) return;
  try {
    work();
  } catch (e) {
    p.problems.push(words(e));
  }
}
const addServer = (p: Draft, name: string, work: () => ServerSpec) => {
  try {
    p.servers.push(work());
  } catch (e) {
    p.problems.push(`The server "${name}" was left out: ${words(e)}`);
  }
};
const programIn = (dir: string, command: string) => (command.startsWith('./') ? inside(dir, command, 'The command') : /[\\/]/.test(command) ? (() => { throw new Error(`The command must be a bare name or start with ./: ${command}`); })() : command);

function strictServer(dir: string, name: string, raw: unknown): ServerSpec {
  if (!isObject(raw)) throw new Error('it must be an object.');
  const fields: Record<string, string[]> = { stdio: ['type', 'command', 'args', 'env', 'cwd', 'extensions'], 'streamable-http': ['type', 'url', 'headers', 'extensions'], sse: ['type', 'url', 'headers', 'extensions'] };
  const known = fields[raw.type];
  if (!known) throw new Error('"type" must be stdio or streamable-http.');
  const odd = Object.keys(raw).find((k) => !known.includes(k));
  if (odd) throw new Error(`it has the unknown field "${odd}".`);
  if (raw.type === 'sse') throw new Error('it uses the old SSE transport, which Blackwall does not speak.');
  if (raw.type !== 'stdio') return { name, type: 'http', url: httpUrl(raw.url), headers: strings(raw.headers, '"headers"') };
  const env = strings(raw.env, '"env"');
  if ('PLUGIN_ROOT' in env || 'PLUGIN_DATA' in env) throw new Error('"env" may not set PLUGIN_ROOT or PLUGIN_DATA.');
  if (typeof raw.command !== 'string' || !raw.command) throw new Error('it needs a "command".');
  if (raw.args !== undefined && !(Array.isArray(raw.args) && raw.args.every((a: unknown) => typeof a === 'string'))) throw new Error('"args" must be a list of texts.');
  return { name, type: 'stdio', command: programIn(dir, raw.command), args: raw.args ?? [], env, cwd: raw.cwd ?? dir };
}
const strings = (v: unknown, what: string): Record<string, string> => {
  if (v === undefined || v === null) return {};
  if (!isObject(v) || !Object.values(v).every((x) => typeof x === 'string')) throw new Error(`${what} must be an object of texts.`);
  return v;
};
function httpUrl(v: unknown): string {
  const url = URL.parse(String(v ?? ''));
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error('it needs a "url".');
  if (url.protocol === 'http:' && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) throw new Error('its address is not encrypted. Only https works, except on this computer.');
  return url.href;
}

/** Servers as Claude Code, Cursor, Gemini and most others write them. */
export function looseServer(name: string, raw: unknown): ServerSpec {
  if (!isObject(raw)) throw new Error('it must be an object.');
  if (raw.type === 'sse') throw new Error('it uses the old SSE transport, which Blackwall does not speak.');
  const url = raw.httpUrl ?? raw.url;
  if (url !== undefined) return { name, type: 'http', url: String(url), headers: strings(raw.headers, '"headers"') };
  if (typeof raw.command !== 'string' || !raw.command) throw new Error('it has neither a "command" nor a "url".');
  if (raw.args !== undefined && !Array.isArray(raw.args)) throw new Error('"args" must be a list.');
  return { name, type: 'stdio', command: raw.command, args: (raw.args ?? []).map(String), env: strings(raw.env, '"env"'), cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined };
}
const serversOf = (p: Draft, file: Json) => {
  for (const [name, raw] of Object.entries(isObject(file.mcpServers) ? file.mcpServers : file)) if (name !== '$schema') addServer(p, name, () => looseServer(name, raw));
};

/** Hooks as Claude Code writes them: groups with a matcher, each with shell commands. */
function claudeHooks(p: Draft, file: Json): void {
  if (Array.isArray(file.modules) && file.modules.length) p.ignored.push('Modules that change the look of Claude Code itself');
  const skipped = new Set<string>();
  for (const [event, groups] of Object.entries(isObject(file.hooks) ? file.hooks : {}))
    for (const group of Array.isArray(groups) ? groups : [])
      for (const h of group?.hooks ?? []) {
        if (!EVENTS.includes(event as HookEvent)) skipped.add(event);
        else if (h?.type !== 'command' || typeof h.command !== 'string') skipped.add(`${event} (${h?.type})`);
        else p.hooks.push({ event: event as HookEvent, dialect: 'claude', command: h.command, matcher: typeof group.matcher === 'string' ? group.matcher : undefined, timeoutMs: (Number(h.timeout) > 0 ? Number(h.timeout) : 60) * 1000 });
      }
  if (skipped.size) p.ignored.push(`Hooks for ${[...skipped].join(', ')}`);
}

/** Claude Code, Codex and Cursor plugins share one layout; the manifest may name other places. */
function familiar(dir: string, format: 'claude' | 'codex' | 'cursor', m: Json): Draft {
  const p = draft(dir, format, m);
  const paths = (v: unknown, fallback: string): string[] => (v === undefined ? [fallback] : (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string').flatMap((x) => {
    try {
      return [inside(dir, x, 'A path in the manifest')];
    } catch (e) {
      p.problems.push(words(e));
      return [];
    }
  }));
  const prefix = `${p.name}:`;
  p.skills = [
    ...paths(m.skills, join(dir, 'skills')).flatMap((d) => skillsIn(d, p.name, { prefix, problems: p.problems })),
    ...paths(m.commands, join(dir, 'commands')).flatMap((d) => commandsIn(d, p.name, { prefix, ...(format === 'cursor' && { ext: /\.(md|mdc|txt)$/i }), problems: p.problems })),
  ];
  if (isObject(m.mcpServers)) serversOf(p, m);
  else for (const f of paths(m.mcpServers, join(dir, format === 'cursor' ? 'mcp.json' : '.mcp.json'))) part(p, relative(dir, f), () => serversOf(p, json(f)));
  if (isObject(m.hooks)) claudeHooks(p, m);
  else if (format !== 'cursor') for (const f of paths(m.hooks, join(dir, 'hooks', 'hooks.json'))) part(p, relative(dir, f), () => claudeHooks(p, json(f)));
  else if (existsSync(join(dir, 'hooks'))) p.ignored.push('Hooks in the format of Cursor');
  for (const [folder, what] of [['agents', 'Helper agents'], ['output-styles', 'Output styles'], ['rules', 'Rules in the format of Cursor'], ['themes', 'Themes'], ['workflows', 'Workflows']] as const) if (isDir(join(dir, folder))) p.ignored.push(what);
  if (existsSync(join(dir, '.lsp.json')) || m.lspServers) p.ignored.push('Language servers');
  if (m.userConfig) p.ignored.push('Settings it asks for when it is installed');
  return p;
}

function gemini(dir: string, m: Json): Draft {
  const p = draft(dir, 'gemini', m);
  p.skills = [...skillsIn(join(dir, 'skills'), p.name, { prefix: `${p.name}:`, problems: p.problems }), ...commandsIn(join(dir, 'commands'), p.name, { prefix: `${p.name}:`, ext: /\.toml$/i, dialect: 'gemini', problems: p.problems })];
  if (isObject(m.mcpServers)) serversOf(p, m);
  const name = typeof m.contextFileName === 'string' ? m.contextFileName : 'GEMINI.md';
  part(p, name, () => (p.context = { file: name, text: read(inside(dir, name, '"contextFileName"')).slice(0, 40_000) }));
  if (isDir(join(dir, 'hooks'))) p.ignored.push('Hooks in the format of Gemini CLI');
  if (isDir(join(dir, 'policies'))) p.ignored.push('Policies');
  if (isDir(join(dir, 'agents'))) p.ignored.push('Helper agents');
  if (m.excludeTools) p.ignored.push('The list of tools to leave out');
  if (m.settings) p.ignored.push('Settings it asks for when it is installed');
  return p;
}

/** Works out what a folder is. The open standard goes first, then the format with the most that Blackwall can use. */
export function readPackage(dir: string): Draft {
  const root = join(dir, 'plugin.json');
  let odd: string | undefined;
  if (isFile(root)) {
    const m = json(root);
    if (SCHEMA.exec(m.$schema)?.[2] === 'plugin') return standard(dir, m);
    odd = 'plugin.json does not name the schema of the Agent Plugins standard';
  }
  for (const format of ['claude', 'codex', 'cursor'] as const) {
    const file = join(dir, `.${format}-plugin`, 'plugin.json');
    if (isFile(file)) return familiar(dir, format, json(file));
  }
  if (isFile(join(dir, 'gemini-extension.json'))) return gemini(dir, json(join(dir, 'gemini-extension.json')));
  if (!odd && (isDir(join(dir, 'skills')) || isDir(join(dir, 'commands')) || isFile(join(dir, '.mcp.json')))) return { ...familiar(dir, 'claude', {}), format: 'folder' };
  throw new Error(odd ? `${odd}, and there is no other manifest.` : 'There is no plugin here: no plugin.json, .claude-plugin, .codex-plugin, .cursor-plugin or gemini-extension.json.');
}

/** One value for everything in a plugin. A link could change what is behind it without a trace, so links are refused. */
export function hashOf(path: string): string {
  const hash = createHash('sha256');
  let files = 0;
  let size = 0;
  const walk = (p: string, name: string) => {
    const info = lstatSync(p);
    if (info.isSymbolicLink()) throw new Error(`It holds a link (${name}), so Blackwall cannot tell when it changes. Put a real copy there.`);
    if (info.isDirectory()) {
      for (const f of readdirSync(p).sort()) if (f !== '.git') walk(join(p, f), name ? `${name}/${f}` : f);
      return;
    }
    if (++files > 20_000 || (size += info.size) > 400 * 1024 * 1024) throw new Error('It is too large to check for changes: more than 20,000 files or 400 MB.');
    hash.update(`${name}\0${info.size}\0`).update(readFileSync(p));
  };
  walk(path, '');
  return hash.digest('hex');
}

// ---------- which there are, and which are on ----------

const show = (command: string, args: string[] = []) => [command, ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
const WHEN: Record<HookEvent, string> = { SessionStart: 'when a run starts', UserPromptSubmit: 'when you send something', PreToolUse: 'before each step of the agent', PostToolUse: 'after each step', Stop: 'when the agent stops' };
const runsOf = (p: Draft): string[] => [
  ...p.servers.map((s) => (s.type === 'http' ? `Talks to ${s.url}` : `Starts ${show(s.command!, s.args)}`)),
  ...p.hooks.map((h) => `Runs ${clip(show(h.command, h.args), 200)} ${WHEN[h.event]}`),
];

export class PluginHost {
  home: string;
  userHome: string;
  constructor(home: string, userHome = homedir()) {
    this.home = home;
    this.userHome = userHome;
  }

  #state(): { enabled: Record<string, string> } {
    const file = join(this.home, 'plugins.json');
    const v = existsSync(file) ? json(file) : {};
    return { enabled: isObject(v.enabled) ? (v.enabled as Record<string, string>) : {} };
  }

  /** Every plugin there is for this project, also broken ones, with the reason. */
  list(root?: string): Plugin[] {
    const { enabled } = this.#state();
    const out: Plugin[] = [];
    const add = (path: string, where: Plugin['where'], make: () => Draft) => {
      const key = `${where === 'yours' ? 'yours' : slashed(resolve(root!)).toLowerCase()}/${basename(path)}`;
      let p: Draft;
      try {
        p = make();
      } catch (e) {
        p = { ...draft(path, 'folder', {}), problems: [words(e)] };
      }
      let on = false;
      if (enabled[key]) {
        try {
          on = hashOf(path) === enabled[key];
        } catch (e) {
          p.problems.push(words(e));
        }
      }
      out.push({ ...p, dir: path, key, where, enabled: on, changed: !!enabled[key] && !on, runs: runsOf(p) });
    };
    const lists = (file: string, where: Plugin['where'], title: string) => {
      if (!isFile(file)) return;
      add(file, where, () => {
        const p = { ...draft(file, 'mcp.json', { name: basename(file) }), title, dir: where === 'project' ? root! : this.home };
        serversOf(p, json(file));
        return p;
      });
    };
    for (const name of folders(join(this.home, 'plugins'))) add(join(this.home, 'plugins', name), 'yours', () => readPackage(join(this.home, 'plugins', name)));
    lists(join(this.home, 'mcp.json'), 'yours', 'Your MCP servers');
    if (root) {
      for (const name of folders(join(root, '.blackwall', 'plugins'))) add(join(root, '.blackwall', 'plugins', name), 'project', () => readPackage(join(root, '.blackwall', 'plugins', name)));
      lists(join(root, '.mcp.json'), 'project', 'MCP servers of this project');
    }
    return out;
  }

  /** By key, or by name when that means only one. */
  find(which: string, root?: string): Plugin {
    const all = this.list(root);
    const hits = all.filter((p) => p.key === which);
    const found = hits.length ? hits : all.filter((p) => p.name === which || p.title.toLowerCase() === which.toLowerCase());
    if (found.length === 1) return found[0];
    throw new Error(found.length ? `There are several plugins called "${which}": ${found.map((p) => p.key).join(', ')}. Use one of these.` : `There is no plugin called "${which}". ${all.length ? `Known: ${all.map((p) => p.name).join(', ')}.` : 'None is installed.'}`);
  }

  enable(which: string, root?: string): Plugin {
    const p = this.find(which, root);
    if (!p.skills.length && !p.servers.length && !p.hooks.length && !p.context) throw new Error(`"${p.name}" has nothing Blackwall can use. ${p.problems[0] ?? p.ignored.join(', ')}`);
    const state = this.#state();
    state.enabled[p.key] = hashOf(p.dir);
    writeJson(join(this.home, 'plugins.json'), state);
    return { ...p, enabled: true, changed: false };
  }

  disable(which: string, root?: string): Plugin {
    const p = this.find(which, root);
    const state = this.#state();
    delete state.enabled[p.key];
    writeJson(join(this.home, 'plugins.json'), state);
    return { ...p, enabled: false, changed: false };
  }

  /** Copies a plugin into Blackwall's own folder. It stays off. */
  add(from: string): Plugin {
    const dir = resolve(from);
    if (!isDir(dir)) throw new Error(`${from} is not a folder. Blackwall installs plugins from a folder on this computer; clone or unpack it first.`);
    const p = readPackage(dir);
    hashOf(dir); // links and size are refused before anything is copied
    const name = p.name.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
    if (!name) throw new Error('The plugin has no usable name.');
    const dest = join(this.home, 'plugins', name);
    if (existsSync(dest)) throw new Error(`"${name}" is installed already. Remove it first: /plugin remove ${name}`);
    mkdirSync(join(this.home, 'plugins'), { recursive: true });
    cpSync(dir, dest, { recursive: true, filter: (f) => basename(f) !== '.git' });
    return this.find(`yours/${name}`);
  }

  remove(which: string): Plugin {
    const p = this.find(which);
    if (p.where !== 'yours' || p.format === 'mcp.json') throw new Error('Only plugins that were copied into Blackwall can be removed here. Delete this one from the project yourself, or switch it off.');
    this.disable(p.key);
    rmSync(p.dir, { recursive: true, force: true });
    return p; // what it saved stays, as it would over an update
  }

  /** Adds servers to your own list. You typed or picked them, so they are on. */
  addServers(servers: Record<string, Json>, imported = false): string[] {
    const file = join(this.home, 'mcp.json');
    const known = existsSync(file) ? json(file) : {};
    const skipped = imported ? Object.keys(servers).filter((name) => Object.hasOwn(known.mcpServers ?? {}, name)) : [];
    if (imported && skipped.length === Object.keys(servers).length) return skipped;
    for (const [name, raw] of Object.entries(servers)) {
      if (!/^[\w.-]{1,40}$/.test(name)) throw new Error(`"${name}" cannot be the name of a server: use letters, digits, dots, - and _.`);
      looseServer(name, raw);
    }
    const before = existsSync(file) && this.list().find((p) => p.key === 'yours/mcp.json');
    const existing = isObject(known.mcpServers) ? known.mcpServers : {};
    writeJson(file, { ...known, mcpServers: imported ? { ...servers, ...existing } : { ...existing, ...servers } });
    // A list that was off stays off: switching it on again is for the person to decide.
    if (imported) this.disable('yours/mcp.json');
    else if (!before || before.enabled) this.enable('yours/mcp.json');
    return skipped;
  }

  removeServer(name: string): void {
    const file = join(this.home, 'mcp.json');
    const known = existsSync(file) ? json(file) : {};
    if (!isObject(known.mcpServers) || !(name in known.mcpServers)) throw new Error(`Your own list has no server called "${name}".`);
    const { enabled } = this.find('yours/mcp.json');
    delete known.mcpServers[name];
    // An empty list cannot be switched on, and would keep the next server off.
    if (!Object.keys(known.mcpServers).length) {
      this.disable('yours/mcp.json');
      return rmSync(file);
    }
    writeJson(file, known);
    if (enabled) this.enable('yours/mcp.json');
  }

  /** Skills and commands that lie in the project or your own folders without a plugin. They are only texts, so they need no yes. */
  loose(root?: string): Skill[] {
    const from = (base: string, own: string): Skill[] => [
      ...skillsIn(join(base, '.claude', 'skills'), `${own}.claude/skills`), ...commandsIn(join(base, '.claude', 'commands'), `${own}.claude/commands`),
      ...skillsIn(join(base, '.agents', 'skills'), `${own}.agents/skills`),
      ...commandsIn(join(base, '.opencode', 'commands'), `${own}.opencode/commands`, { dialect: 'opencode', join: '/' }),
      ...commandsIn(join(base, '.cursor', 'commands'), `${own}.cursor/commands`),
    ];
    const all = [...(root ? from(root, '') : []), ...from(this.userHome, '~/')];
    return [...new Map(all.reverse().map((s) => [s.name, s])).values()].reverse(); // the project's own win
  }

  skills(root?: string): Skill[] {
    return [...this.loose(root), ...this.list(root).filter((p) => p.enabled).flatMap((p) => p.skills)];
  }

  dataDir(p: Plugin): string {
    const dir = join(this.home, 'plugin-data', p.key.replace(/[^\w.-]+/g, '_').slice(-80));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Fills in the places a server's settings may name. A variable nobody set is an error and not an empty text. */
  server(p: Plugin, s: ServerSpec, project: string): ServerSpec {
    const data = this.dataDir(p);
    const root = p.format === 'mcp.json' ? dirname(p.dir) : p.dir;
    const own: Record<string, string> = p.format === 'agent-plugins' ? { PLUGIN_ROOT: root, PLUGIN_DATA: data } : { CLAUDE_PLUGIN_ROOT: root, PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: project, extensionPath: root, workspacePath: project, workspaceFolder: project, '/': sep };
    const put = (t: string) => t.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (all, name: string, or?: string) => {
      if (name in own) return own[name];
      if (p.format === 'agent-plugins') return all;
      const v = process.env[name] ?? or;
      if (v === undefined) throw new Error(`"${s.name}" needs the environment variable ${name}.`);
      return v;
    });
    const each = (r: Record<string, string> = {}) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, put(v)]));
    if (s.type === 'http') return p.format === 'agent-plugins' ? s : { ...s, url: httpUrl(put(s.url!)), headers: each(s.headers) };
    const cwd = s.cwd ? put(s.cwd) : p.format === 'agent-plugins' ? root : project;
    return { ...s, command: p.format === 'agent-plugins' ? s.command : put(s.command!), args: s.args?.map(put), env: { ...each(s.env), PLUGIN_ROOT: root, PLUGIN_DATA: data, ...(p.format !== 'agent-plugins' && { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: project }) }, cwd };
  }

  /** Starts what the plugins that are on bring along, for one run. */
  async open(root: string, o: { cwd: string; runId: string; loose(s: Skill): boolean; problem(text: string): void }): Promise<PluginRun> {
    const all = this.list(root);
    const on = all.filter((p) => p.enabled);
    for (const p of all.filter((p) => p.changed)) o.problem(`The plugin "${p.name}" changed since you switched it on, so it is off. Look at it under Plugins.`);
    const servers: McpServer[] = [];
    const tools: ExtraTool[] = [];
    const taken = new Set<string>();
    await Promise.all(on.flatMap((p) => p.servers.map(async (s) => {
      try {
        const server = await connectMcp(this.server(p, s, o.cwd));
        servers.push(server);
        for (const t of server.tools) {
          let name = toolName(s.name, t.name);
          if (taken.has(name)) name = toolName(`${p.name}-${s.name}`, t.name);
          if (taken.has(name)) continue;
          taken.add(name);
          tools.push({ name, description: clip(t.description ?? '', 2000), schema: t.inputSchema, call: (input, signal) => server.call(t.name, input, signal) });
        }
      } catch (e) {
        o.problem(`The server "${s.name}" of ${p.title} did not start: ${words(e)}`);
      }
    })));
    tools.sort((a, b) => a.name.localeCompare(b.name)); // the same order every time keeps the model's cache warm
    const skills = [...this.loose(root).filter((s) => !s.source.startsWith('~') && o.loose(s)), ...on.flatMap((p) => p.skills)].filter((s) => s.auto).slice(0, 80);
    if (skills.length) tools.unshift(skillTool(skills, o.cwd));
    const context = [
      ...on.flatMap((p) => (p.context ? [`Instructions from the plugin ${p.title} (${p.context.file}):\n${p.context.text}`] : [])),
      skills.length && `Skills. When one fits the task, load it first with the tool "skill" (mcp__blackwall__skill):\n${skills.map((s) => `- ${s.name}: ${clip(s.description, 300)}`).join('\n')}`,
    ].filter(Boolean).join('\n\n');
    return new PluginRun(on.flatMap((p) => p.hooks.map((hook) => ({ hook, plugin: p, data: this.dataDir(p) }))), tools, context, servers, o);
  }
}

/** Model APIs take letters, digits, _ and - and at most 64 of them; the front part is what the wall reads the server from. */
export function toolName(server: string, tool: string): string {
  const name = `mcp__${server.replace(/[^\w-]+/g, '_').replace(/_{2,}/g, '_')}__${tool.replace(/[^\w-]+/g, '_')}`;
  return name.length <= 48 ? name : `${name.slice(0, 41)}_${createHash('sha256').update(name).digest('hex').slice(0, 6)}`; // 16 more come in front of it in Claude Code
}

function skillTool(skills: Skill[], project: string): ExtraTool {
  return {
    name: 'skill', description: 'Load the instructions of a skill, or one of the files that belong to it.',
    schema: { type: 'object', properties: { name: { type: 'string', description: 'Name of the skill.' }, file: { type: 'string', description: 'A file in the folder of the skill that its instructions name. Leave out for the instructions.' } }, required: ['name'] },
    async call({ name, file }) {
      const skill = skills.find((s) => s.name === name) ?? skills.find((s) => s.name.split(':').at(-1) === name);
      if (!skill) return { ok: false, output: `There is no skill called "${name}". Known: ${skills.map((s) => s.name).join(', ')}.` };
      if (file) return { ok: true, output: read(inside(skill.dir, file, 'The file')) };
      const more = readdirSync(skill.dir, { recursive: true }).map((f) => slashed(String(f))).filter((f) => f !== 'SKILL.md' && isFile(join(skill.dir, f))).slice(0, 40);
      return { ok: true, output: `${expandSkill(skill, '', project)}${more.length ? `\n\nFiles of this skill, to load with "file": ${more.join(', ')}` : ''}` };
    },
  };
}

// ---------- hooks ----------

const CLAUDE_NAMES: Record<string, string> = { shell: 'Bash', read_file: 'Read', edit_file: 'Edit', write_file: 'Write', search: 'Grep', ask_user: 'AskUserQuestion', file_change: 'Edit' };
const CLAUDE_FIELDS: Record<string, string> = { path: 'file_path', old_text: 'old_string', new_text: 'new_string' };

export class PluginRun {
  tools: ExtraTool[];
  context: string;
  #hooks: { hook: Hook; plugin: Plugin; data: string }[];
  #servers: McpServer[];
  #o: { cwd: string; runId: string; problem(text: string): void };
  constructor(hooks: PluginRun['hooks'], tools: ExtraTool[], context: string, servers: McpServer[], o: { cwd: string; runId: string; problem(text: string): void }) {
    this.#hooks = hooks;
    this.tools = tools;
    this.context = context;
    this.#servers = servers;
    this.#o = o;
  }
  get hooks() {
    return this.#hooks;
  }

  /** Runs every hook for an event. A no wins; a yes is only "no objection", since the wall decides on its own. A hook that fails is reported and has no say. */
  async fire(event: HookEvent, extra: { prompt?: string; call?: ToolCall; output?: string; again?: boolean } = {}): Promise<{ deny?: string; context: string[] }> {
    const out: { deny?: string; context: string[] } = { context: [] };
    for (const { hook, plugin, data } of this.#hooks) {
      if (hook.event !== event) continue;
      try {
        const said = hook.dialect === 'standard' ? await this.#standard(hook, plugin, data, extra) : await this.#claude(hook, plugin, data, extra);
        if (said?.context) out.context.push(clip(said.context, 20_000));
        if (said?.deny) {
          out.deny = `${said.deny} (from the plugin ${plugin.title})`;
          break;
        }
      } catch (e) {
        this.#o.problem(`A hook of the plugin "${plugin.name}" failed ${WHEN[event]}: ${words(e)}`);
      }
    }
    return out;
  }

  async #standard(hook: Hook, p: Plugin, data: string, x: Parameters<PluginRun['fire']>[1] & object) {
    const { call } = x;
    const body = {
      hook_event_name: hook.event, session_id: this.#o.runId, cwd: this.#o.cwd, ...(x.prompt !== undefined && { prompt: x.prompt }), ...(hook.event === 'Stop' && { continuation_active: !!x.again }),
      ...(call && { tool_use_id: call.callId, tool_name: call.name, tool_input: call.input, ...profileOf(call, this.#o.cwd) }), ...(x.output !== undefined && { tool_output: x.output }),
    };
    const program = findProgram(hook.command, hook.args);
    const r = await exec(program.file, program.args, { cwd: p.dir, env: safeEnv({ PLUGIN_ROOT: p.dir, PLUGIN_DATA: data }), ...program.options }, JSON.stringify(body), hook.timeoutMs);
    if (r.code !== 0) throw new Error(`exit code ${r.code ?? 'none, it was stopped'}${r.err ? `, ${r.err}` : ''}`);
    if (!r.out.trim()) return undefined;
    const said = JSON.parse(r.out);
    if (!isObject(said) || !Object.keys(said).length) throw new Error('it must print nothing or one JSON object with an answer.');
    const deny = said.decision === 'deny' || (hook.event === 'Stop' && said.decision === 'continue') ? String(said.reason ?? 'It gave no reason.') : undefined;
    return { deny, context: typeof said.additional_context === 'string' ? said.additional_context : undefined };
  }

  async #claude(hook: Hook, p: Plugin, data: string, x: Parameters<PluginRun['fire']>[1] & object) {
    const { call } = x;
    const name = call && (CLAUDE_NAMES[call.name] ?? call.name);
    if (hook.matcher && hook.matcher !== '*' && !new RegExp(`^(?:${hook.matcher})$`).test(hook.event === 'SessionStart' ? 'startup' : (name ?? ''))) return undefined;
    const input = call && Object.fromEntries(Object.entries(call.input).map(([k, v]) => [CLAUDE_FIELDS[k] ?? k, k === 'path' && typeof v === 'string' ? resolve(this.#o.cwd, v) : v]));
    const body = {
      session_id: this.#o.runId, transcript_path: '', cwd: this.#o.cwd, permission_mode: 'default', hook_event_name: hook.event, ...(hook.event === 'SessionStart' && { source: 'startup' }), ...(x.prompt !== undefined && { prompt: x.prompt }),
      ...(call && { tool_name: name, tool_input: input, tool_use_id: call.callId }), ...(x.output !== undefined && { tool_response: x.output }), ...(hook.event === 'Stop' && { stop_hook_active: !!x.again }),
    };
    const shell = findShell();
    const own = { CLAUDE_PLUGIN_ROOT: p.dir, CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: this.#o.cwd };
    const command = hook.command.replace(/\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR)\}/g, (_, k: keyof typeof own) => slashed(own[k]));
    const r = await exec(shell.file, shell.args(command), { cwd: this.#o.cwd, env: safeEnv(own) }, JSON.stringify(body), hook.timeoutMs);
    if (r.code === 2) return { deny: r.err || 'It gave no reason.' };
    if (r.code !== 0) throw new Error(`exit code ${r.code ?? 'none, it was stopped'}${r.err ? `, ${r.err}` : ''}`);
    let said: Json | undefined;
    try {
      const v = JSON.parse(r.out);
      if (isObject(v)) said = v;
    } catch {}
    if (!said) return /^(SessionStart|UserPromptSubmit)$/.test(hook.event) && r.out.trim() ? { context: r.out.trim() } : undefined;
    const special = said.hookSpecificOutput ?? {};
    const no = said.decision === 'block' || special.permissionDecision === 'deny' || special.permissionDecision === 'ask';
    return { deny: no ? String(said.reason ?? special.permissionDecisionReason ?? 'It gave no reason.') : undefined, context: typeof special.additionalContext === 'string' ? special.additionalContext : undefined };
  }

  close(): void {
    for (const s of this.#servers) s.close();
  }
}

/** A call in the neutral words of the standard, where there are some for it. */
function profileOf(call: ToolCall, cwd: string): object {
  const i = call.input;
  const name = call.name.toLowerCase();
  const path = i.file_path ?? i.path ?? i.notebook_path;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
  const profile = (n: string, input: object) => ({ tool_profile: { name: n, input } });
  if (mcp) return profile('mcp', { name: mcp[2], arguments: i });
  if (typeof i.command === 'string') return profile('shell', { command: i.command });
  if (/^(read_file|read)$/.test(name) && typeof path === 'string') return profile('file.read', { path: resolve(cwd, path) });
  if (/^(edit_file|write_file|edit|write|multiedit|notebookedit)$/.test(name) && typeof path === 'string') return profile('file.modify', { operations: [{ kind: /^write/.test(name) ? 'write' : 'edit', path: resolve(cwd, path) }] });
  if (name === 'file_change' && Array.isArray(i.changes)) return profile('file.modify', { operations: i.changes.map((c: any) => ({ kind: c?.kind === 'delete' ? 'delete' : 'write', path: resolve(cwd, String(c?.path)) })) });
  return {};
}

function exec(file: string, args: string[], options: object, stdin: string, timeoutMs: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done, fail) => {
    const child = start(file, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (out = (out + d).slice(0, 1_000_000)));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2000)));
    child.stdin!.on('error', () => {}); // it may not read its input
    child.on('error', (e) => (clearTimeout(timer), fail(new Error(`it could not be started: ${e.message}`))));
    child.on('close', (code) => (clearTimeout(timer), done({ code, out, err: err.trim() })));
    child.stdin!.end(stdin);
  });
}

// ---------- what other harnesses have on this computer ----------

export interface Found {
  plugins: { name: string; dir: string }[];
  servers: Record<string, Json>;
  notes: string[];
}

/** A key in another program's file is not copied into ours: the server then reads it from the environment. */
function withoutKeys(name: string, raw: Json, notes: string[]): Json {
  const clean = (r: unknown, what: string) => (isObject(r) ? Object.fromEntries(Object.entries(r).map(([k, v]) => {
    if (typeof v !== 'string' || /^\$\{[^}]+\}$/.test(v)) return [k, String(v)];
    notes.push(`"${name}" has a value for ${what} "${k}". It was not copied; set the environment variable ${k.toUpperCase().replace(/\W+/g, '_')}.`);
    return [k, `\${${k.toUpperCase().replace(/\W+/g, '_')}}`];
  })) : undefined);
  const { command, args, cwd, url, httpUrl, type, env, headers } = raw;
  const v = { type: type === 'sse' ? type : undefined, command, args, cwd: cwd ?? undefined, url: httpUrl ?? url, env: clean(env, 'the variable'), headers: clean(headers, 'the header') };
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== null));
}

export const SOURCES = ['claude', 'codex', 'gemini', 'cursor', 'opencode'] as const;
export type Source = (typeof SOURCES)[number];

/** Looks at what another harness has set up. Changes nothing. `codex` asks Codex itself, since its file is TOML. */
export async function lookAt(source: Source, userHome: string, root: string | undefined, codexList: () => Promise<unknown>): Promise<Found> {
  const out: Found = { plugins: [], servers: {}, notes: [] };
  const take = (servers: unknown, from: string) => {
    for (const [name, raw] of Object.entries(isObject(servers) ? servers : {})) {
      try {
        const clean = withoutKeys(name, raw as Json, out.notes);
        looseServer(name, clean);
        out.servers[name.replace(/[^\w.-]+/g, '-').slice(0, 40)] = clean;
      } catch (e) {
        out.notes.push(`"${name}" in ${from} cannot be used: ${words(e)}`);
      }
    }
  };
  const file = (path: string, work: (v: Json) => void) => {
    if (!isFile(path)) return;
    try {
      // OpenCode allows comments in its file.
      work(JSON.parse(read(path).replace(/^\s*\/\/.*$/gm, '')));
    } catch (e) {
      out.notes.push(`${path} could not be read: ${words(e)}`);
    }
  };
  if (source === 'claude') {
    file(join(userHome, '.claude', 'plugins', 'installed_plugins.json'), (v) => {
      for (const [id, places] of Object.entries(isObject(v.plugins) ? v.plugins : {})) {
        const place = (Array.isArray(places) ? places : []).find((x) => typeof x?.installPath === 'string' && isDir(x.installPath));
        if (place) out.plugins.push({ name: id.split('@')[0], dir: place.installPath });
      }
    });
    file(join(userHome, '.claude.json'), (v) => take(v.mcpServers, '.claude.json'));
  } else if (source === 'codex') {
    const list = await codexList();
    take(Object.fromEntries((Array.isArray(list) ? list : []).filter((s) => s?.enabled !== false).map((s) => [s.name, { command: s.transport?.command, args: s.transport?.args, cwd: s.transport?.cwd, env: s.transport?.env, url: s.transport?.url, headers: s.transport?.http_headers }])), 'Codex');
  } else if (source === 'gemini') {
    file(join(userHome, '.gemini', 'settings.json'), (v) => take(v.mcpServers, '.gemini/settings.json'));
    for (const name of folders(join(userHome, '.gemini', 'extensions'))) if (isFile(join(userHome, '.gemini', 'extensions', name, 'gemini-extension.json'))) out.plugins.push({ name, dir: join(userHome, '.gemini', 'extensions', name) });
  } else if (source === 'cursor') {
    for (const base of [userHome, root]) if (base) file(join(base, '.cursor', 'mcp.json'), (v) => take(v.mcpServers, '.cursor/mcp.json'));
  } else {
    for (const path of [join(userHome, '.config', 'opencode', 'opencode.json'), ...(root ? [join(root, 'opencode.json')] : [])])
      file(path, (v) => take(Object.fromEntries(Object.entries(isObject(v.mcp?.servers) ? v.mcp.servers : isObject(v.mcp) ? v.mcp : {}).filter(([, s]: [string, any]) => isObject(s) && !s.disabled && s.enabled !== false).map(([name, s]: [string, any]) => {
        const env = isObject(s.environment) ? Object.fromEntries(Object.entries(s.environment).map(([k, x]) => [k, String(x).replace(/^\{env:(\w+)\}$/, '${$1}')])) : undefined;
        return [name, Array.isArray(s.command) ? { command: s.command[0], args: s.command.slice(1), env, cwd: s.cwd } : { url: s.url, headers: s.headers }];
      })), 'opencode.json'));
  }
  return out;
}
