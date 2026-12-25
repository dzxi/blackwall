// The wall: turns the person's rules into locks and judges every tool call.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isSecretFile, leaks, type Secrets } from './privacy.ts';
import { findShell } from './proc.ts';
import { AIMED, analyse, findUnder, forgetPaths, globRe, grantWords, isLoopback, isOutside, knownProgram, matches, place, STARTS, UNNAMED, urlHost, worse, type Act, type Sweep } from './shell.ts';
import type { Change, Effect, Grant, HostScope, Hunk, Judgement, Lock, Rule, RuleSpec, ToolCall } from './types.ts';

export interface JudgeContext {
  root: string;
  cwd: string;
  scope: string[];
  readOnly: boolean;
  /** the person switched off the questions that are Blackwall's own; theirs stay */
  turbo?: boolean;
  hosts?: HostScope;
  rules: Rule[];
  protected: string[];
  grants: Grant[];
  secrets: Secrets;
}

// ---------- rules in plain words ----------

const CODE = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,vue,svelte,astro,py,rb,go,rs,java,kt,cs,c,h,cc,cpp,hpp,swift,php,lua,luau,sh,ps1,css,scss,html,sql}';
const SCRIPT = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const TYPED = '**/*.{ts,tsx,mts,cts,vue,svelte}';
const ANY = '(?::\\s*|<\\s*|\\bas\\s+|\\|\\s*|,\\s*)any(?:\\[\\])*\\s*(?=[;,)\\]}>=|{]|$)';
const PACKAGES =
  '^(?:(?:npm|pnpm|yarn|bun)\\s+(?:add\\b|(?:i|in|it|install|isntall)\\b(?=.*\\s[^-\\s]))|bun\\s+a\\s|pip3?\\s+install\\b(?!\\s+(?:-r|-e|\\.))|uv\\s+(?:add\\b|pip\\s+install\\b(?!\\s+-r))|(?:poetry|cargo|bundle|pipenv|pdm|rye|deno)\\s+(?:add|b?install)\\b(?=.*\\s[^-\\s])|go\\s+get\\b|gem\\s+install\\b|composer\\s+require\\b|dotnet\\s+(?:package\\s+)?add\\b|(?:conda|mamba|micromamba)\\s+install\\b)';
const NOT = "(?:please )?(?:you (?:must|may|should) )?(?:never|do not|don['’]?t|must not|not)";

const esc = (s: string) => s.replace(/[\\^$.|+()[\]{}*?/]/g, '\\$&');
const bare = (s: string) => s.trim().replace(/^[`"'](.*)[`"']$/, '$1');
const isTicked = (s: string) => /^([`"'])[^`"']+\1$/.test(s.trim());
const list = (s: string) => s.split(/\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+/).filter(Boolean);

/** Globs for "src/auth", "files in legacy/", "`package.json` or *.lock"; undefined unless every part is surely a path. */
function pathsIn(text: string): string[] | undefined {
  const out: string[] = [];
  for (const item of list(text)) {
    let s = item.trim().replace(/^(?:any(?:thing|\s+files?)?|all(?:\s+files)?|(?:the\s+)?files?|code)\s+(?:in|inside|under|of|matching)\s+/i, '');
    const folder = s !== item.trim();
    s = s.replace(/^the\s+/i, '');
    const said = /\s+(folder|directory|file)s?$/i.exec(s);
    if (said) s = s.slice(0, said.index);
    const sure = isTicked(s);
    s = bare(s).replaceAll('\\', '/').replace(/^\.\//, '');
    if (!s || (/\s/.test(s) && !sure) || /^\.*\/?$/.test(s) || isOutside(s) || s.startsWith('..')) return undefined;
    if (!sure && !said && !folder && !/[/*]|^\.\w|\.\w+$/.test(s)) return undefined;
    if (s.endsWith('/')) out.push(`${s}**`);
    else if (s.includes('*') || (/\.\w+$/.test(s) && !folder)) out.push(s);
    else out.push(s, `${s}/**`);
  }
  return out.length ? out : undefined;
}

// Program names that are also everyday words: "never run format on save" is not about format.com.
const WORDY = /^(at|time|type|open|format|start|test|install|look|join|sort|find|service|less|more|which|where|kill|mail|net)$/;

/** A pattern for commands given by example. Options match in any order and bundled: "rm -rf" also catches "rm -f -r". */
function commandsIn(text: string): string | undefined {
  const out: string[] = [];
  for (const part of isTicked(text) ? [text] : list(text)) {
    const words = bare(part).split(/\s+/).filter(Boolean);
    if (!words.length || !words.every((w) => /^[\w.@:/=*+-]+$/.test(w))) return undefined;
    if (!isTicked(part) && (words.length > 5 || !knownProgram(words[0]) || (WORDY.test(words[0]) && !words[1]?.startsWith('-')))) return undefined;
    let pattern = '^';
    for (const w of words) {
      if (/^-[a-zA-Z]+$/.test(w)) for (const c of w.slice(1)) {
        const same = words[0] === 'rm' && /r/i.test(c) ? '[rR]' : c; // rm knows both
        pattern += `(?=.*\\s(?:-[a-zA-Z]*${same}${c === 'f' ? '|--force\\b' : same !== 'R' && /r/i.test(c) ? '|--recursive\\b' : ''}))`;
      }
      else if (w === '--force') pattern += '(?=.*\\s(?:--force(?:\\s|=|$)|-[a-zA-Z]*f(?![\\w-])))';
      else if (w.startsWith('--')) pattern += `(?=.*\\s${esc(w)}(?:\\s|=|$))`;
      else pattern += `${pattern === '^' ? '' : '\\s+(?:-\\S+\\s+)*'}${esc(w).replaceAll('\\*', '\\S*')}(?=\\s|$)`;
    }
    out.push(pattern);
  }
  return out.length ? out.join('|') : undefined;
}

function lineLock(what: string, where?: string): Lock | undefined {
  const globs = where ? pathsIn(where.replace(/\s+files$/i, '')) : undefined;
  if (where && !globs) return undefined;
  const x = bare(what);
  if (/^any(?:\s+types?)?$/i.test(x)) return { kind: 'line', pattern: ANY, globs: globs ?? [TYPED] };
  const marker = /^(TODO|FIXME|XXX|HACK)s?(?:\s+comments?)?$/i.exec(x);
  if (marker) return { kind: 'line', pattern: `\\b${marker[1].toUpperCase()}\\b`, globs: globs ?? [CODE] };
  const plain = x.replace(/\s+(?:statements?|calls?)$/i, '');
  const codey = /^[\w$]+(?:\.[\w$]+)+(?:\(\))?$|^[\w$.]+\(\)$|^@[\w-]+$|^(?:eval|debugger|var)$/.test(plain) && !/\.(?:ts|js|py|json|md)$/.test(plain);
  if (!codey && !(isTicked(what) && x.length > 1) && !(globs && /^\S+$/.test(x))) return undefined;
  // Followed by a space, so that var(--x) in a style is not meant.
  if (plain === 'var') return { kind: 'line', pattern: '(?<![\\w$])var(?=\\s|$)', globs: globs ?? [SCRIPT] };
  const text = plain.replace(/\(\)$/, '');
  return { kind: 'line', pattern: `${/^[\w$]/.test(text) ? '(?<![\\w$])' : ''}${esc(text)}${/[\w$]$/.test(text) ? '(?![\\w$])' : ''}`, globs: globs ?? [CODE] };
}

const VERBS: Record<string, string> = { chang: 'change', writ: 'write', runn: 'run', us: 'use', execut: 'execute' };

/** Only what is surely meant becomes a lock. Everything else stays advice. */
function compile(sentence: string): Lock | undefined {
  let s = sentence.trim().replace(/\s+/g, ' ').replace(/(?<![/.])[.!]+$/, '');
  let verdict: 'ask' | 'deny' = 'deny';
  let m = /^(.*?),? without asking(?: me)?(?: first)?$/i.exec(s);
  if (m) [s, verdict] = [m[1], 'ask'];
  else if ((m = /^(?:always )?ask(?: me)?(?: first)? before (?:you )?(.+)$/i.exec(s))) {
    verdict = 'ask';
    s = `never ${m[1].replace(/^(touch|edit|chang|modify|alter|writ|runn?|us|execut|push|install|add)(?:ing|e)?\b/i, (_, v: string) => VERBS[v.toLowerCase()] ?? v.toLowerCase())}`;
  }
  const is = (re: string) => (m = new RegExp(`^(?:${re})$`, 'i').exec(s));
  const path = (text: string): Lock | undefined => {
    const globs = pathsIn(text);
    return globs && { kind: 'path', globs, verdict };
  };
  const command = (pattern: string | undefined): Lock | undefined => (pattern ? { kind: 'command', pattern, verdict } : undefined);

  if (is(`${NOT} (?:touch|edit|change|modify|alter|write to) (.+)`)) return path(m![1]);
  if (is(`(?:${NOT} |no )force[- ]push(?:ing|es)?`)) return command('^git\\s+push(?=.*\\s(?:--force|-[a-zA-Z]*f|\\+\\S))');
  if (is(`(?:${NOT} |no )(?:git )?push(?:ing|es)?(?: (?:anything|code|commits|to (?:the )?(?:remote|origin|github)))?`)) return command('^git\\s+push(?:\\s|$)');
  if (is(`(?:${NOT} |no )(?:git )?push(?:ing|es)? (?:directly |straight )?to (?:the )?([\`"']?[\\w./-]+[\`"']?)(?: branch)?`)) {
    // shell.ts adds the current branch to a push that names none; when even that is missing, it could be this one.
    return command(`^git\\s+push(?=.*(?:[\\s:+]|refs/heads/)${esc(bare(m![1]))}(?:\\s|$)|.*\\s--(?:all|mirror)\\b|(?:\\s+-\\S+)*(?:\\s+[^-\\s]\\S*)?(?:\\s+-\\S+)*$)`);
  }
  if (is(`(?:${NOT} (?:add|install|introduce|use) |no )(?:any )?(?:new |more |extra |additional )*(?:npm |external |third-party )?(?:dependency|dependencies|packages?)`)) return command(PACKAGES);
  if (is(`${NOT} (?:run|execute) (.+)`)) return command(commandsIn(m![1]));
  if (is(`(?:${NOT} (?:use|add|write|leave)|no) (?:new |more )?(.+?)(?: in (\\S+(?: files)?))?`)) {
    // A line that is already written can only be sent back, not asked about.
    const line = verdict === 'deny' ? lineLock(m![1], m![2]) : undefined;
    return line ?? (m![2] || !/^\S+ (?:use )/i.test(s) ? undefined : command(commandsIn(m![1])));
  }
  return undefined;
}

export function compileRules(specs: RuleSpec[]): Rule[] {
  return specs.map((spec) => {
    const text = typeof spec === 'string' ? spec : spec.rule;
    const lock = typeof spec === 'string' ? compile(spec) : spec.lock;
    if (lock && 'pattern' in lock)
      try {
        new RegExp(lock.pattern);
      } catch {
        throw new Error(`The pattern of the rule "${text}" is not a valid regular expression.`);
      }
    return { id: createHash('sha256').update(text).digest('hex').slice(0, 12), text, ...(lock && { lock }) };
  });
}

// ---------- matching ----------

const cleanGlob = (g: string) => g.trim().replaceAll('\\', '/').replace(/^\.?\/(?=.)/, '');

/** As in .gitignore: a pattern without a slash holds in every folder, and a folder stands for all that is in it. */
function hits(glob: string, path: string, anywhere = true): boolean {
  const g = cleanGlob(glob);
  if (g === '.' || g === '') return !isOutside(path);
  const full = anywhere && !g.replace(/\/(\*\*)?$/, '').includes('/') ? `**/${g}` : g;
  return globRe(full).test(path) || globRe(`${full.replace(/\/$/, '')}/**`).test(path);
}

/** Calls that name a folder without changing what is in it. */
const ONLY_MAKES = /^(mkdir|md|touch|new-item|git init)\b/i;
const isOwnConfig = (g: string) => cleanGlob(g).toLowerCase() === 'blackwall.json';

/** The first path this call changes, or deletes with all it holds, that the globs cover. With `folder` it is only one of many files there that may change. */
function touches(root: string, act: Act, globs: string[]): { path: string; folder?: string } | undefined {
  const same = (s: string) => (process.platform === 'linux' ? s : s.toLowerCase());
  const changed = [...new Set([...act.writes, ...act.deletes].flatMap((w) => [w, ...matches(root, w)]))];
  for (const path of changed) if (globs.some((g) => hits(g, path))) return { path };
  for (const path of act.deletes.flatMap((d) => matches(root, d)))
    for (const g of globs.map(cleanGlob)) if (path === '.' || same(g.replace(/[*?[{][^]*$/, '')).startsWith(`${same(path)}/`)) return { path };
  // A search that deletes finds the locked file for sure by its name, and perhaps by its age or size.
  for (const p of act.deletes.filter((d) => d.includes('**/'))) {
    const folder = p.slice(0, p.indexOf('**')).replace(/\/$/, '') || '.';
    const re = globRe(p);
    const path = findUnder(root, folder, (f) => re.test(f) && globs.some((g) => hits(g, f)));
    if (path !== undefined) return p.endsWith('/*') ? { path, folder } : { path };
  }
  // Every formatter run would ask because of blackwall.json alone; brokenPaths notices a change to it afterwards.
  if (globs.every(isOwnConfig) || ONLY_MAKES.test(act.canon)) return undefined;
  for (const p of changed) {
    const wild = /[*?[{]/.test(p);
    const folder = wild ? p.slice(0, p.lastIndexOf('/', p.search(/[*?[{]/)) + 1).replace(/\/$/, '') || '.' : p;
    const picked = wild ? [globRe(p), globRe(`${p}/**`)] : [];
    const path = findUnder(root, folder, (f) => (!wild || picked.some((re) => re.test(f))) && globs.some((g) => hits(g, f)));
    if (path !== undefined) return { path, folder };
  }
  return undefined;
}

/** Changes on disk that a "never touch" rule covers, however they were made. */
export function brokenPaths(rules: Rule[], changes: Change[]): { ruleId: string; rule: string; path: string; line: 0; text: string }[] {
  const said = { add: 'added', modify: 'changed', delete: 'deleted' };
  return changes.flatMap(({ path, kind }) =>
    rules.flatMap(({ id, text, lock }) => (lock?.kind === 'path' && lock.verdict === 'deny' && lock.globs.some((g) => hits(g, path)) ? [{ ruleId: id, rule: text, path, line: 0 as const, text: said[kind] }] : [])),
  );
}

/** Does Git ignore this file? shortcut: reads only the .gitignore in the root, add nested ones when they lead to needless questions */
function ignored(root: string, path: string): boolean {
  if (!existsSync(join(root, '.git')) || !existsSync(join(root, '.gitignore'))) return false;
  let out = false;
  for (const line of readFileSync(join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    const glob = line.replace(/^!/, '');
    if (hits(glob, path, !glob.startsWith('/'))) out = !line.startsWith('!');
  }
  return out;
}

/** A secret file whose content this search through folders would show. */
function sweptSecret(root: string, { reads, sweep }: Act): string | undefined {
  if (!sweep) return undefined;
  const picks = (f: string) => (!sweep.only.length || sweep.only.some((g) => hits(g, f))) && !sweep.not.some((g) => hits(g, f)) && !(sweep.ignore && ignored(root, f));
  for (const folder of new Set(reads)) {
    const found = findUnder(root, folder, (f, isFolder) => !isFolder && isSecretFile(f) && picks(f));
    if (found) return found;
  }
  return undefined;
}

/** Does inline code name what the glob covers? */
function mentions(code: string, glob: string): boolean {
  const fixed = cleanGlob(glob).replace(/^\*\*\//, '').replace(/[*?[{][^]*$/, '').replace(/\/$/, '');
  return fixed.length > 1 && code.replaceAll('\\\\', '/').replaceAll('\\', '/').toLowerCase().includes(fixed.toLowerCase());
}

/** Added lines that break a line rule. A line that only moved within the file is not new. */
export function lineViolations(rules: Rule[], hunks: Hunk[]): { ruleId: string; rule: string; path: string; line: number; text: string }[] {
  const out: { ruleId: string; rule: string; path: string; line: number; text: string }[] = [];
  const locks = rules.flatMap((r) => (r.lock?.kind === 'line' ? [{ r, re: new RegExp(r.lock.pattern), globs: r.lock.globs }] : []));
  if (!locks.length) return out;
  const old = new Map<string, number>();
  const key = (h: Hunk, s: string) => `${h.path}\0${s.trim()}`;
  for (const h of hunks) for (const l of h.lines) if (l.t === '-') old.set(key(h, l.s), (old.get(key(h, l.s)) ?? 0) + 1);
  for (const h of hunks) {
    if (h.path === 'blackwall.json') continue; // it quotes the rules themselves
    const here = locks.filter(({ globs }) => !globs?.length || globs.some((g) => hits(g, h.path)));
    let line = h.newStart;
    for (const l of h.lines) {
      if (l.t === '-') continue;
      const at = line++;
      if (l.t === ' ') continue;
      const moved = old.get(key(h, l.s)) ?? 0;
      if (moved) old.set(key(h, l.s), moved - 1);
      else for (const { r, re } of here) if (re.test(l.s)) out.push({ ruleId: r.id, rule: r.text, path: h.path, line: at, text: l.s });
    }
  }
  return out;
}

// ---------- tool calls ----------

/** Tools that only talk to the harness or the person. A sub-agent's own calls are judged one by one. */
const QUIET = new Set(
  `ask_user recall todowrite todoread task agent askuserquestion exitplanmode enterplanmode skill toolsearch taskcreate taskupdate tasklist taskget taskoutput
  taskstop bashoutput killshell killbash update_plan`.split(/\s+/),
);
/** Without Git Bash our own shell tool runs PowerShell, where "..\\x" is a path and not an escape. */
const OUR_SHELL = findShell().kind;
const STRANGE = 'uses a tool Blackwall does not know';

const plainAct = (text: string, nature: Effect, why: string): Act => ({ text, effect: nature, why, nature, canon: text, reads: [], writes: [], deletes: [], outside: [], hosts: [] });

function commandOf(input: Record<string, unknown>): string {
  const c = input.command ?? input.cmd;
  if (Array.isArray(c)) return c.map((w) => (/^[\w@%+=:,./-]+$/.test(String(w)) ? String(w) : `'${String(w).replaceAll("'", `'\\''`)}'`)).join(' ');
  return typeof c === 'string' ? c : '';
}

function actsOf(call: ToolCall, ctx: { root: string; cwd: string }): Act[] {
  forgetPaths();
  const input = call.input ?? {};
  const name = call.name.toLowerCase();
  const file = (path: unknown, nature: 'read' | 'write', gone = false): Act => {
    if (typeof path !== 'string' || !path.trim()) return plainAct(call.name, 'outside', 'does not say which file it means');
    const p = place(ctx.root, ctx.cwd, path);
    const act = plainAct(p, nature, nature === 'read' ? 'reads' : gone ? 'deletes a file' : 'changes a file');
    act[nature === 'read' ? 'reads' : gone ? 'deletes' : 'writes'].push(p);
    if (isOutside(p)) {
      act.outside.push({ path: p, write: nature === 'write' });
      [act.effect, act.why] = ['outside', nature === 'read' ? 'reads files outside the project' : 'writes outside the project'];
    } else if (nature === 'write' && /(^|\/)\.git(\/|$)/i.test(p)) [act.effect, act.nature, act.why] = ['destructive', 'destructive', "changes Git's own files, which undo does not cover"];
    return act;
  };
  const path = input.file_path ?? input.path ?? input.notebook_path;

  if (/^(bash|shell|powershell|local_shell|shell_command|exec_command)$/.test(name)) {
    const command = commandOf(input);
    if (!command.trim()) return [plainAct(call.name, 'outside', 'does not say what it runs')];
    const cwd = input.cwd ?? input.workdir;
    // Only where the shell is not known may the command itself say which one it is: a comment with "$env:" in it proves nothing.
    const shell = name === 'shell' ? (OUR_SHELL === 'powershell' && /^['"]/.test(command) ? undefined : OUR_SHELL) : name === 'bash' || name === 'powershell' ? name : undefined;
    return analyse(command, { root: ctx.root, cwd: typeof cwd === 'string' ? resolve(ctx.cwd, cwd) : ctx.cwd, ...(shell && { dialect: shell }) });
  }
  if (/^(read_file|read|notebookread)$/.test(name)) return [file(path, 'read')];
  if (/^(search|glob|grep|ls)$/.test(name)) {
    const acts = [file(path || '.', 'read')];
    // A pattern can itself climb out of the folder.
    for (const g of [name === 'glob' && input.pattern, input.glob]) if (typeof g === 'string' && /(^|[\\/])\.\.([\\/]|$)|^([a-z]:|[\\/~])/i.test(g)) acts.push(file(g, 'read'));
    if (typeof input.glob === 'string' && isSecretFile(input.glob)) acts.push(file(input.glob, 'read'));
    // Its other modes only name the files.
    if (name === 'grep' && input.output_mode === 'content' && !input.type) {
      const only = typeof input.glob === 'string' ? (input.glob.match(/(?:\{[^{}\s]*\}|[^\s,])+/g) ?? []) : [];
      const sweep: Sweep = { only: only.filter((g) => !g.startsWith('!')), not: only.filter((g) => g.startsWith('!')).map((g) => g.slice(1)) };
      acts[0].sweep = { ...sweep, ignore: !sweep.only.length };
    }
    return acts;
  }
  if (/^(edit_file|write_file|edit|write|multiedit|notebookedit)$/.test(name)) return [file(path, 'write')];
  if (name === 'file_change' || name === 'apply_patch') {
    const changes: any[] = Array.isArray(input.changes) ? input.changes : Object.entries(input.changes ?? {}).map(([p, c]) => ({ ...(c as object), path: p }));
    return changes.length ? changes.map((c) => file(c?.path, 'write', c?.kind === 'delete' || c?.kind?.type === 'delete')) : [file(undefined, 'write')];
  }
  if (name === 'webfetch') {
    const host = urlHost(String(input.url ?? ''));
    const local = !!host && isLoopback(host);
    return [{ ...plainAct(String(input.url ?? call.name), local ? 'unknown' : 'network', local ? 'talks to a server on this computer' : 'opens a web page'), hosts: host ? [host] : [] }];
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
  if (mcp) return [plainAct(call.name, 'outside', `uses "${mcp[2]}" of the server "${mcp[1]}"`)];
  if (name === 'websearch') return [{ ...plainAct(String(input.query ?? call.name), 'network', 'searches the web'), hosts: ['web search'] }];
  return [QUIET.has(name) ? plainAct(call.name, 'read', 'reads') : plainAct(call.name, 'outside', STRANGE)];
}

const overall = (acts: Act[]): Effect => acts.reduce<Effect>((e, a) => worse(e, a.effect), 'read');

export function effectOf(call: ToolCall, ctx: { root: string; cwd: string }): Effect {
  return overall(actsOf(call, ctx));
}

// ---------- saved permissions ----------

/** What the call does is fine by itself; only where it does it may need a permission. */
const isCalm = (act: Act) => act.nature === 'read' || act.nature === 'write' || act.nature === 'unknown';

/** How a path outside is saved as a permission: its folder, unless that folder is far too wide. */
function outsidePattern(path: string, write: boolean, root: string): string {
  const own = path.slice(0, path.lastIndexOf('/'));
  const holds = (dir: string) => `${dir.toLowerCase()}/`.startsWith(`${own.toLowerCase()}/`);
  const wide = own.split('/').filter(Boolean).length < 2 || holds(homedir().replaceAll('\\', '/')) || holds(place(resolve(root, 'x'), root, root));
  // A permission to read must not become one to write, and Grant has no field for that.
  return `${write ? '' : 'read:'}${wide || /[*?[]/.test(own) ? path : `${own}/**`}`;
}

function granted(act: Act, grants: Grant[]): boolean {
  const words = act.canon.split(/\s+/);
  const byWords = grants.some((g) => {
    if (g.tool !== 'shell' || act.sealed || !g.pattern.trim()) return false;
    const want = g.pattern.trim().split(/\s+/);
    // What cannot be undone was allowed for exactly this command, not for longer ones.
    return want.every((w, i) => w === words[i]) && (act.nature !== 'destructive' || want.length === words.length);
  });
  // To fetch from a computer is less than to work on it, to hand it a shell or to run its code.
  const byHost = act.nature === 'network' && !act.sealed && !/^(git|deno|ssh|scp|sftp|ftp|telnet|nc|ncat|netcat|socat|openssl)\b/.test(act.canon) && act.hosts.length > 0 && act.hosts.every((h) => grants.some((g) => g.tool === 'host' && g.pattern.toLowerCase() === h.toLowerCase()));
  const places = act.outside.every(({ path, write }) =>
    grants.some((g) => {
      if (g.tool !== 'path') return false;
      const reads = g.pattern.startsWith('read:');
      return (!write || !reads) && globRe(reads ? g.pattern.slice(5) : g.pattern).test(path);
    }),
  );
  return (isCalm(act) || byWords || byHost) && places;
}

/** The one permission that would cover everything here, or nothing. */
function offer(asking: Act[], root: string): Grant | undefined {
  const need = asking.flatMap((a): (Grant | undefined)[] => {
    const words = grantWords(a);
    const kind: Grant | undefined = a.nature === 'network' && a.hosts.length && !/^git /.test(a.canon) ? { tool: 'host', pattern: a.hosts[0] } : words ? { tool: 'shell', pattern: words } : undefined;
    return [...a.outside.map((o): Grant => ({ tool: 'path', pattern: outsidePattern(o.path, o.write, root) })), ...(isCalm(a) ? [] : [kind])];
  });
  const [first] = need;
  return first && asking.every((a) => granted(a, [first])) ? first : undefined;
}

// ---------- hosts ----------

/** The first and last address of "10.0.0.7" or "10.0.0.0/24". */
function span(s: string): [number, number] | undefined {
  const m = /^(\d+\.\d+\.\d+\.\d+)(?:\/(\d+))?$/.exec(s);
  if (!m) return undefined;
  const size = 2 ** (32 - Math.min(32, Number(m[2] ?? 32)));
  const from = Math.floor(m[1].split('.').reduce((all, part) => all * 256 + Number(part), 0) / size) * size;
  return [from, from + size - 1];
}

/** Does the pattern cover this host, or all of this range? */
export const hostIs = (pattern: string, host: string) => {
  const [p, h] = [pattern.toLowerCase(), host.toLowerCase().replace(/\.$/, '')];
  const [outer, inner] = [span(p), span(h)];
  if (outer && inner) return outer[0] <= inner[0] && inner[1] <= outer[1];
  return p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p;
};

/** What the scope says about a host that a program reaches right now. */
export function reach(host: string, scope: HostScope, grants: Grant[]): Judgement['verdict'] {
  if (scope.out?.some((p) => hostIs(p, host))) return 'deny';
  const known = !scope.in?.length || isLoopback(host) || scope.in.some((p) => hostIs(p, host)) || grants.some((g) => g.tool === 'host' && g.pattern.toLowerCase() === host.toLowerCase());
  return known ? 'allow' : 'ask';
}

/** A forbidden host, wherever the call names it, unless the call only reads or writes files. */
function forbidden(call: ToolCall, acts: Act[], scope: HostScope | undefined): string | undefined {
  if (!scope?.out?.length || call.name.toLowerCase() === 'websearch' || !acts.some((a) => a.nature !== 'read' && a.nature !== 'write')) return undefined;
  let text = commandOf(call.input ?? {}) || JSON.stringify(call.input ?? {});
  // A search word or a commit message beside it reaches nobody. What is printed may be handed on.
  for (const a of acts) if ((a.nature === 'read' || a.nature === 'write') && !/^(echo|printf|export|set|write-output)\b/.test(a.canon)) text = text.replace(a.text, ' ');
  text = text.replace(/--(grep|testNamePattern|test-name-pattern)(=|\s+)("[^"]*"|'[^']*'|\S+)/g, ' ');
  const named = [...text.matchAll(/(?<![a-z0-9_-])[a-z0-9_-]+(?:\.[a-z0-9_-]+)+(?:\/\d{1,2})?/gi)].map((m) => m[0]);
  return [...named, ...acts.flatMap((a) => a.hosts)].find((h) => scope.out!.some((p) => hostIs(p, h) || hostIs(p, h.replace(/\/.*$/, '')) || (span(h) && hostIs(h, p)) || (h.includes('*') && globRe(h).test(p))));
}

// ---------- the verdict ----------

/** Files outside a project that the computer runs by itself: shell profiles, Git settings, startup folders. */
/** The top of a drive, a mount or a share. */
const DRIVE = /^([a-z]:)?(\/(mnt|media|volumes)(\/[^/]*)?|\/[a-z]|\/\/[^/]*(\/[^/]*)?)?$/;
const SYSTEM = /^(([a-z]:|\/mnt\/[a-z]|\/[a-z])\/(windows|program files( \(x86\))?|programdata)|([a-z]:)?\/(private\/)?(etc|usr(?!\/local\/)|s?bin|lib(32|64|exec)?|boot|var\/lib|system|library|applications))(\/|$)/i;
const RUNS_ITSELF = /\/\.((bash|zsh|ksh|csh|tcsh)(rc|_profile|_login|_logout|_aliases|env)|profile|zprofile|zlogin|xinitrc|xprofile|gitconfig)$|\/\.config\/(fish|autostart|systemd|git|powershell)\/|\/start menu\/programs\/startup(\/|$)|\/(windows)?powershell\/[^/]*profile\.ps1$|\/launchagents\/|\/\.(claude|codex)\/(settings|config|hooks)|\/\.claude\.json$|^([a-z]:)?\/etc\/(profile|cron|init|rc|systemd)/i;
/** Prints a stored login. */
const LOGIN = /^(gh|glab) auth (token\b|status .*(-t\b|--show-token))|^git credential(-\S+)? (fill|get)\b|^security find-(generic|internet)-password\b|^pass show\b|^gcloud auth print-|^aws configure export-credentials\b|^op read\b|^secret-tool lookup\b/;
/** All environment variables, and not one by its name. */
const CODE_ENV = /\bprocess\.env\b(?!\s*(\?\.|[.[]))|\bos\.environ\b(?!\s*(\[|\.(get|setdefault|pop)\b))|\bDeno\.env\.toObject|\bENV\.(to_h|to_a|each|map|inspect)\b|\bgetenv\(\s*\)/;

const and = (items: string[]) => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

export function judge(call: ToolCall, ctx: JudgeContext): Judgement {
  const acts = actsOf(call, ctx);
  const effect = overall(acts);
  const paths = [...new Set(acts.flatMap((a) => [...a.writes, ...a.deletes, ...a.reads]))];
  const done = (verdict: Judgement['verdict'], reason: string, extra: Partial<Judgement> = {}): Judgement => ({
    verdict, effect, reason, segments: acts.map(({ text, effect, why }) => ({ text, effect, why })), paths, ...extra,
  });

  const here = place(ctx.root, ctx.cwd, '.');
  // Code that runs inside a covered folder does not need to name it.
  const inCode = (act: Act, globs: string[]) => !!act.code && globs.some((g) => mentions(act.code!, g) || (here !== '.' && hits(g, here)));
  const broken: { rule: Rule; verdict: 'ask' | 'deny'; reason: string }[] = [];
  for (const rule of ctx.rules) {
    const { lock } = rule;
    for (const act of acts) {
      if (lock?.kind === 'path') {
        const hit = touches(ctx.root, act, lock.globs);
        if (hit?.folder) broken.push({ rule, verdict: 'ask', reason: `This may change many files in ${hit.folder === '.' ? 'the project folder' : hit.folder}, and the rule "${rule.text}" covers ${hit.path}.` });
        else if (hit) broken.push({ rule, verdict: lock.verdict, reason: `The rule "${rule.text}" covers ${hit.path}.` });
        else if (inCode(act, lock.globs)) broken.push({ rule, verdict: 'ask', reason: `This code may change files that the rule "${rule.text}" covers.` });
      } else if (lock?.kind === 'command') {
        const re = new RegExp(lock.pattern);
        // The canonical form of a push names its branch. The text may not, and would then mislead.
        if (re.test(act.canon) || (!/^git push\b/.test(act.canon) && re.test(act.text)) || act.wrappers?.some((w) => re.test(w))) broken.push({ rule, verdict: lock.verdict, reason: `The rule "${rule.text}" covers this command.` });
      }
    }
  }
  const deny = broken.find((b) => b.verdict === 'deny');
  if (deny) return done('deny', deny.reason, { ruleId: deny.rule.id });
  // Trust, settings and logs lie there: a yes the agent wrote itself would count as the person's.
  const own = place(ctx.root, ctx.root, resolve(process.env.BLACKWALL_HOME || join(homedir(), '.blackwall'))).split('/');
  /** Lies in Blackwall's folder, is it, or holds it. */
  const nearOwn = (path: string) => globRe(path.split('/').slice(0, own.length).join('/')).test(own.slice(0, path.split('/').length).join('/'));
  const inOwn = (path: string) => path.split('/').length >= own.length && !/[*?[]/.test(path.split('/').slice(0, own.length).join('')) && nearOwn(path);
  if (acts.some((a) => [...a.writes, ...a.deletes].some(inOwn))) return done('deny', "This changes Blackwall's own folder, and no agent may do that.");
  const barred = forbidden(call, acts, ctx.hosts);
  if (barred) return done('deny', `${barred} is out of scope for this project.`);
  if (ctx.readOnly) {
    // Looking at a file elsewhere changes nothing, so that stays a question.
    const act = acts.find((a) => a.nature !== 'read' || a.outside.some((o) => o.write));
    if (act) return done('deny', `This run is read-only, and this ${act.why}.`);
  }
  if (broken.length) return done('ask', broken[0].reason, { ruleId: broken[0].rule.id });

  for (const act of acts) {
    const hit = touches(ctx.root, act, ctx.protected);
    if (hit) return done('ask', `${hit.path} is protected in this project${hit.folder ? ', and this may change it' : ''}.`);
    if (inCode(act, ctx.protected)) return done('ask', 'This code may change files that are protected in this project.');
  }

  const secret =
    // A move shows up as a delete with a write; under its new name nobody would know the file.
    acts.flatMap((a) => [...(a.names ? [] : a.reads), ...(a.sent ?? []), ...(a.writes.length ? a.deletes : [])].flatMap((p) => [p, ...matches(ctx.root, p)])).find(isSecretFile) ??
    acts.map((a) => sweptSecret(ctx.root, a)).find(Boolean) ??
    // Named inside code or an unknown program's options, e.g. open('.env')
    acts.filter((a) => !isCalm(a) || a.nature === 'unknown').flatMap((a) => a.text.match(/(?<![\w.)\]])\.env(?!\w)(\.\w+)?/g) ?? []).find(isSecretFile);
  if (secret) return done('ask', `This reads ${secret}, which may hold passwords or keys.`);
  if (acts.some((a) => LOGIN.test(a.canon))) return done('ask', 'This reads a stored login.');
  if (!ctx.turbo && acts.some((a) => a.unseen)) return done('ask', 'This shows files that another program picks, and Blackwall cannot see which.');
  if (acts.some((a) => a.nature === 'network' || a.nature === 'destructive' || a.why === STRANGE || a.canon.startsWith('mcp__'))) {
    const said = commandOf(call.input) || JSON.stringify(call.input ?? {});
    const gone = leaks(said, ctx.secrets);
    // Package managers and Git send what they send, not what lies about.
    const sends = acts.filter((a) => a.nature === 'network' && !/^(installs|may download|talks to a Git|downloads|publishes)/.test(a.why));
    if (ctx.secrets.names.size && sends.some((a) => a.environment || (a.why.startsWith('runs code') && CODE_ENV.test(said)))) gone.push('all environment variables');
    if (gone.length) return done('ask', `This may send ${and(gone)} out of this computer.`);
  }

  if (ctx.scope.length) {
    const covers = (p: string) => ctx.scope.some((g) => hits(g, p, false));
    // "src/**" also allows a formatter to be pointed at src itself.
    const path = acts.flatMap((a) => [...a.writes.filter((p) => !covers(`${p}/`)), ...a.deletes]).find((p) => !isOutside(p) && !covers(p));
    if (path !== undefined) return done('ask', `${path} is outside the part of the project this run may change.`);
  }

  const inScope = ctx.hosts?.in;
  if (inScope?.length) {
    for (const act of acts.filter((a) => a.nature === 'network' && call.name.toLowerCase() !== 'websearch')) {
      const strays = act.hosts.filter((h) => !isLoopback(h) && !inScope.some((p) => hostIs(p, h)));
      if (act.scan && strays.length) return done('deny', `${strays[0]} is not in this project's scope, and this scans it.`);
      // The airlock does not see what these reach; "?" stands for what is only known when it runs.
      if (!act.hosts.length && (act.scan || (act.canon.includes('?') && AIMED.has(act.canon.split(' ')[0])))) return done('ask', `Blackwall cannot tell which computers this ${act.scan ? 'scan ' : ''}reaches.`);
      const unknown = strays.find((h) => !ctx.grants.some((g) => g.tool === 'host' && g.pattern.toLowerCase() === h.toLowerCase()));
      if (unknown) return done('ask', `${unknown} is not in this project's scope.`);
    }
  }

  const asking = acts.filter((a) => worse(a.effect, 'unknown') !== 'unknown');
  if (!asking.length) return done('allow', effect === 'read' ? 'It only reads.' : 'It stays inside the project.');
  const open = asking.filter((a) => !granted(a, ctx.grants));
  if (!open.length) return done('allow', 'You allowed this before.');
  // Even turbo does not delete or overwrite a whole drive or the home folder unasked, nor what lies directly in one,
  // nor does it change the system's own folders, or files that run by themselves or hold keys.
  const home = homedir().replaceAll('\\', '/').toLowerCase();
  const holdsHome = (path: string) => {
    const p = path.toLowerCase().replace(/\/[^/]*[*?[][^]*$/, '').replace(/\/+$/, '');
    return `${home}/`.startsWith(`${p}/`) || (isOutside(path) && DRIVE.test(p));
  };
  const directly = (path: string) => {
    const folder = path.slice(0, path.replace(/(\/[*?.![\]]+){1,9}$/, '').lastIndexOf('/')).toLowerCase();
    return folder === home || (isOutside(path) && DRIVE.test(folder));
  };
  const wide = open.some((a) => {
    const changed = [...a.writes, ...a.deletes, ...a.outside.filter((o) => o.write).map((o) => o.path)];
    // A target known only when it runs might be any of these. Nor does turbo scan while there is no scope to keep it in.
    return (a.scan && !inScope?.length) || a.why.includes('only known when it runs') || a.why === UNNAMED || a.why === STARTS || a.why === 'changes the whole computer' || a.why === 'overwrites a whole drive'
      || [...changed, ...(a.sent ?? [])].some(holdsHome) || a.deletes.some(directly) || changed.some((p) => isOutside(p) && (SYSTEM.test(p) || RUNS_ITSELF.test(p) || isSecretFile(p) || nearOwn(p)));
  });
  if (ctx.turbo && !wide) return done('allow', `Turbo: this ${and([...new Set(open.map((a) => a.why))])}, and you switched the question off.`);
  const places = [...new Set(open.flatMap((a) => a.outside.map((o) => o.path)))].slice(0, 3);
  const grant = offer(open, ctx.root);
  return done('ask', `This ${and([...new Set(open.map((a) => a.why))])}${places.length ? `: ${places.join(', ')}` : ''}.`, grant && { grant });
}
