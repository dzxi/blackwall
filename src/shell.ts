// Reads a command line and says what each part of it does. This is a careful guess, not a sandbox:
// whatever cannot be read is reported as something to ask about.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { isSecretFile } from './privacy.ts';
import type { Effect, Segment } from './types.ts';

const isWindows = process.platform === 'win32';
export type Dialect = 'bash' | 'powershell' | 'cmd';

/** One program call with everything the rules need to know about it. */
export interface Act extends Segment {
  /** what it does apart from where: a path outside the project is listed in `outside`, not here */
  nature: Effect;
  /** program and arguments without wrappers and global options, e.g. "git push origin main" */
  canon: string;
  // project-relative with forward slashes ('.' is the root), or absolute when outside
  reads: string[];
  writes: string[];
  deletes: string[];
  outside: { path: string; write: boolean }[];
  hosts: string[];
  /** inline code that writes files, when there is any: its paths cannot be known for sure */
  code?: string;
  /** no saved permission may cover it */
  sealed?: boolean;
  /** probes other computers */
  scan?: boolean;
  /** shows what is in the files below the folders in `reads` */
  sweep?: Sweep;
  /** the command lines this call was wrapped in, e.g. "sudo rm x" and "npx vitest" */
  wrappers?: string[];
  /** files it may send to another computer: only asked about when they hold secrets, since sending asks anyway */
  sent?: string[];
  /** shows that the files in `reads` exist, and nothing of what is in them */
  names?: boolean;
  /** shows files that another program picks */
  unseen?: boolean;
  /** may carry all environment variables */
  environment?: boolean;
}

/** Which files a search through folders picks. */
export interface Sweep {
  only: string[];
  not: string[];
  /** leaves out what .gitignore names */
  ignore?: boolean;
}

export interface ShellPlace {
  root: string;
  cwd: string;
  dialect?: Dialect;
}

// ---------- paths ----------

const RANK: Effect[] = ['read', 'write', 'unknown', 'outside', 'network', 'destructive'];
export const worse = (a: Effect, b: Effect): Effect => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a);

const isFolder = (path: string): boolean => !/^[\\/]{2}/.test(path) && (statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false);
const slashed = (p: string) => p.replaceAll('\\', '/');
export const isOutside = (p: string) => /^([a-z]:|\/)/i.test(p);
const hasGlob = (s: string) => /[*?[]/.test(s);

/** Where paths really lead. Only good for one command: the next one may find another link there. */
const known = new Map<string, string>();
export const forgetPaths = (): void => known.clear();

/** Real location of a path, also when its last parts do not exist yet. */
function real(path: string): string {
  if (/^[\\/]{2}/.test(path)) return path; // asking about a network share would already contact it
  let at = path;
  const rest: string[] = [];
  for (;;) {
    let there = known.get(at);
    // shortcut: a link more than 4096 letters down is not seen, look further when such paths turn up
    if (there === undefined && at.length <= 4096)
      try {
        known.set(at, (there = realpathSync.native(at)));
      } catch {} // not there yet
    if (there !== undefined) {
      if (rest.length) known.set(path, (there = join(there, ...rest)));
      return there;
    }
    const up = dirname(at);
    if (up === at) return path;
    rest.unshift(at.slice(up.length).replace(/^[\\/]/, ''));
    at = up;
  }
}

/** Project-relative path with forward slashes, '.' for the root itself, or absolute when outside. Follows links. */
export function place(root: string, cwd: string, path: string): string {
  let p = path;
  if (isWindows) {
    p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:/').replace(/^\/tmp(?=\/|$)/, () => tmpdir());
    if (/^[a-z]:$/i.test(p)) p += '/';
    // Windows opens "x.json." and "x.json::$DATA" as x.json
    p = p.replace(/::\$DATA$/i, '').split(/[\\/]/).map((s) => (/^\.+$/.test(s) ? s : s.replace(/[. ]+$/, ''))).join('/');
  }
  const abs = real(resolve(cwd, p));
  const rel = slashed(relative(real(resolve(root)), abs));
  if (rel === '') return '.';
  return rel === '..' || rel.startsWith('../') || isOutside(rel) ? slashed(abs) : rel;
}

interface Step {
  eat?: (c: string) => boolean;
  /** may eat any number of characters, also none */
  loops?: boolean;
  /** goes on at one of these without eating */
  skip?: number[];
}

/** `*`, `**`, `?`, `[a-z]` and `{a,b}`; case does not matter where the file system does not care. */
export function globRe(glob: string): { test(path: string): boolean } {
  glob = glob.replace(/\*{3,}/g, '**');
  const fold = (c: string) => (process.platform === 'linux' ? c : c.toLowerCase());
  const any = () => true;
  const inName = (c: string) => c !== '/';
  const exactly = (want: string): Step => ({ eat: (c) => fold(c) === fold(want) });
  let steps: Step[] = [];
  const open: { start: Step; ends: Step[] }[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    const end = c === '[' ? glob.indexOf(']', i + 2) : -1;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        steps.push({ skip: [steps.length + 1, steps.length + 3] }, { eat: any, loops: true }, exactly('/'));
      } else steps.push({ eat: any, loops: true });
    } else if (c === '*') steps.push({ eat: inName, loops: true });
    else if (c === '?') steps.push({ eat: inName });
    else if (end > 0) {
      try {
        const set = new RegExp(`^[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/[\\[\]]/g, '\\$&')}]$`, process.platform === 'linux' ? '' : 'i');
        steps.push({ eat: (x) => set.test(x) });
      } catch {
        return { test: (path) => path === glob };
      }
      i = end;
    } else if (c === '{' && glob.indexOf('}', i) > 0) {
      const start: Step = { skip: [steps.length + 1] };
      steps.push(start);
      open.push({ start, ends: [] });
    } else if (c === '}' && open.length) for (const e of open.pop()!.ends) e.skip = [steps.length];
    else if (c === ',' && open.length) {
      const stop: Step = {};
      steps.push(stop);
      open.at(-1)!.ends.push(stop);
      open.at(-1)!.start.skip!.push(steps.length);
    } else steps.push(exactly(c));
  }
  if (open.length) steps = [...glob].map(exactly);
  // Follows all possibilities side by side: a regular expression would try them one after another, which can take forever.
  const reach = (from: number[]): Set<number> => {
    const all = new Set(from);
    for (const n of all) for (const k of steps[n]?.loops ? [n + 1] : (steps[n]?.skip ?? [])) all.add(k);
    return all;
  };
  return {
    test(path) {
      let now = reach([0]);
      for (let i = 0; i < path.length && now.size; i++) now = reach([...now].filter((n) => steps[n]?.eat?.(path[i])).map((n) => (steps[n].loops ? n : n + 1)));
      return now.has(steps.length);
    },
  };
}

/** The files a path with a wildcard in its last part stands for now; the path itself otherwise. */
export function matches(root: string, path: string): string[] {
  const cut = path.lastIndexOf('/');
  const last = path.slice(cut + 1);
  const folder = cut < 0 ? '' : path.slice(0, cut + 1);
  if (!hasGlob(last) || hasGlob(folder) || path.startsWith('//')) return [path];
  try {
    const re = globRe(last.replace(/\*+/g, '*'));
    return readdirSync(resolve(root, folder || '.')).filter((n) => re.test(n)).map((n) => folder + n);
  } catch {
    return [];
  }
}

// The folders snapshot.ts skips by name. Keep the two lists the same.
const SKIP = new Set('.git .hg .svn node_modules .venv venv __pycache__ .next .turbo .cache target dist build out coverage .gradle Library Temp'.split(' '));

/** The first file or folder below `folder` that passes. Folders that undo skips are not searched. */
export function findUnder(root: string, folder: string, pass: (path: string, isFolder: boolean) => boolean): string | undefined {
  if (isOutside(folder) || folder.split('/').some((s) => SKIP.has(s))) return undefined;
  const todo = [folder];
  let seen = 0;
  // shortcut: stops after 20000 names, as snapshots do; raise it when larger projects are used
  for (const dir of todo) {
    let entries;
    try {
      entries = readdirSync(resolve(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > 20_000) return undefined;
      const path = dir === '.' ? e.name : `${dir}/${e.name}`;
      if (pass(path, e.isDirectory())) return path;
      if (e.isDirectory() && !SKIP.has(e.name)) todo.push(path);
    }
  }
  return undefined;
}

const inGit = (p: string) => p.split('/').some((s) => s.toLowerCase() === '.git');

/** Can undo bring this path back? */
function covered(root: string, path: string): boolean {
  if (path.split('/').some((s) => SKIP.has(s) || SKIP.has(s.toLowerCase()))) return false;
  try {
    const s = lstatSync(join(root, path));
    // shortcut: looks one level down for a repository, walk the folder if people lose large files nested in it
    return s.isDirectory() ? !existsSync(join(root, path, '.git')) : s.isFile() && s.size <= 5 * 1024 * 1024;
  } catch {
    return true;
  }
}

// ---------- parsing ----------

const U = '\0'; // stands for text that is only known when the command runs

type Part = { lit: string } | { name: string } | { dyn: true };
interface Word {
  parts: Part[];
  start: number;
  raw: string;
  quoted: boolean;
}
interface Cmd {
  words: Word[];
  redirects: { op: string; to: Word }[];
  stdin?: string;
  src: string;
  end: number;
  before: string;
  after: string;
  pipe: Cmd[]; // the commands that feed this one
  call: boolean; // PowerShell's & operator
}
type Item = Cmd | 'in' | 'out';

/** Arithmetic, e.g. (( x > 3 )). With a command inside it does not match and is read as commands. */
const SUM = /^\(\((?:[^()`$]|\$(?!\()|\([^()`]*\))*\)\)/;

class Parser {
  src: string;
  dialect: Dialect;
  i = 0;
  out: Item[] = [];
  broken = false;
  depth = 0;
  heredocs: { end: string; strip: boolean; plain: boolean; cmd: Cmd }[] = [];

  constructor(src: string, dialect: Dialect) {
    this.src = src;
    this.dialect = dialect;
  }

  fresh(before: string, pipe: Cmd[]): Cmd {
    return { words: [], redirects: [], src: this.src, end: this.i, before, after: '', pipe, call: false };
  }

  nested(close: string): void {
    if (++this.depth > 100) {
      this.broken = true;
      this.i = this.src.length;
      return;
    }
    this.out.push('in');
    this.list(close);
    this.depth--;
    this.out.push('out');
  }

  /** Another string that holds commands, e.g. the inside of backticks. */
  inner(src: string, text = false): void {
    const p = new Parser(src, this.dialect);
    p.depth = this.depth + 1;
    if (text) p.dquote([], undefined);
    else p.list();
    this.out.push('in', ...p.out, 'out');
    this.broken ||= p.broken;
  }

  list(close?: string): void {
    const { src } = this;
    const ps = this.dialect === 'powershell';
    let cmd = this.fresh(';', []);
    const flush = (op: string) => {
      const empty = !cmd.words.length && !cmd.redirects.length;
      if (empty && op === '\n') return; // "a |" goes on after the line break
      if (!empty) {
        cmd.after = op;
        // Its closing brackets would have ended this list too early.
        if (close === ')' && cmd.words[0]?.raw === 'case') this.broken = true;
        this.out.push(cmd);
      }
      cmd = this.fresh(op, op === '|' && !empty ? [...cmd.pipe, cmd] : []);
    };
    for (;;) {
      const c = src[this.i];
      const two = src.slice(this.i, this.i + 2);
      if (c === undefined) {
        flush('');
        if (close) this.broken = true;
        return;
      }
      if (c === ' ' || c === '\t' || c === '\r') this.i++;
      else if (this.dialect === 'bash' && /^\\\r?\n/.test(src.slice(this.i, this.i + 3))) this.i = src.indexOf('\n', this.i) + 1;
      else if (c === '\n') {
        flush('\n');
        this.i++;
        this.bodies();
      } else if (c === '#' && this.dialect !== 'cmd') {
        while (this.i < src.length && src[this.i] !== '\n') this.i++;
      } else if (c === close) {
        flush(close);
        this.i++;
        return;
      } else if (c === ')' || (c === '}' && ps)) {
        flush(')');
        this.i++;
      } else if (this.dialect === 'bash' && two === '((' && cmd.words.every((w) => /^(if|elif|while|until|for|!|then|do|else)$/.test(w.raw)) && SUM.test(src.slice(this.i, this.i + 400))) {
        this.i += SUM.exec(src.slice(this.i, this.i + 400))![0].length;
      } else if (this.dialect === 'bash' && c === '(' && cmd.words.length && /^\(\s{0,9}\)/.test(src.slice(this.i, this.i + 12)) && cmd.words.slice(0, -1).every((w) => /^(function|if|then|elif|else|do|while|until|!|time|\{)$/.test(w.raw)) && /[\w.:-]$/.test(cmd.words.at(-1)!.raw)) {
        // "name()": what follows is the body, a command of its own and not an argument.
        this.i = src.indexOf(')', this.i) + 1;
        cmd = this.fresh(';', []);
      } else if (this.dialect === 'bash' && c === '(' && cmd.words[0]?.raw === 'case' && cmd.words.at(-1)!.raw === 'in') this.i++; // case x in (x) …
      else if (c === '(' || (ps && (c === '{' || two === '@(' || two === '@{'))) {
        this.i += c === '@' ? 2 : 1;
        const start = this.i - 1;
        const starts = !cmd.words.length;
        this.nested(src[this.i - 1] === '{' ? '}' : ')');
        if (!starts || ps) cmd.words.push({ parts: [printed(src.slice(start + 1, this.i - 1))], start, raw: '(', quoted: true });
        cmd.end = this.i;
      } else if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
        this.i += 2;
        flush(two === '|&' ? '|' : two);
      } else if (two === '&>' || c === '<' || c === '>') this.redirect(cmd);
      else if (c === '&' && ps && !cmd.words.length) {
        cmd.call = true;
        this.i++;
      } else if (c === ';' || c === '|' || c === '&') {
        this.i++;
        flush(c);
      } else {
        const set = ps && !cmd.words.length && /^(\$[\w:]+)\s*([-+*/]?=)/.exec(src.slice(this.i, this.i + 200));
        if (set) {
          // $x=1 needs no spaces; read it as $x = 1.
          const [name, op] = [set[1], set[2]].map((raw, n): Word => ({ parts: [n ? { lit: raw } : { name: raw.slice(1).replace(/^env:/i, '') }], start: this.i, raw, quoted: false }));
          cmd.words.push(name, op);
          this.i += set[0].length;
        } else cmd.words.push(this.word());
        cmd.end = this.i;
      }
    }
  }

  redirect(cmd: Cmd): void {
    const { src } = this;
    const last = cmd.words.at(-1);
    if (last && !last.quoted && /^(\d+|\*)$/.test(last.raw) && last.start + last.raw.length === this.i) cmd.words.pop(); // 2>
    const op = /^(&>>|&>|<<<|<<-|<<|<\(|>\(|>>|>\||>&|<&|<>|>|<)/.exec(src.slice(this.i, this.i + 3))![0];
    this.i += op.length;
    if (op === '<(' || op === '>(') {
      this.nested(')');
      cmd.words.push({ parts: [{ dyn: true }], start: this.i, raw: op, quoted: true });
      cmd.end = this.i;
      return;
    }
    while (src[this.i] === ' ' || src[this.i] === '\t') this.i++;
    const to = this.word();
    cmd.end = this.i;
    const end = to.parts.every((p) => 'lit' in p) ? to.parts.map((p) => p.lit).join('') : to.raw.replace(/['"\\]/g, '');
    if (op === '<<' || op === '<<-') this.heredocs.push({ end, strip: op === '<<-', plain: /['"\\]/.test(to.raw), cmd });
    else if (!(/&$/.test(op) && /^(\d+|-)$/.test(to.raw))) cmd.redirects.push({ op, to });
  }

  bodies(): void {
    for (const h of this.heredocs.splice(0)) {
      const lines: string[] = [];
      while (this.i < this.src.length) {
        let end = this.src.indexOf('\n', this.i);
        if (end < 0) end = this.src.length;
        let line = this.src.slice(this.i, end).replace(/\r$/, '');
        this.i = Math.min(end + 1, this.src.length);
        if (h.strip) line = line.replace(/^\t+/, '');
        if (line === h.end) break;
        lines.push(line);
      }
      h.cmd.stdin = lines.join('\n');
      if (!h.plain) this.inner(h.cmd.stdin, true);
    }
  }

  word(): Word {
    const { src, dialect } = this;
    const start = this.i;
    const parts: Part[] = [];
    let quoted = false;
    const lit = (s: string) => {
      const last = parts.at(-1);
      if (last && 'lit' in last) last.lit += s;
      else parts.push({ lit: s });
    };
    const stop = dialect === 'powershell' ? /[\s;|&(){}<>]/ : /[\s;|&()<>]/;
    while (this.i < src.length) {
      const c = src[this.i];
      if (stop.test(c)) break;
      if (c === '"') {
        quoted = true;
        this.i++;
        this.dquote(parts, '"');
      } else if (c === "'" && dialect !== 'cmd') {
        quoted = true;
        let end = src.indexOf("'", this.i + 1);
        if (dialect === 'powershell') while (end >= 0 && src[end + 1] === "'") end = src.indexOf("'", end + 2);
        if (end < 0) {
          this.broken = true;
          end = src.length;
        }
        const text = src.slice(this.i + 1, end);
        lit(dialect === 'powershell' ? text.replaceAll("''", "'") : text);
        this.i = end + 1;
      } else if (dialect === 'powershell' && c === '@' && /['"]/.test(src[this.i + 1] ?? '')) {
        const mark = src[this.i + 1];
        let end = src.indexOf(`\n${mark}@`, this.i);
        if (end < 0) {
          this.broken = true;
          end = src.length;
        }
        const text = src.slice(this.i + 2, end).replace(/^\r?\n/, '');
        if (mark === '"') this.inner(text, true);
        quoted = true;
        lit(text);
        this.i = end + 3;
      } else if (dialect === 'bash' && c === '$' && src[this.i + 1] === '"') this.i++; // $"x" is "x" in the language of the computer
      else if (dialect === 'bash' && c === '$' && src[this.i + 1] === "'") {
        const m = /^\$'((?:[^'\\]|\\[^])*)'/.exec(src.slice(this.i));
        if (!m) this.broken = true;
        quoted = true;
        lit(ansi(m?.[1] ?? src.slice(this.i + 2)));
        this.i = m ? this.i + m[0].length : src.length;
      } else if ((dialect === 'bash' && c === '\\') || (dialect === 'powershell' && c === '`') || (dialect === 'cmd' && c === '^')) {
        const next = src[this.i + 1] ?? '';
        // Bash would drop these backslashes, but the person who wrote C:\x meant the folder.
        const windowsPath = c === '\\' && /^[a-z]:/i.test(src.slice(start, this.i));
        if (next !== '\n') lit(windowsPath ? c + next : next);
        this.i += 2;
      } else if (c === '%' && dialect === 'cmd') {
        const m = /^%(\w+)%/.exec(src.slice(this.i));
        if (m) parts.push({ name: m[1] });
        else lit(c);
        this.i += m ? m[0].length : 1;
      } else if (!this.dollar(parts)) {
        lit(c);
        this.i++;
      }
    }
    return { parts, start, raw: src.slice(start, this.i), quoted };
  }

  /** Text in double quotes, up to `close`, or to the end for the body of a heredoc. */
  dquote(parts: Part[], close: '"' | undefined): void {
    const { src, dialect } = this;
    let text = '';
    const flush = () => {
      if (text) parts.push({ lit: text });
      text = '';
    };
    for (;;) {
      const c = src[this.i];
      if (c === undefined) {
        flush();
        if (close) this.broken = true;
        return;
      }
      if (c === close) {
        this.i++;
        if (dialect !== 'powershell' || src[this.i] !== '"') {
          if (!text && !parts.length) parts.push({ lit: '' });
          return flush();
        }
        text += '"';
        this.i++;
      } else if (dialect === 'bash' && c === '\\' && /["\\$`\n]/.test(src[this.i + 1] ?? '')) {
        if (src[this.i + 1] !== '\n') text += src[this.i + 1];
        this.i += 2;
      } else if (dialect === 'powershell' && c === '`') {
        text += src[this.i + 1] ?? '';
        this.i += 2;
      } else {
        const before = parts.length;
        const kept = text;
        if (kept) parts.push({ lit: kept });
        if (this.dollar(parts)) text = '';
        else {
          parts.length = before;
          text = kept + c;
          this.i++;
        }
      }
    }
  }

  /** Variables and command substitution. False when the text here is neither. */
  dollar(parts: Part[]): boolean {
    const { src, dialect } = this;
    const c = src[this.i];
    if (dialect === 'cmd') return false;
    if (c === '`' && dialect === 'bash') {
      const m = /^`((?:[^`\\]|\\[^])*)`/.exec(src.slice(this.i));
      if (!m) this.broken = true;
      this.inner((m?.[1] ?? src.slice(this.i + 1)).replace(/\\([`\\$])/g, '$1'));
      this.i = m ? this.i + m[0].length : src.length;
      parts.push(printed(m?.[1] ?? ''));
      return true;
    }
    if (c !== '$') return false;
    const rest = src.slice(this.i, this.i + 400);
    const sum = dialect === 'bash' && /^\$\(\(([^()]|\([^()]*\))*\)\)/.exec(rest);
    if (sum && !/[`]|\$\(/.test(sum[0].slice(2))) {
      this.i += sum[0].length;
      parts.push({ dyn: true });
      return true;
    }
    if (src[this.i + 1] === '(') {
      const from = (this.i += 2);
      this.nested(')');
      parts.push(printed(src.slice(from, this.i - 1)));
      return true;
    }
    if (src[this.i + 1] === '{') {
      let depth = 0;
      let end = this.i + 1;
      for (; end < src.length; end++) {
        if (src[end] === '{') depth++;
        else if (src[end] === '}' && --depth === 0) break;
      }
      if (end >= src.length) this.broken = true;
      const body = src.slice(this.i + 2, end);
      if (/`|\$\(/.test(body)) this.inner(body, true);
      parts.push(/^(env:)?\w+$/i.test(body) ? { name: body.replace(/^env:/i, '') } : { dyn: true });
      this.i = end + 1;
      return true;
    }
    const m = (dialect === 'powershell' ? /^\$((?:env:)?\w+|[?$^])((?:\.\w+|\[[^\]]*\])*)/i : /^\$(\w+|[?$!@*#-])()/).exec(rest);
    if (!m) return false;
    // The full name of a file is that file.
    parts.push(m[2] && !/^\.(fullname|path|pspath|providerpath)$/i.test(m[2]) ? { dyn: true } : { name: m[1].replace(/^env:/i, '') });
    this.i += m[0].length;
    return true;
  }
}

const ansi = (s: string) =>
  s.replace(/\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|([0-7]{1,3})|([^]))/gi, (_, x, u, o, ch) =>
    x || u ? String.fromCharCode(parseInt(x || u, 16)) : o ? String.fromCharCode(parseInt(o, 8)) : (({ n: '\n', t: '\t', r: '\r' }) as Record<string, string>)[ch] ?? ch,
  );

/** What a command substitution gives, when that is clear without running it. */
function printed(code: string): Part {
  const plain = code.replace(/\([^()]*\)/g, U);
  if (/^\s*join-path\s[^()|;]*$/i.test(plain)) {
    const names = plain.match(/(?:"[^"]*"|'[^']*'|[^\s,"'])+/g)!.slice(1).filter((w) => !w.startsWith('-')).map((w) => w.replace(/["']/g, ''));
    return { lit: names.join('/').replace(/^\$(home|env:userprofile)\b/i, () => homedir()).replace(/\$[\w:]+/g, U) };
  }
  if (/^\s*mktemp(\s+-d)?\s*$/.test(code)) return { lit: '/tmp/tmp.x' };
  const said = /^\s*echo\s+(["']?)([\w./~@%+:=-]+)\1\s*$/.exec(code)?.[2];
  if (said) return { lit: said };
  return /^\s*pwd(\s+-[LP])?\s*$/.test(code) ? { name: 'PWD' } : /^\s*git rev-parse --show-toplevel\s*$/.test(code) ? { name: '(git root)' } : { dyn: true };
}

// ---------- what programs do ----------

const words = (s: string) => new Set(s.trim().split(/\s+/));

const NO_PATHS = words(`echo printf true false : test [ [[ basename dirname which where whereis type date whoami hostname uname id env printenv ps
  tr seq sleep expr let read export set unset local declare typeset readonly shopt exit return break continue wait jobs history hash fg bg disown shift
  getopts nproc free uptime clear cls tty locale ver tasklist systeminfo pwd dirs groups arch cal umask ulimit write-host write-output write-error
  write-warning write-verbose start-sleep out-null out-string get-date get-command get-process get-service get-member get-variable get-random get-host
  get-location where-object foreach-object select-object sort-object group-object measure-object format-table format-list format-wide convertto-json
  convertfrom-json convertto-csv convertfrom-csv convertto-html compare-object join-path split-path get-alias get-help get-module get-ciminstance
  get-wmiobject get-computerinfo get-psdrive get-history get-culture get-uiculture set-strictmode new-timespan new-object set-variable new-variable`);
const READS = words(`ls cat bat batcat head tail wc uniq cut grep egrep fgrep rg ag ack zgrep zcat find fd fdfind tree file stat du df realpath readlink more less
  diff cmp comm jq yq awk gawk mawk sed nl od xxd hexdump strings md5sum sha1sum sha256sum sha512sum shasum cksum column fold paste tac rev join look bc
  sort findstr dir fc certutil get-childitem get-content get-item get-itemproperty get-itempropertyvalue get-filehash get-acl test-path resolve-path
  select-string import-csv import-clixml format-hex cloc tokei scc`);
const FIRST_IS_TEXT = words('grep egrep fgrep zgrep rg ag ack jq yq findstr');
const GREP = '-[EFGHILPRTUVZabchilnoqrsuvwxyz0-9]*';
const RG = '-[FHILNPSUVacehilnopqsuvwxz0.]*';
const LONG = '--(glob|iglob|type|type-not|include|exclude|exclude-dir|exclude-from|max-count|max-depth|context|after-context|before-context|regexp|file|sort|sortr|replace)';
/**
 * Options of a reader whose next word is no file, and those that bring the text to look for. The word after any other option
 * counts as a file: one number too many does no harm, one file too few does.
 */
const VALUED: [programs: RegExp, valued: RegExp, text: RegExp][] = [
  [/^[efz]?grep$/, new RegExp(`^(${GREP}[ABCDdefm]|${LONG})$`), new RegExp(`^(${GREP}[ef]|--(regexp|file)(=|$))`)],
  [/^rg$/, new RegExp(`^(${RG}[ABCEMTdefgjmrt]|${LONG})$`), new RegExp(`^(${RG}[ef]|--(regexp|file|files|type-list)(=|$))`)],
  [/^(ag|ack)$/, /^(-[a-zA-Z]*[ABCGgm]|--(context|after|before|max-count|ignore|ignore-dir))$/, /^$/],
  [/^[jy]q$/, /^--(arg|argjson)$/, /^(-[a-zA-Z]*f|--from-file)/],
  [/^(cut|paste)$/, /^-[nsz]*[bcdf]$/, /^$/],
  [/^sort$/, /^-[bdfghiMnRrVcCmsuz]*[ktS]$/, /^$/],
  [/^tree$/, /^-[ILP]$/, /^$/],
  [/^diff$/, /^(-[Ix]|--(exclude|ignore-matching-lines))$/, /^$/],
];
const WHOLE_ENV = /^(env|printenv)( -\S+)*$|^set$|^(export|declare|typeset)( -[px]+)?$|^(get-childitem|get-item|gci|gi|dir|ls)( -\S+)* env:\W*$|^\[(system\.)?environment\]::getenvironmentvariables/i;
const WRITES = words(`touch mkdir md tee truncate chmod chown chgrp install patch tar zip unzip gzip gunzip bzip2 xz 7z 7za sponge split csplit
  attrib compress-archive expand-archive`);
const PS_WRITES = words(`set-content add-content clear-content out-file new-item rename-item tee-object export-csv export-clixml set-item set-itemproperty
  new-itemproperty remove-itemproperty set-acl unblock-file copy-item move-item`);
const DELETES = words('rm del erase rd rmdir unlink shred rimraf remove-item trash');
/** Programs that show what is in the files they are given. */
const SHOWS = words(`cat bat batcat head tail less more grep egrep fgrep zgrep rg ag ack awk gawk mawk sed nl od xxd hexdump strings tac rev paste fold column cut
  sort uniq comm diff jq yq get-content select-string format-hex import-csv`);
const NETWORK = words(`curl wget http https xh mtr ab siege snmpwalk evil-winrm ldapsearch aria2c ssh scp sftp ftp telnet nc ncat netcat socat ping tracert traceroute dig nslookup gh glab hub aws gcloud
  gsutil az heroku vercel netlify fly flyctl wrangler firebase supabase railway kubectl helm terraform tofu pulumi ansible ansible-playbook rclone rsync
  twine ngrok cloudflared mail sendmail net invoke-webrequest invoke-restmethod start-bitstransfer test-netconnection resolve-dnsname send-mailmessage
  install-module install-package install-script publish-module update-module winget choco scoop brew apt apt-get dnf yum pacman apk snap ollama`);
/** Programs that probe other computers. */
const SCANNERS = words(`nmap masscan rustscan zmap naabu nikto sqlmap nuclei ffuf gobuster dirb dirsearch feroxbuster wfuzz httpx subfinder amass assetfinder
  katana gau waybackurls dnsx hakrawler gospider wpscan hydra medusa ncrack whatweb wafw00f commix dalfox arjun testssl sslscan sslyze theharvester zap zap-cli
  msfconsole crackmapexec netexec nxc enum4linux smbclient fierce dnsrecon fping hping3 arp-scan nbtscan`);
/** Network programs whose arguments name the computer they talk to. */
export const AIMED = words('ssh scp sftp ftp telnet nc ncat netcat socat ping tracert traceroute dig nslookup test-netconnection resolve-dnsname http https xh mtr ab siege snmpwalk evil-winrm ldapsearch');
const scannerIn = (word: string) => SCANNERS.has(word.slice(word.lastIndexOf('/') + 1).toLowerCase().replace(/(:[\w.-]+)?$/, '').replace(/\.(exe|py|sh|pl|rb)$/, ''));

/** Scanner words that are no target: what to do, and the services to try. */
const VERBS = /^(enum|intel|track|viz|dir|dns|url|vhost|fuzz|s3|gcs|scan|quick-scan|active-scan|spider|run|brute|ssh|smb|ftp|rdp|ldap|mssql|mysql|postgres|winrm|vnc|telnet|wmi|https?(-\w+)*)$/;
const BARE_FLAG = /^-(s[A-Za-z]{1,3}|P[A-Z]\S*|p[\d-]\S*|T[0-5]|v+|d+|[AOnRFr6q]|-(open|reason|traceroute|system-dns|silent|batch|verbose|[\w-]+=.*))$/;
const AIMS = /^--?(url|host|target|targets|domain|range|addresses|ip)$/;

/** The computers a command names, or none when that cannot be told for all of it. A scan has to say so for every word. */
function targetsOf(args: string[], piped: boolean, scan = false): string[] {
  // 10.0.5.$i lies somewhere in 10.0.5.0/24.
  args = args.map((a) => a.replace(/^((?:\d{1,3}\.){1,3})\0[\d.\0]*$/, (_, start: string) => {
    const parts = start.split('.').length - 1;
    return `${start}${'0.'.repeat(3 - parts)}0/${8 * parts}`;
  }));
  // What comes after the computer's name is a port or a command. An unseen word before it may be the name itself.
  if (!scan && args.some((a) => a.includes(U))) args = args.slice(0, args.findIndex((a) => a.includes(U)));
  // A list of targets in a file, standard input or a variable: what it reaches is not in the command.
  if (piped || args.some((a) => a.includes(U) || /^(-l|-iL|-iR|-list|-dL|-df|-M|--list|--input-file|--include-?file)(=|$)/.test(a))) return [];
  const found = new Set<string>();
  const twoUrls = args.indexOf('-u') !== args.lastIndexOf('-u'); // a single one may be a user name
  for (const [n, arg] of args.entries()) {
    const word = arg.replace(/^--?[\w-]+=/, '');
    const before = args[n - 1] ?? '';
    if (scan && before === '--exclude') continue;
    for (const one of !scan ? [word] : word.includes('://') ? word.split(/,(?=[a-z]+:\/\/)/i) : word.split(',')) {
      const m = /^(?:([a-z][\w+.-]*):\/\/)?(?:[^@/\s]*@)?((?:[a-z0-9_*-]+\.)+[a-z][a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|localhost)\.?(?::[\w,-]*)?([/?#].*)?$/i.exec(one);
      // "out.json" is a file and not a computer.
      const isFile = !m?.[1] && !m?.[3] && /\.(txt|json|jsonl|xml|csv|html?|md|log|ya?ml|lst|list|conf|py|js|ts|php|gnmap|nmap|sarif|pem|crt|key|db|gz)$/i.test(m?.[2] ?? one);
      if (m && !isFile) found.add(m[2].toLowerCase());
      if (!scan || isFile || (m && !(!m[1] && /^\/\d+$/.test(m[3] ?? '')))) continue;
      if (/^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}(\/\d+)?$/i.test(one) && before !== '--spoof-mac') found.add(`[${one.toLowerCase()}]`);
      // 10.0.0.1-50, 10.0.*.1, 10.0.0.1,2 and host/24 are many computers.
      else if (m || /^\d{1,3}\.[\d*,-]+\.[\d.,*/-]+$/.test(word) || /[^\x20-\x7e]/.test(one) || /^[\\/]{2}/.test(one)) return [];
      // A word that is neither an option, its value, a file nor a verb may be the name of a computer nearby.
      else if (one && !arg.startsWith('-') && (!before.startsWith('-') || BARE_FLAG.test(before) || AIMS.test(before) || (twoUrls && before === '-u')) && !/[\\/]|\.\w+$/.test(one) && !VERBS.test(one)) return [];
    }
  }
  return [...found];
}

/** Readers that say which files there are, and not what is in them. */
const NAMES = words('ls dir tree file stat du df wc realpath readlink get-childitem get-item get-acl test-path resolve-path');
/** "host:path" as scp and rsync write it, also s3://bucket; on Windows one letter is a drive. */
const AWAY = process.platform === 'win32' ? /^[^/\\]{2,}:/ : /^[^/\\]+:/;

const SYSTEM = words(`docker podman nerdctl systemctl service sc schtasks crontab at reg regedit setx netsh icacls takeown wsl start start-process open xdg-open
  explorer launchctl defaults mount umount subst wmic osascript sysctl mklink doskey assoc ftype runas powercfg start-job register-scheduledtask
  set-executionpolicy set-service start-service restart-service add-type invoke-command enter-pssession set-clipboard get-clipboard su watch script parallel rundll32 mshta runuser chroot`);
/** Settings and tasks that make the computer start a program later. */
export const STARTS = 'sets up a program that starts by itself';
const SELF_START = /^(crontab (?!-l)|at (?!-[lrdcV])|new-service|schtasks .*\/create|reg add .*\\(run(once)?|winlogon|image file execution options)(\\|\s|$)|sc create|register-scheduledtask|systemctl .*\benable\b|launchctl (load|bootstrap|enable|submit))/i;
/** Places in PowerShell that look like folders and are settings of Windows. */
const REGISTRY = /^(microsoft\.powershell\.\w+\\)?(hk\w+|registry|cert|wsman)::?/i;
const FATAL = words(`shutdown reboot halt poweroff fdisk parted diskpart format initialize-disk remove-partition wipefs vssadmin bcdedit cipher kill pkill killall taskkill stop-process stop-computer
  restart-computer stop-service format-volume clear-disk clear-recyclebin remove-service srm logoff`);
const SHELLS = words('bash sh zsh dash ksh fish cmd powershell pwsh');
const INTERPRETERS = words('python python2 python3 py node nodejs deno bun ruby perl php lua rscript tsx ts-node osascript');
/** Programs a saved permission may never cover as a whole. */
const NEVER_GRANT = new Set([...SCANNERS, ...SHELLS, ...INTERPRETERS, ...DELETES, ...words('curl wget ssh scp sftp http https nc ncat netcat socat invoke-webrequest invoke-restmethod sudo doas eval iex invoke-expression find xargs dd kill pkill killall taskkill stop-process')]);
const TWO_WORDS = words(`git npm pnpm yarn bun npx bunx pip pip3 uv poetry pipenv pdm rye conda mamba micromamba cargo go gem bundle composer dotnet docker podman kubectl helm terraform
  tofu pulumi brew apt apt-get dnf yum pacman apk choco winget scoop systemctl service netsh reg make mvn gradle ollama vercel netlify fly wrangler firebase supabase`);
/** Tools people run through npx all day; asking about them each time would only teach people to click yes. */
const KNOWN_TOOLS = words(`tsc tsx ts-node vitest jest mocha ava c8 nyc eslint prettier biome oxlint stylelint vite webpack rollup esbuild parcel turbo nx
  playwright cypress next astro svelte-check vue-tsc prisma tailwindcss knip rimraf`);

const ALIASES: Record<string, string> = {
  ri: 'remove-item', gc: 'get-content', fhx: 'format-hex', rvpa: 'resolve-path', ipcsv: 'import-csv', gci: 'get-childitem', gi: 'get-item', ni: 'new-item', mi: 'move-item', cpi: 'copy-item', rni: 'rename-item', ren: 'rename-item',
  rename: 'rename-item', sl: 'cd', chdir: 'cd', 'set-location': 'cd', pushd: 'cd', 'push-location': 'cd', popd: 'popd', 'pop-location': 'popd', iwr: 'invoke-webrequest', irm: 'invoke-restmethod',
  iex: 'invoke-expression', saps: 'start-process', spps: 'stop-process', sls: 'select-string', select: 'select-object', sort: 'sort-object', '%': 'foreach-object',
  foreach: 'foreach-object', '?': 'where-object', where: 'where-object', measure: 'measure-object', ft: 'format-table', fl: 'format-list', ac: 'add-content', clc: 'clear-content',
  sc: 'set-content', cp: 'copy-item', copy: 'copy-item', mv: 'move-item', move: 'move-item', xcopy: 'cp', robocopy: 'cp', compare: 'compare-object', group: 'group-object', tee: 'tee-object', type: 'get-content', cat: 'get-content', kill: 'stop-process',
};
const POSIX_ALIASES: Record<string, string> = { copy: 'cp', xcopy: 'cp', robocopy: 'cp', move: 'mv', ren: 'mv', rename: 'mv', chdir: 'cd', pushd: 'cd' };

/** Programs that start the program behind them, with those of their options that take the next word as their value. */
const WRAPPERS = new Map<string, RegExp>([
  ...['nohup', 'setsid', 'command', 'builtin', 'unbuffer', 'winpty', 'chronic', 'busybox', 'toybox', 'proxychains', 'proxychains4', 'torsocks', 'call', 'firejail', 'valgrind', 'entr'].map((n) => [n, /^$/] as [string, RegExp]),
  ['nice', /^(-n|--adjustment)$/], ['ionice', /^(-[cn]|--class|--classdata)$/], ['stdbuf', /^(-[ioe]|--input|--output|--error)$/], ['exec', /^-a$/], ['arch', /^-(arch|e)$/], ['caffeinate', /^-[tw]$/],
  ['time', /^(-[fo]|--format|--output)$/], ['gtime', /^(-[fo]|--format|--output)$/], ['strace', /^-[abeEIoOpPsSuX]$/], ['ltrace', /^-[aeFlnopsuwx]$/], ['taskset', /^$/], ['flock', /^(-[wE]|--timeout|--wait|--conflict-exit-code)$/],
  ['xvfb-run', /^(-[efnpsw]|--(error-file|auth-file|server-num|server-args|xauth-protocol|wait))$/], ['systemd-run', /^(-[pEuMH]|--(unit|property|setenv|slice|uid|gid|nice|working-directory|description|machine|host))$/],
]);
/** Options before the subcommand that take the next word: "npm --prefix web install". */
const LEAD = /^(--(package|prefix|dir|cwd|filter|filter-prod|workspace|directory|project|manifest-path|namespace|context|loglevel|log-level|reporter|registry|cache|cache-dir|userconfig|globalconfig|script-shell|otp|timeout|retries|index-url|extra-index-url|trusted-host|proxy|cert|client-cert|python|log|color|config|config-file|host|kubeconfig)|-[CFwfnHZP])$/;
const VERB = /^(i|in|it|ci|install|add|update|up|upgrade|remove|rm|uninstall|rebuild|audit|publish|login|exec|x|dlx|create|run|sync|pip|tool)$/;
function leading(name: string, args: string[]): number {
  let n = 0;
  // cargo +nightly; "pnpm -w add x", where -w stands alone
  while (n < args.length && /^[-+]./.test(args[n])) n += LEAD.test(args[n]) && !VERB.test(args[n + 1] ?? '') ? 2 : 1;
  if (name !== 'yarn') return n;
  if (args[n] === 'global') return n + 1;
  if (args[n] === 'workspace') return Math.min(n + 2, args.length);
  if (args[n] !== 'workspaces' || args[n + 1] !== 'foreach') return n;
  for (n += 2; /^-./.test(args[n] ?? ''); n++) if (/^(-j|--(include|exclude|from|jobs))$/.test(args[n])) n++;
  return Math.min(n, args.length);
}

const INSTALLS = /^(?:npm (?:r|it|ic|cit|ins|inst|insta|instal|isnt\w*|clean-install\S*|install-\S+|unlink)(?: |$)|bun a |pipx (?!list|environment)|go run (?:-\S+ )*[^\s@]+@|(?:npm|pnpm|yarn|bun) (?:i|in|install|add|ci|update|up|upgrade|remove|rm|un|uninstall|link|dedupe|rebuild|audit|outdated|view|info|show|search|create|import)(?: |$)|pip3? (?:install|uninstall|download|wheel)|uv (?:add|remove|sync|lock|pip|tool|python)|(?:poetry|pipenv|pdm|rye) (?:add|install|update|remove|lock|uninstall|sync)|(?:conda|mamba) (?!list|info|env list)|micromamba (?:install|create|update|remove|env)|cargo (?:add|remove|install|binstall|uninstall|update|fetch|search)|go (?:get|install|mod (?:tidy|download))|gem (?:install|uninstall|update)|bundle (?:install|update|add|$)|composer (?:install|require|update|remove)|dotnet (?:add|restore|tool|workload|package (?:add|update))|deno (?:install|add)|nix (?:profile|(?:run|shell|develop|build) (?:-\S+ )*[^-\s./#]\S*[:#])|nix-shell (?:.* )?-p|nix-env -i|corepack |(?:mise|asdf|nvm|fnm|volta|rustup|pixi|cabal|opam|luarocks|vcpkg|conan|sdk|pod) (?:install|add|update|upgrade)|mise use|rustup toolchain install|(?:flutter|dart) pub (?:add|get|upgrade)|mix deps\.get|swift package (?:update|resolve)|cpanm? |code --install-extension)/;
const PUBLISHES = /^(?:(?:npm|pnpm|yarn|bun) (?:publish|unpublish|login|logout|adduser|token|deprecate|owner|access|dist-tag|star|profile|team|org|hook)|cargo (?:publish|login|logout|yank|owner)|gem (?:push|yank|signin)|(?:poetry|uv|hatch|flit) publish|dotnet nuget|(?:docker|podman) (?:push|login))(?: |$)/;

const GIT_READ = words(`status diff log show blame grep describe shortlog rev-parse rev-list ls-files ls-tree cat-file check-ignore merge-base name-rev for-each-ref help
  version var whatchanged count-objects fsck diff-tree diff-index diff-files show-ref cherry range-diff verify-commit annotate`);
const GIT_WRITE = words('add commit mv init apply am switch checkout restore merge rebase cherry-pick revert reset rm sparse-checkout notes bisect stash branch tag worktree remote config format-patch archive bundle gc');
const GIT_NET = words('push pull fetch clone ls-remote submodule lfs send-email svn request-pull');

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0)$/i;

interface Doing {
  nature: Effect;
  why: string;
  reads?: string[];
  writes?: string[];
  deletes?: string[];
  /** many files at once, chosen by a search */
  bulk?: boolean;
  hosts?: string[];
  canon?: string[];
  /** works on the folder it runs in */
  here?: boolean;
  /** arguments that may be paths, of a program we do not know */
  mentions?: string[];
  code?: string;
  sealed?: boolean;
  scan?: boolean;
  sweep?: Sweep;
  wrappers?: string[];
  sent?: string[];
  names?: boolean;
  unseen?: boolean;
  /** the paths a search lists, for the program that gets them */
  finds?: string[];
}
/** What a program hands on. As `files` the next cmdlet opens them, as text it does not. */
interface Feed {
  paths: string[];
  sweep?: Sweep;
  files?: boolean;
}

/** What an option is given, however it is written: -o X, -oX, -uoX, --output X, --output=X. */
function given(args: string[], ...names: string[]): string[] {
  const values = names.map((name) => new RegExp(name.startsWith('--') ? `^${name}(?:=([^]*))?$` : `^-[abcEfghiJjkLmnPpqrsStuvxz]*?${name[1]}([^]*)$`));
  return args.flatMap((a, n) => {
    const hit = values.map((re) => re.exec(a)).find(Boolean);
    return hit ? [hit[1] || (args[n + 1] ?? U)] : [];
  });
}

/** What a search picks below these folders, or the folders themselves when no name narrows it. */
const below = (folders: string[], names: string[]) => (names.length ? folders.flatMap((f) => names.map((n) => `${f.replace(/[\\/]+$/, '')}/**/${n}`)) : folders);

/** Which files a recursive search looks into, when it also reaches those that may hold secrets. */
function sweepOf(name: string, args: string[]): Sweep | undefined {
  const has = (re: RegExp) => args.some((a) => re.test(a));
  if (name === 'find') {
    const picks = args.flatMap((a, n) => (/^-i?(name|path|wholename)$/.test(a) ? [{ glob: /name$/.test(a) && !/whole/.test(a) ? args[n + 1] ?? '' : (args[n + 1] ?? '').replace(/\*+/g, '**'), name: /^-i?name$/.test(a), not: /^(!|-not)$/.test(args[n - 1] ?? '') || args[n + 2] === '-prune' }] : []));
    if (args.some((a, n) => a === '-type' && args[n + 1] === 'd')) return undefined;
    if (args.some((a, n) => /^(!|-not)$/.test(a) && args[n + 1] === '(')) return { only: [], not: [] };
    const only = picks.filter((p) => !p.not);
    return { only: (only.some((p) => p.name) ? only.filter((p) => p.name) : only).map((p) => p.glob), not: picks.filter((p) => p.not).map((p) => p.glob) };
  }
  if (/^[efz]?grep$/.test(name)) return has(/^-[EFGHILPTUZabchilnoqsvwxyz]*[rR]|^--(dereference-)?recursive$/) ? { only: given(args, '--include'), not: given(args, '--exclude', '--exclude-dir') } : undefined;
  if (name === 'fd' || name === 'fdfind') return has(/^-[a-zA-Z]*[Hu]|^--(hidden|unrestricted)$/) ? { only: given(args, '-e', '--extension').map((e) => `*.${e}`), not: given(args, '-E', '--exclude'), ignore: !has(/^-[a-zA-Z]*[Iu]|^--(no-ignore|unrestricted)/) } : undefined;
  if (name !== 'rg' && name !== 'ag') return undefined;
  const globs = given(args, '-g', '--glob', '--iglob');
  const only = globs.filter((g) => !g.startsWith('!'));
  const every = has(/^-[FHINPSUachilnopqsvwxz]*u|^--(no-ignore|unrestricted)/);
  // Without these it skips dot files; a glob that names them brings them back.
  if ((!only.length && !every && !has(/^(--hidden|-\.)$/)) || has(/^(-t|--type(=|$))/)) return undefined;
  return { only, not: globs.filter((g) => g.startsWith('!')).map((g) => g.slice(1)), ignore: !only.length && !every };
}

/** Does it show the lines of the files, and not only their names or how many there are? */
const shows = (name: string, args: string[]) =>
  SHOWS.has(name) && !(/grep$|^(rg|ag)$/.test(name) && args.some((a) => /^-[EFGHINPRSTUabhinoprsuvwxyz]*[lcq]|^--(files.*|count.*|quiet|silent)$/.test(a) || (name !== 'rg' && /^-[EFGHIPRTUabhinorsvwxyz]*L/.test(a))));

/** Arguments that are not options. `valued` matches options whose next argument belongs to them. */
function positional(args: string[], valued = /^$/): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return [...out, ...args.slice(i + 1)];
    if (/^-./.test(args[i])) {
      if (valued.test(args[i])) i++;
    } else out.push(args[i]);
  }
  return out;
}

const PS_PATH = /^-(path|literalpath|lp|filepath|outfile|pspath)$/i;
const PS_TO = /^-(des\w*|newname)$/i;
const PS_VALUE = /^-(filter|include|exclude|value|itemtype|type|encoding|name|target|erroraction|ea|warningaction|depth|stream|pattern|property|first|last|skip|delimiter|separator|inputobject|credential|totalcount|tail)$/i;
/** `to` is where a copy goes or a new name; each free argument is a list, because "a, b" is one of them. */
function psPaths(words: string[]): { named: string[]; to: string[]; free: string[][] } {
  const args: string[] = [];
  for (const w of words)
    if (/^[^-][^]*,$/.test(args.at(-1) ?? '') || (w.startsWith(',') && /^[^-]/.test(args.at(-1) ?? ''))) args[args.length - 1] += w;
    else args.push(w);
  const [named, to]: string[][] = [[], []];
  const free: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    const [flag, value] = /^(-[a-z]+):(.+)$/i.exec(args[i])?.slice(1) ?? [args[i]];
    if (PS_PATH.test(flag) || PS_TO.test(flag)) (PS_TO.test(flag) ? to : named).push(...(value ?? args[++i] ?? '').split(','));
    else if (PS_VALUE.test(flag)) value ?? i++;
    else if (!flag.startsWith('-')) free.push(args[i].split(',').filter(Boolean));
  }
  return { named, to, free };
}

/** Words that look like the path of a file, for a program we do not know. */
const pathish = (args: string[]) => args.map((a) => (/^--?[\w-]+=/.test(a) ? a.replace(/^[^=]*=/, '') : a)).filter((a) => !/^-|^\w+:\/\/|^\/[a-z?]{1,2}$/i.test(a) && /[\\/]|^\.\.$|^~|^[a-z]:|\.\w+$/i.test(a));
const FOREIGN = /^(--registry=)?https?:\/\/(?!registry\.(npmjs\.org|yarnpkg\.com)(\/|$))/;
/** Other names of standard input. */
const STDIN = /^(-|\/dev\/(stdin|fd\/0)|\/proc\/self\/fd\/0)$/;

const CODE_DELETES = /\brm(dir)?(Sync)?\s*\(|\bunlink|rmtree|os\.remove|os\.rmdir|removeSync|(?<![\w.])remove\(|(\b(Deno|fs\w*)|["']fs-extra["']\))\.remove\(|\bdel(ete)?Sync|(File|Directory|Dir|IO|Path)\]?(\.|::)(delete|unlink)|FileUtils|rimraf|remove-item|\brm\s+-|\bunlink\b|File::Path/i;
/** The calls among them, with their first argument when that is a plain text. */
const CODE_TARGETS = /(?:\brm(?:dir)?(?:Sync)?|\bunlink(?:Sync)?|rmtree|\bremove(?:Sync|dirs)?|\bdel(?:ete)?Sync|(?:\.|::)Delete|rimraf(?:\.sync)?)\s*\(\s*(?:(["'`])([^"'`]*)\1\s*(?=[,)]))?/gi;
/** The folder of the person, or another one than the code starts in. */
const CODE_ELSEWHERE = /homedir|expanduser|\.home\b|\bHOME\b|USERPROFILE|HOMEPATH|chdir/i;
const CODE_RUNS = /child_process|execSync|execFile|\bspawn|subprocess|os\.(system|popen|exec)|\bsystem\s*[("']|popen|Deno\.(Command|run)|Bun\.(spawn|\$)|\bshell_exec|passthru|Process\]?(\.|::)start|\beval\s*\(|(?<![.\w])exec\s*["']|(?<![.\w])exec\s*\(|__import__|fromCharCode|b64decode|FromBase64|atob\(|process\.kill|os\.kill/i;
const CODE_NET = /https?:\/\/(?!localhost|127\.|\[::1\])|(?<![.\w])fetch\s*\(|urllib(?!\.parse)|TcpClient|UdpClient|Net\.(Dns|WebRequest)|\brequests\.|http\.client|["'](node:)?(https?|net|dgram|tls|http2)["']|["'](npm|jsr):|\bsocket\b|WebClient|HttpClient|XMLHTTP|WinHttp|\.Download(?:String|File|Data)|Net::HTTP|LWP::|WebSocket/i;
const CODE_WRITES = /writeFile|appendFile|createWriteStream|renameSync|\.rename\(|copyFile|cpSync|mkdir|\bopen\s*\([^)]{0,300},\s*(mode\s*=\s*)?["'][rwax+b]*[wax+]|write_(text|bytes)|(File|Directory)\]?(\.|::)(Write|Append|Create|Move|Copy|Replace)|file_put_contents|truncate|symlink/i;
export const UNNAMED = 'runs code that deletes files it does not name';
const CODE_PATHS = /["'`]((?:\.\.[\\/]|~[\\/]|[a-z]:[\\/]|\/(?:[a-z]\/|etc|home|usr|var|tmp|root|Users|mnt|opt|proc))[^"'`]*)["'`]/gi;

/** PowerShell methods that do more than work on a text or number. */
const PS_ACTS = /(?:\.|::)(?!(?:To\w+|Trim\w*|Split|Replace|Substring|Contains\w*|StartsWith|EndsWith|IndexOf|Pad(?:Left|Right)|Join|Format|Round|Floor|Ceiling|Max|Min|Parse|Equals|Exists|ReadAll(?:Text|Lines|Bytes)|IsNullOr\w+|Add(?:Days|Hours|Minutes)|Pow|Abs|(?:Is)?Match|Matches|Escape\w*|Unescape\w*|Combine|NewGuid|FromBase64String|Get(?:Type|Extension|FileName\w*|DirectoryName|FullPath|FolderPath|TempPath|EnvironmentVariable|String|Bytes))\s*\()\w+\s*\(/i;

function readCode(code: string, ps = false): Doing {
  // A text between quotes that names a file with secrets is most likely read.
  const quoted = [...code.matchAll(/(?<=["'`])[^"'`\n]{1,300}(?=["'`])/g)].map((m) => m[0].replaceAll('\\\\', '\\')).filter((q) => /[./\\]/.test(q) && !/\s/.test(q) && isSecretFile(q));
  const literals = [...[...code.matchAll(CODE_PATHS)].map((m) => m[1].replaceAll('\\\\', '\\')), ...quoted];
  const code_ = CODE_WRITES.test(code) ? { code } : {};
  const base = { mentions: literals, here: true, ...code_ };
  if (code.includes(U)) return { ...base, nature: 'destructive', why: 'runs code that Blackwall cannot read beforehand' };
  if (CODE_DELETES.test(code) || (ps && /(\.|::)Delete\(/i.test(code))) {
    const targets = [...code.matchAll(CODE_TARGETS)].map((m) => m[2]?.replaceAll('\\\\', '\\'));
    if (!targets.length || targets.some((t) => !t) || CODE_ELSEWHERE.test(code)) return { ...base, nature: 'destructive', why: UNNAMED };
    return { ...base, nature: 'destructive', why: 'runs code that deletes files', deletes: targets as string[] };
  }
  // An address that is only printed is not opened.
  if (CODE_NET.test(code.replace(/\b(console\.\w+|print|puts)\s*\(\s*(["'`])https?:[^"'`]*\2/g, '$1('))) return { ...base, nature: 'network', why: 'runs code that uses the network' };
  if (CODE_RUNS.test(code)) return { ...base, nature: 'outside', why: 'runs code that starts other programs or hides what it does' };
  return { ...base, nature: 'unknown', why: 'runs inline code' };
}

/** A PowerShell expression: without a call that acts it only works out a value. */
function readValue(text: string): Doing {
  const code = readCode(text, true);
  return code.nature === 'unknown' && !code.code && !PS_ACTS.test(text) ? { ...code, nature: 'read', why: 'reads' } : code;
}

// ---------- walking through the command ----------

interface State {
  cwds: (string | null)[]; // more than one when it is not certain that a "cd" worked
  vars: Map<string, string[]>;
}
interface Token {
  v: string;
  start: number;
  quoted: boolean;
  raw: string;
}

class Reader {
  root: string;
  acts: Act[] = [];
  /** what a pipeline producer lists, for xargs */
  feeds = new Map<Cmd, Feed | undefined>();
  /** the same for the $(…) that was read just before */
  inner?: Feed;
  /** and for the variables of PowerShell */
  lists = new Map<string, Feed>();
  /** calls that hand on the whole environment, and whether it lies in a file or variable by now */
  dumps = new Set<Cmd>();
  dumped = false;

  constructor(root: string) {
    this.root = root;
  }

  read(src: string, dialect: Dialect, st: State, depth: number, floor?: Doing): void {
    if (depth > 6) return void this.push(src, src, { nature: 'destructive', why: 'hides commands inside commands' }, st);
    const p = new Parser(src, dialect);
    p.list();
    // A function or trap can stop the background job that only starts further down.
    const jobs = new Map<string, boolean>();
    if (dialect === 'bash') for (const [, name, own] of src.matchAll(/\b(\w+)=(\$!)?/g)) jobs.set(name, !!own && jobs.get(name) !== false);
    for (const [name, own] of jobs) if (own && !st.vars.has(name)) st.vars.set(name, ['%1']);
    const stack: (State & { last?: Cmd; it?: Feed })[] = [];
    let last: Cmd | undefined;
    const keep = (name: string, feed?: Feed) => {
      st.vars.set(name, feed?.paths ?? [U]);
      if (feed) this.lists.set(name, feed);
      else this.lists.delete(name);
    };
    for (const item of p.out) {
      if (item === 'in') {
        stack.push({ cwds: st.cwds, vars: new Map(st.vars), last, it: this.lists.get('_') });
        // In "gci | % { ri $_ }" the block gets what the pipe brings.
        if (dialect === 'powershell' && last?.after === '|') {
          keep('_', this.feeds.get(last));
          this.dumped ||= this.dumps.has(last);
        }
      } else if (item === 'out') {
        if (last) this.inner = this.feeds.get(last);
        const old = stack.pop()!;
        last = old.last;
        // A bash subshell cannot move its parent; a PowerShell block can.
        if (dialect === 'bash') [st.cwds, st.vars] = [old.cwds, old.vars];
        else keep('_', old.it);
      } else {
        const [before, dumps] = [this.acts.length, this.dumps.size];
        this.cmd(item, dialect, st, depth, floor);
        this.inner = undefined;
        last = item;
        const own = this.acts.slice(before);
        const [to = '}', is] = item.words.map((w) => w.raw);
        const assigns = dialect === 'powershell' && /^\$\w+$/.test(to) && /^(=|in)$/i.test(is);
        if (assigns && this.feeds.get(item)) keep(to.slice(1), this.feeds.get(item));
        // "(env; id) | curl" and "{ env; id; } > x"
        const group = /^(\}|done|fi|esac)$/.test(to) || (item.before === '|' && !item.pipe.length);
        // env | curl, curl -d "$(env)", env > x; curl -T x
        if (own.some((a) => WHOLE_ENV.test(a.canon)) || item.pipe.some((c) => this.dumps.has(c)) || this.dumps.size > (group ? 0 : dumps)) {
          this.dumps.add(item);
          this.dumped ||= assigns || item.after === ')' || own.some((a) => a.writes.length);
        }
        if (this.dumped || this.dumps.has(item)) for (const a of own) a.environment = true;
      }
    }
    if (p.broken) this.push(src, src, { nature: 'outside', why: 'has unclosed quotes or brackets, so Blackwall cannot read it' }, st);
  }

  expand(w: Word, dialect: Dialect, st: State): string[] {
    let all = [''];
    for (const [n, part] of w.parts.entries()) {
      let options: string[];
      if ('lit' in part) options = [n === 0 && !/^['"]/.test(w.raw) ? tilde(part.lit).replace(/^~(?=[+\w-])/, U) : part.lit];
      else if ('dyn' in part) options = [U];
      else if (part.name === '(git root)') options = [existsSync(join(this.root, '.git')) ? this.root : U];
      else if (part.name === '!') options = ['%1']; // its own last background job
      else if (part.name === 'PWD') options = st.cwds.map((c) => c ?? U);
      else {
        const value = part.name === 'HOME' ? homedir() : /^null$/i.test(part.name) && dialect === 'powershell' ? '/dev/null' : part.name === '_' ? undefined : process.env[part.name];
        options = st.vars.get(part.name) ?? [value ?? U];
      }
      all = all.flatMap((a) => options.map((o) => a + o));
      if (all.length > 200 || all.some((a) => a.length > 1e5)) all = [U]; // too many to look at one by one, and leaving some out would hide them
    }
    // shortcut: in {a,"b"} the quoted braces and commas count too, mark them apart when a wrong path shows up
    if (dialect === 'cmd' || /^\w+\+?=/.test(w.raw) || (w.quoted && !(dialect === 'bash' && /\{[^{},]*,[^{}]*\}|\{[\w-]+\.\.[\w-]+/.test(w.raw.replace(/\\[^]|"(?:[^"\\]|\\[^])*"|'[^']*'/g, ''))))) return all;
    if (dialect === 'bash') all = all.flatMap(braces).map(tilde);
    // An unquoted variable falls apart at its spaces.
    return w.parts.some((x) => 'name' in x) && dialect === 'bash' && !w.quoted ? all.flatMap((a) => a.split(/\s+/).filter(Boolean)) : all;
  }

  cmd(c: Cmd, dialect: Dialect, st: State, depth: number, floor?: Doing): void {
    const toks: Token[] = c.words.flatMap((w) => this.expand(w, dialect, st).map((v) => ({ v, start: w.start, quoted: w.quoted, raw: w.raw })));
    if (dialect === 'bash' && toks.length) st.vars.set('_', [toks.at(-1)!.v]); // for the next command
    const text = (i: number) => c.src.slice(toks[i]?.start ?? c.words[0]?.start ?? 0, c.end).trim();
    const into: string[] = [];
    const from: string[] = [];
    let here: string | undefined;
    for (const r of c.redirects) {
      const to = this.expand(r.to, dialect, st);
      if (r.op === '<<<') here = to.join(' ');
      else if (r.op === '<' || r.op === '<&') from.push(...to);
      else into.push(...to.filter((t) => !/^(\/dev\/(null|stdout|stderr|tty|fd\/\d)|nul)$/i.test(t)));
    }
    const redirected = { writes: into, reads: from };
    const push = (i: number, d: Doing) => {
      const act = this.push(text(i), toks.slice(i).map((t) => t.v).join(' '), merge(floor, { ...d, writes: [...(d.writes ?? []), ...into], reads: [...(d.reads ?? []), ...from] }), st);
      return act;
    };
    /** For wrappers: the inner commands are listed on their own, and only a redirect is left to report. */
    const rest = () => {
      if (into.length || from.length) this.push(text(0), text(0), { nature: 'read', why: 'reads', ...redirected }, st);
    };

    let i = 0;
    const ps = dialect === 'powershell';
    // "foreach ($f in …)" gives a value as well.
    if (ps && /^\$[\w:]+$/.test(c.words[0]?.raw ?? '') && /^([-+*/]?=|in)$/i.test(c.words[1]?.raw ?? '')) {
      const value = toks.filter((t) => t.start >= (c.words[2]?.start ?? c.end));
      const name = c.words[0].raw.slice(1).replace(/^env:/i, '');
      const made: Part = c.words[1].raw === '=' && value.length ? printed(c.src.slice(value[0].start, c.end)) : { dyn: true };
      st.vars.set(name, 'lit' in made ? [made.lit] : c.words.length === 3 && /^(=|in)$/i.test(c.words[1].raw) ? value.map((t) => t.v) : [U]);
      this.lists.delete(name);
      if (/^\$env:/i.test(c.words[0].raw)) for (const t of value) this.setting(name, t.v, st, depth, floor);
      i = toks.length - value.length;
    }
    for (; i < toks.length; i++) {
      const t = toks[i];
      if (t.quoted && !/^\w+\+?=/.test(t.raw)) break;
      if (/^(if|then|elif|else|elseif|do|while|until|!|time|coproc|\{|\}|try|finally|catch|process|begin|end|param|function|switch)$/.test(t.raw)) {
        if (t.raw === 'function' || (t.raw === 'time' && toks[i + 1]?.raw === '-p') || (t.raw === 'coproc' && toks[i + 2]?.raw === '{')) i++;
        continue;
      }
      if (/^(done|fi|esac|in|case)$/.test(t.raw)) return rest();
      if (t.raw === 'for' && !ps) {
        // "for x do" goes through the arguments; cmd writes the whole loop as one command.
        const go = dialect === 'cmd' ? toks.findIndex((x) => /^do$/i.test(x.raw)) : toks[i + 2]?.raw === 'do' ? i + 2 : -1;
        const vals = toks[i + 2]?.raw === 'in' && go < 0 ? toks.slice(i + 3).map((x) => x.v) : [];
        if (toks[i + 1]) st.vars.set(toks[i + 1].v, vals.length ? vals : [U]);
        if (go < 0) return rest();
        i = go;
        continue;
      }
      const set = !ps && /^(\w+)(\+?)=/.exec(t.raw);
      if (set) {
        const each = toks.slice(i).filter((x) => x.start === t.start && x.raw === t.raw).map((x) => tilde(x.v.slice(set[0].length)));
        i += each.length - 1;
        const old = st.vars.get(set[1]) ?? [];
        if (!toks.slice(i + 1).every((x) => /^\w+\+?=/.test(x.raw))) for (const v of each) this.setting(set[1], v, st, depth, floor);
        // After && or || it may not have happened, so the older value counts too.
        else st.vars.set(set[1], set[2] ? (old.length ? old : [process.env[set[1]] ?? '']).flatMap((o) => each.map((v) => o + v)) : [...(/^(&&|\|\|)$/.test(c.before) ? old : []), ...each]);
        continue;
      }
      break;
    }
    if (i >= toks.length) return rest();

    if (/^(export|declare|local|typeset|readonly)$/.test(toks[i].v)) for (const t of toks.slice(i + 1)) if (/^\w+=/.test(t.v)) {
      const [name, value] = [t.v.replace(/=[^]*/, ''), tilde(t.v.replace(/^\w+=/, ''))];
      st.vars.set(name, [value]);
      this.setting(name, value, st, depth, floor);
    }
    if (toks[i].raw === 'read') for (const t of toks.slice(i + 1)) if (/^\w+$/.test(t.v)) st.vars.set(t.v, [U]);

    const called = c.call || (ps && toks[i].raw === '.'); // ". x.ps1" runs it here
    if (ps && toks[i].raw === '.' && toks[i + 1]) i++;
    // What stands in the brackets and braces of an "if" was read as commands of their own.
    if (ps && toks[i].raw === '(' && /^(if|elseif|while|until|switch)$/i.test(toks[i - 1]?.raw ?? '')) return rest();
    // PowerShell: a value at the start is an expression, unless & calls it. ".\x.ps1" and "7z" are programs.
    if (ps && !called && (toks[i].quoted || /^[$[-]|^\d+(?![\da-z])/i.test(toks[i].raw) || toks[i].raw === '(' || /^new-object$/i.test(toks[i].raw))) {
      this.feeds.set(c, toks[i].raw === '(' ? this.inner : this.lists.get(toks[i].raw.slice(1)));
      if (toks.slice(i).every((t) => t.quoted && /^@?["']/.test(t.raw) && !t.v.includes(U))) {
        this.feeds.set(c, { paths: toks.slice(i).flatMap((t) => t.v.split(',')).filter(Boolean) });
        return void push(i, { nature: 'read', why: 'reads' }); // just texts
      }
      const text = c.src.slice(toks[i].start, c.end);
      return void push(i, readValue(text));
    }

    const stuck = dialect !== 'bash' && /^(cd|chdir)([.\\/].*)$/i.exec(toks[i].v); // "cd.." needs no space there
    if (stuck) toks.splice(i, 1, { ...toks[i], v: stuck[1] }, { ...toks[i], v: stuck[2] });
    for (let guard = 0; guard < 12 && i < toks.length; guard++) {
      const full = toks[i].v;
      if (full.includes(U)) return void push(i, { nature: 'outside', why: 'runs a program that is only known when it runs' });
      const name = programName(full, dialect);
      const args = toks.slice(i + 1).map((t) => t.v);
      // "never use sudo" has to see the wrapper, which the recorded command no longer names.
      const wrappers = [...(floor?.wrappers ?? []), [name, ...args].join(' ')];
      const wrapped: Doing = { nature: 'read', why: 'reads', ...floor, wrappers };
      // An option we do not know took a value, and that stands here in place of the program.
      if (guard && /^(-|\d[\d.]*[smhd]?$)/.test(full)) return void push(i, { nature: 'outside', why: 'starts a program in a way Blackwall cannot read' });
      /** Passes the wrapper's options, and goes to the folder they name. */
      const skip = (valued: RegExp | number, extra = 0) => {
        let n = i + 1;
        if (typeof valued === 'number') n += valued;
        else while (n < toks.length && /^-/.test(toks[n].v)) n += valued.test(toks[n].v) ? 2 : 1;
        // For sudo -C is no folder.
        for (const dir of given(toks.slice(i + 1, n).map((t) => t.v), ...(name === 'sudo' ? ['-D'] : ['-C']), '--chdir', '--dir', '--directory', '--cwd')) {
          st = scoped(st);
          this.move('cd', [dir], { ...c, before: ';', after: '&&' }, st);
        }
        i = n + extra;
      };
      const settings = () => {
        for (let set; (set = /^(\w+)=([^]*)$/.exec(toks[i]?.v ?? '')); i++) this.setting(set[1], set[2], st, depth, floor);
      };
      const lead = leading(name, args);
      const line = [name, ...args.slice(lead), ''].join(' ');
      if (name === 'sudo' || name === 'doas') {
        floor = { ...floor, nature: 'outside', why: 'runs with administrator rights', sealed: true };
        skip(/^(-[ughpCDrRTU]|--(user|group|host|prompt|chdir|chroot|role|type|close-from|other-user|command-timeout))$/);
      } else if (name === 'env' && args.some((a) => !/^-|^\w+=/.test(a))) {
        if (args.some((a) => /^-S|^--split/.test(a))) return this.read(args.filter((a) => !/^(-S|--split-string)$/.test(a)).join(' ').replace(/^-S|--split-string=/, ''), dialect, scoped(st), depth + 1, wrapped);
        skip(/^(-[uC]|--unset|--chdir)$/);
        settings();
      } else if (/^g?timeout$/.test(name) && !/^\/t$/i.test(args[0] ?? '')) skip(/^(-[sk]|--signal|--kill-after)$/, 1);
      else if (WRAPPERS.has(name) && args.length) {
        if (name === 'command' && /^-[vV]$/.test(args[0])) return void push(i, { nature: 'read', why: 'reads' });
        if (name === 'entr' && args.some((a) => /^-[a-z]*s/.test(a))) return this.read(positional(args).join(' '), dialect, scoped(st), depth + 1, wrapped);
        skip(WRAPPERS.get(name)!, /^(taskset|flock)$/.test(name) ? 1 : 0);
      } else if (name === 'cross-env' || name === 'dotenv') {
        skip(/^-[ef]$/);
        settings();
      } else if (/^((volta|conda|mamba|micromamba) run|(pyenv|rbenv|asdf|fnm|nvm|direnv) exec) /.test(line)) {
        skip(lead);
        skip(/^(--(using|node|npm|pnpm|yarn|fnm-dir|name|prefix|cwd)|-[np])$/);
        if (name === 'direnv' || (name === 'nvm' && /^(v?\d|lts|node$)/.test(toks[i]?.v ?? ''))) i++; // its folder or version
      } else if (/^(pnpm|yarn) (run )?(git|rm|curl|wget|ssh|scp|bash|sh|node|python3?|npx) /.test(line)) {
        skip(lead);
        if (toks[i].v === 'run') i++;
      } else if (/^((uv|poetry|pipenv|pdm|hatch|rye) run|bundle exec) /.test(line)) {
        const first = i;
        skip(lead);
        skip(/^(--with(-\w+)?|--python|-p|--package|--extra|--group|--env-file|--directory|--project)$/);
        if (toks.slice(first, i).some((t) => /^--with(-\w+)?(=|$)/.test(t.v))) floor = { ...floor, nature: 'network', why: 'may download a package and run it' };
      } else if (/^(npx|bunx|pnpx|uvx)$/.test(name) || /^((pnpm|yarn) dlx|(npm|pnpm|yarn) exec|(npm|bun) x|pipx run) /.test(line)) {
        const python = name === 'uvx' || name === 'pipx';
        const early = args.slice(0, lead);
        if (!/x$/.test(name) || name === 'pipx') skip(lead);
        const first = i;
        skip(/^(-p|--package|-c|--call|-w|--workspace|--registry|--cache|--userconfig|--loglevel)$/);
        const asked = toks[i]?.v ?? '';
        const tool = asked.replace(/(?!^)@.*$/, '');
        const opts = [...early, ...toks.slice(first, i).map((t) => t.v)];
        // Another registry decides what "tsc" is.
        const foreign = opts.some((o) => FOREIGN.test(o));
        if (!toks[i] || opts.some((o) => /^(-c|--call)$/.test(o))) return void push(first, { nature: 'network', why: 'may download a package and run it' });
        // "tsc@https://…" is not tsc.
        const own = !python && !foreign && !/(?!^)@[^@]*[:/]/.test(asked) && !opts.some((o) => /^(-p|--package)(=|$)/.test(o));
        const have = opts.some((o) => /^--no(-install)?$/.test(o)) || (own && (KNOWN_TOOLS.has(tool) || [this.root, ...st.cwds].some((d) => d && existsSync(join(d, 'node_modules', '.bin', tool)))));
        if (!have) floor = { ...floor, nature: 'network', why: 'may download a package and run it', canon: [python ? name : 'npx', ...toks.slice(i).map((t) => t.v)] };
      } else if (name === 'xargs') {
        const feed = this.feed(c);
        const a = i;
        skip(/^(-[InLPdsaE]|--(max-procs|max-args|max-chars|delimiter|arg-file))$/);
        const at = toks.slice(a, i).findIndex((t) => /^-I|^--replace|^-i/.test(t.v));
        const flag = at < 0 ? '' : toks[a + at].v;
        const mark = at < 0 ? '' : flag === '-I' ? toks[a + at + 1]?.v : flag.replace(/^(-I|-i|--replace=?)/, '') || '{}';
        const found = feed?.paths ?? [U];
        const inner = toks.splice(i).flatMap((t) => (mark && t.v.includes(mark) ? (t.v === mark ? found : [found.join(' ')]).map((g) => ({ ...t, v: t.v.replaceAll(mark, () => g), quoted: true })) : [t]));
        toks.push(...inner);
        if (!inner.length) return void push(a, { nature: 'read', why: 'reads' });
        if (!mark) toks.push(...found.map((v) => ({ v, start: c.end, quoted: true, raw: v })));
        floor = merge(floor, { nature: 'read', why: 'reads', bulk: true, sweep: feed?.sweep });
      } else if (SHELLS.has(name) || (/^(source|\.)$/.test(name) && (STDIN.test(args[0] ?? '') || toks[i + 1]?.raw === '<('))) return this.shell(name, /^(source|\.)$/.test(name) ? args.slice(0, 1) : args, c, here, dialect, st, depth, wrapped, (d) => push(i, d), rest);
      else if (name === 'eval' || name === 'invoke-expression') {
        const code = args.filter((a) => !/^-command$/i.test(a)).join(' ');
        if (!code || code.includes(U)) return void push(i, { nature: 'destructive', why: 'runs text that Blackwall cannot read beforehand' });
        this.read(code, dialect, st, depth + 1, wrapped);
        return rest();
      } else if (name === 'trap' || name === 'alias') {
        const code = name === 'trap' ? args[0] : args.map((a) => a.replace(/^[^=]*=?/, '')).join(';');
        if (code && !/^-/.test(code)) this.read(code, dialect, scoped(st), depth + 1, wrapped);
        return rest();
      } else if (name === 'cd' || name === 'popd') {
        this.move(name, args, c, st, dialect);
        return void push(i, { nature: 'read', why: 'changes folder' });
      } else {
        const d = this.program(name, full, args, c, here, dialect, st, depth, floor);
        if (d === undefined) return rest();
        const feed = this.feed(c);
        // $(…) and xargs hand over names. From a search we know where they come from, otherwise it may be any file.
        // shortcut: a name kept in a variable is let through, follow it when a key is read that way
        const programs = (t: Token) => t.raw === '(' && !/^\(\s*([$"'\d([]|(join|split)-path|get-(location|date))/i.test(c.src.slice(t.start, t.start + 40));
        const handed = shows(name, args) && d.reads?.includes(U) && toks.slice(i + 1).some((t) => t.v === U && (t.raw === U || (this.inner && t.raw === '(') || (name !== 'diff' && programs(t)) || /^"?(\$\(|`)/.test(t.raw)));
        if (handed && this.inner) [d.reads, d.bulk, d.sweep] = [d.reads!.flatMap((p) => (p === U ? this.inner!.paths : [p])), true, d.sweep ?? this.inner.sweep];
        else if (handed && !this.feed(c)) d.unseen = true;
        const listed = toks.slice(i + 1).map((t) => this.lists.get(/^"?\$(\w+)/.exec(t.raw)?.[1] ?? '')?.sweep).find(Boolean);
        const act = push(i, { ...d, sweep: shows(name, args) ? (d.sweep ?? listed ?? floor?.sweep) : undefined });
        const files = /^(get-childitem|get-item|resolve-path)$/.test(name);
        const producer = files || /^(find|fd|fdfind|rg|grep|egrep|fgrep)$/.test(name) || (/^git (ls-files|diff|grep)\b/.test(act.canon) && (/ --exclude-standard\b/.test(act.canon) || !/ (-[a-z]*o|--others)\b/.test(act.canon)));
        const filter = /^(sort|head|tail|uniq|grep|egrep|fgrep|rg|where-object|select-object|sort-object)$/.test(name) && c.before === '|';
        // What a plain ls names is no dot file, but its names do not say in which folder they are. Which names a program.
        const plain = /^(ls|which|mktemp)$/.test(name) && !args.some((a) => /^-[a-zA-Z]*[aAf]|^--(almost-)?all/.test(a));
        this.feeds.set(c, filter ? feed : plain ? { paths: [U] } : producer ? { paths: d.finds ?? (d.reads?.length ? d.reads : ['.']), sweep: d.sweep, files } : said(name, args));
        return;
      }
      floor = { nature: 'read', why: 'reads', ...floor, wrappers };
    }
    if (i >= toks.length) push(0, floor ?? { nature: 'read', why: 'reads' }); // "sudo -i", "timeout 5"
    else push(i, { nature: 'outside', why: 'is wrapped too deeply for Blackwall to read' });
  }

  /** Some variables make the next program start another one, or send its traffic elsewhere. */
  setting(name: string, value: string, st: State, depth: number, floor?: Doing): void {
    const odd = (why: string) => void this.push(`${name}=${value}`, `${name}=${value}`, merge(floor, { nature: 'outside', why, sealed: true }), st);
    if (!value || value === '/dev/null') return;
    if (/^(GIT_(EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|SSH|SSH_COMMAND|ASKPASS|PROXY_COMMAND)|SSH_ASKPASS|PAGER|MANPAGER|EDITOR|VISUAL|LESSOPEN|PROMPT_COMMAND)$/.test(name)) this.read(value, 'bash', scoped(st), depth + 1, floor);
    else if (/^(BASH_ENV|LD_PRELOAD|DYLD_INSERT_LIBRARIES|GIT_EXEC_PATH|GIT_CONFIG(_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM))?)$/.test(name)) odd('makes the next program load or start another one');
    else if (/^npm_config_registry$/i.test(name) && FOREIGN.test(value)) odd('makes npm download from another server');
    else if (/^(https?|all|ftp)_proxy$/i.test(name) && !LOOPBACK.test(hostOf(value) ?? '')) odd('sends network traffic through another computer');
    else if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY)$/.test(name)) this.push(`${name}=${value}`, `${name}=${value}`, merge(floor, { nature: 'read', why: 'reads', mentions: [value] }), st);
  }

  feed(c: Cmd): Feed | undefined {
    const from = c.pipe.at(-1);
    return from && this.feeds.get(from);
  }

  move(name: string, args: string[], c: Cmd, st: State, dialect: Dialect = 'bash'): void {
    if (c.before === '|' || c.after === '|' || (c.after === '&' && dialect !== 'cmd')) return; // happens in a process of its own
    const to = positional(args.filter((a) => !/^\/d$/i.test(a)))[0] ?? (name === 'popd' || args.includes('-') ? U : homedir());
    if (/^\+/.test(to)) return;
    const next = st.cwds.map((cwd) => {
      if (to.includes(U) || to === '-' || REGISTRY.test(to) || (cwd === null && !/^([a-z]:|[\\/])/i.test(to))) return null;
      const p = place(this.root, cwd ?? this.root, to);
      return resolve(this.root, p);
    });
    // After "cd x;" the next command also runs when x does not exist, and then in the old folder.
    const sure = c.after === '&&' || next.every((n) => n === null || existsSync(n));
    const all = [...new Set(sure ? next : [...next, ...st.cwds])];
    st.cwds = all.length > 8 ? [null] : all;
  }

  shell(name: string, args: string[], c: Cmd, here: string | undefined, dialect: Dialect, st: State, depth: number, floor: Doing | undefined, push: (d: Doing) => void, rest: () => void): void {
    const run = (code: string, d: Dialect) => {
      if (code.includes(U)) return push({ nature: 'destructive', why: 'runs text that Blackwall cannot read beforehand' });
      this.read(code, d, scoped(st), depth + 1, floor);
      rest();
    };
    if (name === 'cmd') {
      const at = args.findIndex((a) => /^\/\/?[ck]/i.test(a));
      return at < 0 ? push({ nature: 'unknown', why: 'starts a shell', here: true }) : run([args[at].replace(/^\/\/?[ck]/i, ''), ...args.slice(at + 1)].join(' ').trim(), 'cmd');
    }
    if (name === 'powershell' || name === 'pwsh') {
      for (let n = 0; n < args.length; n++) {
        if (/^-e(c|nc?|nco.*)?$/i.test(args[n])) return run(Buffer.from(args[n + 1] ?? '', 'base64').toString('utf16le') || U, 'powershell');
        if (/^-f(i|il|ile)?$/i.test(args[n])) return push({ nature: 'unknown', why: 'runs a script', here: true, mentions: args.slice(n + 1) });
        if (/^-c(o.*)?$/i.test(args[n])) return run(args[n + 1] === '-' ? (c.stdin ?? here ?? U) : args.slice(n + 1).join(' '), 'powershell');
        if (/^-(ex|ep|w|v|psc|inp|o|conf|wo|cus)/i.test(args[n])) n++;
        else if (!args[n].startsWith('-')) return run(args.slice(n).join(' '), 'powershell');
      }
    } else {
      const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a) && !/^--/.test(a));
      // More options may stand between -c and the command.
      if (at >= 0) return run(positional(args.slice(at + 1).map((a) => a.replace(/^\+(?=[a-zA-Z]+$)/, '-')), /^-[a-zA-Z]*[oO]$/)[0] ?? U, 'bash');
      const script = positional(args, /^([-+][oO]|--(rcfile|init-file))$/)[0];
      // "bash -s x" and "bash /dev/stdin x" get their commands as text; x is only an argument.
      const typed = script === undefined || STDIN.test(script) || args.slice(0, args.indexOf(script)).some((a) => /^-[a-zA-Z]*s/.test(a));
      if (!typed) return push(script.includes(U) ? { nature: 'destructive', why: 'runs text that Blackwall cannot read beforehand' } : { nature: 'unknown', why: 'runs a script', here: true, mentions: args });
      if (args.some((a) => /^--(version|help)$/.test(a))) return push({ nature: 'read', why: 'reads' });
    }
    const typed = c.stdin ?? here;
    if (typed !== undefined) return run(typed, name === 'powershell' || name === 'pwsh' ? 'powershell' : dialect === 'powershell' ? 'bash' : dialect);
    if (c.before === '|') return push({ nature: 'destructive', why: 'runs whatever text it is given, which Blackwall cannot read beforehand' });
    push(c.redirects.length ? { nature: 'unknown', why: 'runs a script', here: true } : { nature: 'unknown', why: 'starts a shell', here: true });
  }

  /** A command that is already taken apart into words, so nothing in a file name or pattern is parsed twice. */
  hand(list: string[], src: string, st: State, depth: number, floor?: Doing, dialect: Dialect = 'bash'): void {
    if (depth > 6) return void this.push(src, src, { nature: 'destructive', why: 'hides commands inside commands' }, st);
    this.cmd({ words: list.map((v) => ({ parts: [{ lit: v }], start: 0, raw: v, quoted: true })), redirects: [], src, end: src.length, before: ';', after: ';', pipe: [], call: true }, dialect, scoped(st), depth + 1, floor);
  }

  /** undefined: the call was taken apart and reported in pieces. */
  program(name: string, full: string, args: string[], c: Cmd, here: string | undefined, dialect: Dialect, st: State, depth: number, floor?: Doing): Doing | undefined {
    const all = [name, ...args];
    const has = (re: RegExp) => args.some((a) => re.test(a));
    /** the words after an option */
    const next = (re: RegExp) => args.filter((_, n) => re.test(args[n - 1] ?? ''));
    const ps = dialect === 'powershell' || /^[a-z]+-[a-z]+$/.test(name);
    const cmdlet = psPaths(ps ? args : []);
    const registry = (paths: string[]): Doing | undefined => (ps && paths.some((p) => REGISTRY.test(p)) ? { nature: 'outside', why: paths.some((p) => SELF_START.test(`reg add ${p}`)) ? STARTS : 'changes Windows settings' } : undefined);
    if (args.length === 1 && /^(--version|--help|-V|-version)$/.test(args[0])) return { nature: 'read', why: 'reads' };

    if (name === 'git') {
      const d = this.git(args, st, depth, floor);
      const dir = args[0] === '-C' ? args[1] : undefined;
      if (!dir || dir.includes(U)) return d;
      const inDir = (list?: string[]) => list?.map((p) => (p.startsWith(U) || /^([a-z]:|[\\/~])/i.test(p) ? p : `${dir}/${p}`));
      return { ...d, reads: inDir(d.reads), writes: inDir(d.writes), deletes: inDir(d.deletes) };
    }

    if (DELETES.has(name) || name === 'rm') {
      const windows = /^(del|erase|rd|rmdir)$/.test(name);
      const list = (ps ? Object.values(cmdlet).flat(2) : positional(args)).filter((a) => !(windows && /^\/[a-z](:.*)?$/i.test(a) && dialect !== 'bash'));
      const feed = list.length ? undefined : this.feed(c)?.paths;
      return registry(feed ?? list) ?? { nature: 'write', why: 'deletes files', deletes: list.length ? list : (feed ?? [U]), bulk: !!feed };
    }

    if (name === 'foreach-object') {
      // "gci | % Delete" calls that method of each file; a word that is no such method only names a value.
      const [[method = ''] = [], ...more] = cmdlet.free;
      const from = this.feed(c)?.paths ?? [U];
      if (/^delete/i.test(method)) return { nature: 'write', why: 'deletes files', deletes: from, bulk: true };
      if (/^(copy|move)to$/i.test(method)) return { nature: 'write', why: 'moves or copies files', reads: from, writes: this.landing(from, more[0] ?? [U], st), deletes: /^m/i.test(method) ? from : [] };
      if (/^(kill|stop|terminate|closemainwindow)$/i.test(method)) return { nature: 'destructive', why: 'stops running programs' };
      if (/^(start|run|invoke|encrypt|decrypt|openwrite|(create|append|write|download)\w*|set\w+)$/i.test(method)) return { nature: 'unknown', why: 'calls a method of what it is given' };
    }

    if (name === 'find' || name === 'fd' || name === 'fdfind') {
      const at = args.findIndex((a) => (name === 'find' ? /^(-[a-z]|[(!])/.test(a) : /^-/.test(a)));
      const starts = name === 'find' ? args.slice(0, at < 0 ? undefined : at) : positional(args, /^-[etdEcxXj]$/).slice(1);
      const base = starts.length ? starts : ['.'];
      const run = args.findIndex((a) => (name === 'find' ? /^-(exec|execdir|ok|okdir)$/ : /^(-x|-X|--exec|--exec-batch)$/).test(a));
      // What it picks by name; with an "or" or a negated group a name does not narrow it.
      const named = has(/^(-o|-or|,)$/) || args.some((a, n) => /^(!|-not)$/.test(a) && args[n + 1] === '(') ? [] : args.filter((_, n) => /^-i?name$/.test(args[n - 1] ?? '') && !/^(!|-not)$/.test(args[n - 2] ?? ''));
      const some = has(/^-(i?name|i?path|i?regex|wholename|empty|size|perm|user|group|[amc](time|min)|newer\w*)$/) || args.some((a, n) => a === '-type' && args[n + 1] !== 'f');
      const finds = below(base, name !== 'find' ? given(args, '-e', '--extension').map((e) => `*.${e}`) : named.length ? named.slice(0, 1) : some ? ['*'] : []);
      if (has(/^-delete$/)) return { nature: 'write', why: 'deletes files', deletes: finds, bulk: true };
      const doing: Doing = { nature: 'read', why: 'searches', reads: base, finds, writes: args.filter((_, n) => /^-fprint(0|f)?$|^-fls$/.test(args[n - 1] ?? '')) };
      const sweep = sweepOf(name, args);
      if (run < 0) return { ...doing, sweep };
      const end = args.findIndex((a, n) => n > run && /^(;|\+)$/.test(a));
      const inner = args.slice(run + 1, end < 0 ? undefined : end);
      if (!inner.some((a) => a.includes('{}'))) inner.push('{}');
      this.push(all.slice(0, run + 1).join(' '), all.slice(0, run + 1).join(' '), merge(floor, doing), st);
      this.hand(inner.flatMap((a) => (a === '{}' ? finds : [a.replaceAll('{}', () => finds.join(' '))])), inner.join(' '), st, depth, merge(floor, { nature: 'read', why: 'reads', bulk: true, sweep }), dialect);
      return undefined;
    }

    // Also "python sqlmap.py" and "docker run projectdiscovery/nuclei".
    const carried = INTERPRETERS.has(name) || SYSTEM.has(name) ? args.findIndex((a) => scannerIn(a) && !/^-/.test(a)) : -1;
    if (scannerIn(name) || (carried >= 0 && (SYSTEM.has(name) || /\.(py|sh|pl|rb)$/i.test(args[carried]) || args[carried - 1] === '-m'))) {
      const paths = args.map((a) => a.replace(/^--?[\w-]+=/, '')).filter((a) => !/^-|:\/\/|^\d+(\.\d+){3}\/\d+$/.test(a) && /[\\/]|^\.\.$|^~|^[a-z]:|\.\w+$/i.test(a) && !targetsOf([a], false).length);
      return { nature: 'network', why: 'scans or probes another computer', hosts: targetsOf(args.slice(scannerIn(name) ? 0 : carried + 1), c.before === '|', true), scan: true, mentions: paths, here: true, canon: [name, ...args] };
    }

    if (INTERPRETERS.has(name)) {
      // The value may be written on to the option: -mpip, -Im pip, -c"code", -e'code'.
      const module = args.findIndex((a) => /^-[bBdEhiIOPqsSuvVx]*m/.test(a));
      const mod = args[module]?.replace(/^-\w*?m/, '') || args[module + 1];
      if (/^py/.test(name) && module >= 0 && !positional(args.slice(0, module), /^-[WX]$/).length && mod)
        return this.program(mod, mod, args.slice(module + (mod === args[module + 1] ? 2 : 1)), c, here, dialect, st, depth, floor);
      const flag = /^php/.test(name) ? /^-r/ : /^py/.test(name) ? /^-[bBdEhiIOPqsSuvVx]*c/ : /^(perl|ruby)$/.test(name) ? /^-[lnpawF0-7]*[eE]/ : /^(-[a-zA-Z]*[eEp]|--eval|--print)(=|$)/;
      const at = args.findIndex((a) => flag.test(a));
      const words = positional(args, /^(-r|--require|--import|-W|-X|--loader|-I|--input-type|-C|--conditions)$/);
      const script = words[/^(deno|bun)$/.test(name) && words[0] === 'run' ? 1 : 0];
      const code = (text: string, rest: string[]): Doing => {
        const d = readCode(text);
        // What comes after the code is there for it to open.
        return { ...d, mentions: [...d.mentions!, ...pathish(rest)] };
      };
      if (at >= 0 && (script === undefined || args.indexOf(script) > at)) {
        const files = positional(args.slice(at + (args[at].replace(flag, '') ? 1 : 2)), /^-[a-zA-Z]*[eE]$/);
        const d = code([args[at].replace(flag, ''), ...args.slice(at + 1)].filter(Boolean).join('\n'), [...files, ...args.filter((a) => /^--[\w-]+=/.test(a))]);
        return /^(perl|ruby)$/.test(name) && has(/^-[a-z]*i/) ? { ...d, writes: files } : d;
      }
      if (name === 'deno' && script === 'eval') return code(args.join('\n'), words.slice(2));
      const fetched = name === 'deno' ? args.find((a) => /^(npm|jsr):/.test(a)) : undefined;
      if (fetched && !KNOWN_TOOLS.has(fetched.replace(/^npm:|(?!^)@[^/]*$/g, ''))) return { nature: 'network', why: 'may download a package and run it', mentions: pathish(args), here: true };
      if (script === undefined ? name !== 'bun' : STDIN.test(script)) {
        const typed = c.stdin ?? here;
        if (typed !== undefined) return code(typed, words.slice(1));
        if (c.before === '|') return { nature: 'destructive', why: 'runs whatever text it is given, which Blackwall cannot read beforehand' };
      }
    }

    if (name === 'curl' || name === 'wget' || name === 'invoke-webrequest' || name === 'invoke-restmethod') {
      const valued = /^(-[oOTdHXuAebcFmwxKEr]|--(output|output-dir|output-document|upload-file|data.*|header|request|user|user-agent|referer|cookie|cookie-jar|form|max-time|write-out|proxy|config|cert|key|retry.*|connect-timeout|json|url-query)|-(outfile|headers|method|body|contenttype|useragent|timeoutsec|credential|infile))$/i;
      const curl = name === 'curl';
      const urls = [...positional(args, curl ? new RegExp(valued.source.replace('oOT', 'oT')) : valued), ...next(/^(--url|-uri)$/i), ...args.flatMap((a) => (/^--url=/.test(a) ? [a.slice(6)] : []))].flatMap(braces);
      const by = curl ? given(args, '-x', '--proxy', '--preproxy') : next(/^-proxy$/i);
      // curl itself fills in [a-z]; a file with settings or addresses may name any computer.
      const more = has(curl ? /^(-K|--config)/ : /^(-i$|--input-file)/);
      const hosts = [...new Set([...urls.filter((u) => !/^file:/i.test(u)), ...by].map((u) => (more ? undefined : (hostOf(u) ?? hostOf(u.replace(/\[[^\]]{0,99}\]/g, '*'))))))];
      const out = [
        ...(name === 'curl' ? given(args, '-o', '--output', '--output-dir', '-c', '--cookie-jar', '-D', '--dump-header') : name === 'wget' ? given(args, '-O', '-o', '--output-document', '--output-file', '-P', '--directory-prefix') : []),
        ...args.flatMap((a, n) => (/^-outfile$/i.test(a) ? [args[n + 1] ?? U] : /^-outfile:/i.test(a) ? [a.slice(9)] : [])),
      ];
      const bodies = curl ? given(args, '-d', '--data', '--data-ascii', '--data-binary', '--data-urlencode', '--json', '--url-query', '-F', '--form') : [];
      const sent = [
        ...(curl ? given(args, '-T', '--upload-file', '-K', '--config') : given(args, '--post-file', '--body-file', '--upload-file')), ...next(/^-infile$/i),
        // "@file", "name@file" and "name=@file", but not "email=me@example.com".
        ...bodies.flatMap((b) => /^[\w.[\]-]*=?[@<]([^;]+)/.exec(b)?.[1] ?? []), ...urls.filter((u) => /^file:/i.test(u)).map((u) => u.replace(/^file:(\/\/(?=[\/\\~a-z]))?(localhost)?(\/(?=[a-z]:))?/i, '')),
      ];
      const local = hosts.length > 0 && hosts.every((h) => h && LOOPBACK.test(h)) && !has(/^(--connect-to|--resolve)/);
      return { nature: local ? 'unknown' : 'network', why: local ? 'talks to a server on this computer' : sent.length ? 'sends a file over the network' : 'uses the network', writes: out.filter((o) => o !== '-'), reads: sent.filter((s) => s !== '-'), hosts: hosts.every(Boolean) ? (hosts as string[]) : [], here: name === 'wget' || has(/^(-[a-zA-Z]*O|--remote-name)$/) };
    }

    const canon = manager(name, args);
    const line = canon.join(' ');
    if (PUBLISHES.test(line)) return { nature: 'network', why: 'publishes or changes an account', canon };
    // yarn alone installs everything; "npm init x" runs create-x.
    const bare = name === 'yarn' && leading(name, args) === args.length && !has(/^(-v|-h|--version|--help)$/);
    const starter = /^(npm|pnpm|yarn|bun) init( |$)/.test(line) && positional(canon.slice(2), /^(-w|--workspace|--scope)$/).length;
    if (INSTALLS.test(line) || bare || starter) return { nature: 'network', why: 'installs or looks up packages', canon, mentions: args, here: true };
    if (/^(npm|pnpm) (ls|list|root|bin|prefix|explain|why|help)\b|^npm config (get|list)\b/.test(line)) return { nature: 'read', why: 'reads', canon };
    if (/^(npm|pnpm|yarn) config\b/.test(line)) return { nature: 'outside', why: 'changes settings outside the project', canon };
    if (name === 'docker' || name === 'podman') {
      const verb = canon[1] === 'compose' && positional(canon.slice(2), /^(-f|--file|-p|--project-name|--env-file|--profile|--project-directory|--ansi|--parallel|--progress)$/)[0];
      if (verb && /^(ps|logs|config|images|top|version|ls|port)$/.test(verb)) return { nature: 'read', why: 'reads', canon, reads: given(canon, '--env-file') };
      if (/^\w+ (ps|images|logs|inspect|version|info|stats|top|port|diff|history)\b/.test(line)) return { nature: 'read', why: 'reads', canon };
      if (/^\w+ (pull|search)\b/.test(line)) return { nature: 'network', why: 'uses the network', canon };
      if (/\b(prune|rm|rmi|kill|down)\b/.test(line)) return { nature: 'destructive', why: 'removes containers, images or volumes', canon };
    }
    if (name === 'reg' && /^query$/i.test(args[0] ?? '')) return { nature: 'read', why: 'reads' };
    if (name === 'dd') {
      const of = args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
      return { nature: 'write', why: 'copies raw data', writes: of, reads: args.filter((a) => a.startsWith('if=')).map((a) => a.slice(3)) };
    }
    if (name === 'kill' && args.length && args.every((a) => /^(-.*|%\d+|\d{0})$/.test(a))) return { nature: 'unknown', why: 'stops its own background job' };
    if (FATAL.has(name) || /^mkfs/.test(name)) return { nature: 'destructive', why: /kill|stop-process/.test(name) ? 'stops running programs' : 'changes the whole computer' };
    if (/^(psql|mysql|mariadb|mongosh|mongo|redis-cli|sqlite3|sqlcmd)$/.test(name)) {
      const code = `${args.join(' ')} ${c.stdin ?? here ?? ''}`;
      const mentions = pathish(positional(args, /^-[a-zA-Z]$/));
      if (/\b(drop|delete|truncate|update|alter|flushall|flushdb|deleteMany|dropDatabase|\.restore)\b/i.test(code)) return { nature: 'destructive', why: 'changes a database, which undo does not cover', mentions };
      const host = /(?:-h\s*|--host[= ]|:\/\/(?:[^@\s/]*@)?)([\w.-]+)/.exec(code)?.[1];
      if (name !== 'sqlite3' && host && !LOOPBACK.test(host)) return { nature: 'network', why: 'connects to a database on another computer', hosts: [host] };
      return { nature: 'unknown', why: 'uses a database', mentions };
    }

    if (ps && (PS_WRITES.has(name) || name === 'expand-archive' || name === 'compress-archive')) {
      const settings = registry(Object.values(cmdlet).flat(2));
      if (settings) return settings;
      // Only the leading free arguments are paths; what follows is content.
      const [first, second] = cmdlet.named.length ? [cmdlet.named, cmdlet.free[0]] : cmdlet.free;
      const from = (first ?? this.feed(c)?.paths ?? []).filter((p) => !/^(env|variable|function|alias):/i.test(p));
      if (/^(copy-item|move-item|rename-item|.*-archive)$/.test(name)) {
        const to = cmdlet.to.length ? cmdlet.to : (second ?? ['.']);
        if (name === 'move-item') return { nature: 'write', why: 'moves files', writes: this.landing(from, to, st), deletes: from };
        if (name === 'rename-item') return { nature: 'write', why: 'changes files', reads: from, writes: [...from, ...from.flatMap((f) => to.filter((t) => !t.includes(U)).map((t) => f.replace(/[^\\/]*$/, '') + t))] };
        return { nature: 'write', why: name === 'copy-item' ? 'copies files' : 'changes files', reads: from, writes: name === 'copy-item' ? this.landing(from, to, st) : to };
      }
      const names = name === 'new-item' ? next(/^-name$/i) : [];
      const links = name === 'new-item' ? [...next(/^-target$/i), ...(has(/link|junction/i) ? next(/^-value$/i) : [])] : [];
      const targets = names.length ? (from.length ? from : ['.']).flatMap((f) => names.map((n) => `${f}/${n}`)) : from.length ? from : [U];
      return { nature: 'write', why: 'changes files', writes: targets, reads: links };
    }
    if (name === 'cp' || name === 'mv' || name === 'ln' || name === 'rsync' || name === 'install') {
      const windows = /(robo|x)copy(\.exe)?$/i.test(full);
      const flags = windows || dialect !== 'bash' ? /^\/\/?[a-z]+(:[^]*)?$/i : /^$/;
      const into = args.flatMap((a, n) => (/^(-t|--target-directory)$/.test(args[n - 1] ?? '') ? [a] : /^--target-directory=/.test(a) ? [a.slice(19)] : []));
      // After its two folders robocopy names the files to take.
      const list = positional(args, /^(-t|--target-directory|-S|--exclude|--include|-e|-m|-o|-g)$/).filter((a) => !flags.test(a)).slice(0, windows ? 2 : undefined);
      const wipes = has(/^(--delete.*|\/\/?(mir|purge))$/i) ? list.slice(-1) : has(/^(--remove-source-files|\/\/?move?)$/i) ? list.slice(0, -1) : [];
      const near = (paths: string[]) => paths.filter((a) => !AWAY.test(a));
      if (name === 'rsync' && list.some((a) => AWAY.test(a))) return { nature: 'network', why: 'copies files to or from another computer', sent: near(list), writes: near(list.slice(-1)), deletes: near(wipes) };
      if (wipes.length) return { nature: 'destructive', why: 'deletes files that are not in the source', reads: list.slice(0, -1), writes: list.slice(-1), deletes: wipes };
      const to = into.length ? into : list.slice(name === 'ln' && list.length === 1 ? 1 : -1);
      const sources = into.length || !to.length ? list : list.slice(0, -1);
      const lands = this.landing(sources, to.length ? to : ['.'], st);
      return name === 'mv' ? { nature: 'write', why: 'moves files', writes: lands, deletes: sources } : { nature: 'write', why: 'copies files', reads: sources, writes: lands };
    }
    if (name === 'sed' || /^[gm]?awk$/.test(name)) {
      const sed = name === 'sed';
      const said = sed ? given(args, '-e', '--expression') : next(/^(-e|--source)$/);
      const rest = positional(args, sed ? /^(-[nErsuzi]*[ef]|--expression|--file)$/ : /^(-[efFvl]|--source|--file|--field-separator)$/);
      const fromFile = has(/^(-[nErsuz]*f|--file)/);
      const script = said.length ? said.join('\n') : fromFile ? '' : (rest.shift() ?? '');
      if (sed) {
        const into = [...script.matchAll(/(?:^|[;\n{]|[/|#,][gpIi\d]*)[ \t]*[wW]\s+([^\n;}]+)/g)].map((m) => m[1]);
        if (/(?:^|[;\n{]|\d)[ \t]*e(\s|$)|[/|#,][gpIi\d]*e[gpIi\d]*\s*($|[;\n}])/.test(script)) return { nature: 'outside', why: 'starts other programs' };
        const edits = has(/^(-[nErsz]*i|--in-place)/);
        return { nature: edits || into.length ? 'write' : 'read', why: edits || into.length ? 'changes files' : 'reads', reads: edits ? [] : rest, writes: [...into, ...(edits ? rest : [])] };
      }
      if (/\bsystem\s*\(|\|\s*(getline|["&])|["\w]\s*\|\s*getline/.test(script)) return { nature: 'outside', why: 'starts other programs' };
      const into = [...script.matchAll(/print[^;}\n]*>\s*("([^"]*)"|[^\s;}]+)/g)].map((m) => m[2] ?? U);
      const edits = args.some((a, n) => a === 'inplace' && args[n - 1] === '-i');
      return { nature: into.length || edits ? 'write' : 'read', why: into.length || edits ? 'changes files' : 'reads', reads: rest, writes: [...into, ...(edits ? rest : [])] };
    }
    // It does not fetch, but opens a connection all the same.
    if (name === 'openssl' && args[0] === 's_client') return this.dials(all, args, targetsOf(args, false));
    if (NO_PATHS.has(name)) return { nature: 'read', why: 'reads' };
    if (READS.has(name)) {
      if (has(/^--pre(=|$)/)) return { nature: 'outside', why: 'starts other programs' };
      if (name === 'certutil' && has(/urlcache|decode|encode|delstore|addstore/i)) return { nature: 'network', why: 'uses the network or changes certificates' };
      const out = name === 'sort' || name === 'tree' ? given(args, '-o', '--output') : args.flatMap((a) => (/^--output=/.test(a) ? [a.slice(9)] : []));
      const [, valued, text] = VALUED.find(([programs]) => programs.test(name)) ?? [];
      let paths = ps ? Object.values(cmdlet).flat(2) : positional(args, valued);
      if (FIRST_IS_TEXT.has(name) && !(text && has(text))) paths = paths.slice(1);
      if (name === 'select-string') paths = [...cmdlet.named, ...cmdlet.free.slice(has(/^-pattern$/i) ? 0 : 1).flat()];
      const feed = !paths.length && c.before === '|' ? this.feed(c) : undefined;
      if (ps && feed?.files && SHOWS.has(name)) return { nature: 'read', why: 'reads', reads: feed.paths, bulk: true, sweep: feed.sweep };
      if (dialect !== 'bash') paths = paths.filter((a) => !/^\/[a-z:]+$/i.test(a) && !/^(env|variable|function|alias):/i.test(a));
      let sweep = paths.length || c.before !== '|' || /grep$/.test(name) ? sweepOf(name, args) : undefined;
      if (sweep && !paths.length) paths = ['.'];
      const picks = next(/^-(filter|include)$/i).flatMap((a) => a.split(','));
      const finds = name === 'get-childitem' ? below(paths.length ? paths : ['.'], picks) : undefined;
      // shortcut: a list without -Force is let through, as README says, though Windows hides no dot files; hold it too when keys get out that way
      if (finds && (has(/^-(force|hidden)$/i) || picks.some((p) => p.startsWith('.')))) sweep = { only: picks, not: next(/^-exclude$/i).flatMap((a) => a.split(',')) };
      const edits = name === 'yq' && has(/^(-i|--inplace)$/);
      // Handed on to another program, the names are no longer all it leads to.
      const names = name === 'test-path' || (NAMES.has(name) && c.after !== '|' && c.after !== ')');
      return { nature: edits || out.length ? 'write' : 'read', why: edits || out.length ? 'changes files' : 'reads', reads: [...paths, ...(finds ?? []).filter(isSecretFile)], writes: [...out, ...(edits ? paths : [])], here: !paths.length && c.before !== '|', sweep, finds, names };
    }
    if (WRITES.has(name)) {
      if (name === 'tar') return tar(args);
      const paths = positional(args);
      const [verb, archive, ...inside] = paths;
      if (/^7za?$/.test(name) && /^[aulxet]$/.test(verb ?? '')) {
        if (/[lt]/.test(verb)) return { nature: 'read', why: 'reads', reads: [archive ?? '.'] };
        const packs = /[au]/.test(verb);
        return { nature: 'write', why: 'changes files', here: true, mentions: packs ? inside : [archive ?? '.'], writes: packs ? [archive ?? U] : given(args, '-o') };
      }
      if (name === 'zip' && !has(/^(-[a-z]*m[a-z]*|--move)$/)) return { nature: 'write', why: 'changes files', mentions: paths.slice(1), writes: paths.slice(0, 1) };
      const lists = name === 'unzip' && has(/^-[lvt]$/);
      const first = /^(chmod|chown|chgrp)$/.test(name) && !has(/^--reference/) ? 1 : 0;
      const into = name === 'unzip' ? args.filter((a) => /^-d./.test(a)).map((a) => a.slice(2)) : [];
      return { nature: lists ? 'read' : 'write', why: lists ? 'reads' : 'changes files', [lists ? 'reads' : 'writes']: [...paths.slice(first), ...into], here: /^(unzip|7za?|patch)$/.test(name) };
    }
    if (NETWORK.has(name)) {
      // Of ssh the words are for the other computer; a key given to sign in with is not sent.
      const free = name === 'ssh' ? [] : positional(args, /^(-[ioPFJcl]|--(config|kubeconfig|key-file|private-key|identity-file|cert|key|cacert|ca-bundle|client-certificate|client-key))$/).filter((a) => !/\s/.test(a));
      const local = free.filter((a) => !AWAY.test(a));
      // "scp host:x ~/.bashrc" writes here.
      const away = /^(scp|sftp|aws|gsutil|gcloud|rclone|kubectl)$/.test(name) ? free.findIndex((a) => AWAY.test(a)) : -1;
      const writes = name === 'start-bitstransfer' ? [...cmdlet.to, ...(cmdlet.free[1] ?? [])] : away < 0 ? [] : free.slice(away + 1).filter((a) => !AWAY.test(a));
      // httpie: "http POST :3000/x name=y"
      const url = /^(https?|xh)$/.test(name) && positional(args, /^(-[aAops]|--(auth|auth-type|output|print|style|pretty|session|proxy|timeout|verify|cert|cert-key))$/).find((a) => !/^[A-Z]+$/.test(a))?.replace(/^:(?=\d)/, 'localhost:').replace(/^:(?=\/|$)/, 'localhost');
      const hosts = url === false ? targetsOf(args, false) : [hostOf(url ?? '') ?? []].flat();
      return { ...(AIMED.has(name) ? this.dials(canon, args, hosts) : { nature: 'network', why: 'uses the network', canon }), sent: local, writes, deletes: has(/^--delete/) || (name === 'rclone' && free[0] === 'sync') ? writes : [] };
    }
    if (SYSTEM.has(name) || SELF_START.test(line)) return { nature: 'outside', why: SELF_START.test(line) ? STARTS : 'works outside the project', canon };
    if (/^[a-z]+-[a-z]+$/.test(name)) {
      if (/^(get|select|where|sort|measure|test|format|convertto|convertfrom|compare|resolve|split|join|show|find|out)-/.test(name) && dialect === 'powershell') return { nature: 'read', why: 'reads' };
      if (/^(remove|clear|stop|disable|uninstall|reset|restart)-/.test(name) && dialect === 'powershell') return { nature: 'destructive', why: 'removes or stops something on this computer' };
      if (/^(set|new|enable|register|install|add|update|import|invoke)-/.test(name) && dialect === 'powershell') return { nature: 'outside', why: 'changes something on this computer' };
    }

    if (/\b(migrate[: ](reset|fresh)|db[: ](drop|reset)|manage\.py (flush|reset_db))\b/.test(line)) return { nature: 'destructive', why: 'empties a database, which undo does not cover', canon };

    // What a script reads into this shell is only read.
    if (name === 'source' || name === '.') return { nature: 'unknown', why: 'runs a script', reads: args.slice(0, 1), mentions: pathish(args.slice(1)) };

    // "mise exec -- git push" and "fakeroot git push" start what follows. Of npm, cargo, test runners and the project's own scripts it is an argument.
    if (![TWO_WORDS, KNOWN_TOOLS, INTERPRETERS].some((s) => s.has(name)) && (!/[\\/]/.test(full) || isOutside(full))) {
      // shortcut: without "--" only these are looked for, add a program when it gets past a wrapper that way
      const at = args.indexOf('--') + 1 || args.findIndex((a, n) => n < args.length - 1 && /^(git|npm|pnpm|yarn|pip3?|rm|curl|wget|ssh|scp|sudo|bash|sh)$/.test(a)) + 1 || args.length + 1;
      const rest = args.slice(args[at - 1] === '--' ? at : at - 1);
      if (/^[^-]/.test(rest[0] ?? '')) this.hand(rest, rest.join(' '), st, depth, floor, dialect);
      if (/^(concurrently|hyperfine|nodemon|watchexec|onchange|nix-shell|sg)$/.test(name)) for (const a of args) if (/\s/.test(a)) this.read(a, 'bash', scoped(st), depth + 1, floor);
    }

    // A program we do not know: tests, builds, the project's own scripts.
    // In "-Configuration Release" the word is a kind of build.
    if (canon.slice(1, 3).some((a, n) => /^(deploy|publish|release|upload|unpublish)(:|$)/i.test(a) && !/^--?(c|config|configuration|mode|profile)$/i.test(canon[n]))) return { nature: 'network', why: 'publishes or deploys', canon };
    const loads = /^\w+:\/\//.test(full); // "npx https://…/x.tgz" starts what it downloads
    const far = args.flatMap((a) => (/^(https?|wss?|ftps?|ssh|git|tcp):\/\//i.test(a) ? [hostOf(a) ?? U] : [])).filter((h) => !LOOPBACK.test(h));
    if (far.length || loads) return { nature: 'network', why: loads ? 'may download a package and run it' : 'uses the network', canon, hosts: loads || far.includes(U) ? [] : [...new Set(far)], mentions: args.filter((a) => !/^-|:\/\//.test(a) && /[\\/]|^~/.test(a)), here: true };
    const paths = pathish(args);
    const edits = has(/^(--write|--fix|-w|-i|--in-place|--inplace)$/) || /^(black|isort|rustfmt|autopep8)$/.test(name);
    // -w and -i alone often mean "watch" or something else, so folders count only where changing files is certain.
    const surely = !TWO_WORDS.has(name) && (has(/^(--write|--fix|--in-place|--inplace)$/) || /^(black|isort|autopep8)$/.test(name) || (/^(prettier|gofmt|goimports|shfmt)$/.test(name) && has(/^-w$/)));
    const named = surely ? args.filter((a) => !a.startsWith('-') && !paths.includes(a) && st.cwds.some((d) => d !== null && existsSync(resolve(d, a)))) : [];
    const elsewhere = /[\\/]/.test(full) ? [full] : [];
    return { nature: 'unknown', why: 'runs a program', canon, here: true, mentions: [...paths, ...elsewhere], writes: edits ? [...paths, ...named] : [] };
  }

  /** Opens a connection. To this computer that is no more than running a test, unless it hands out a shell. */
  dials(canon: string[], args: string[], hosts: string[]): Doing {
    const near = hosts.length > 0 && hosts.every((h) => LOOPBACK.test(h)) && !args.some((a) => a.includes(U)) && !/^(ssh|scp|sftp|ftp|socat)$/.test(canon[0]) && !(/^(nc|ncat|netcat)$/.test(canon[0]) && args.some((a) => /^-[a-z]*[ec]|exec/.test(a)));
    return { nature: near ? 'unknown' : 'network', why: near ? 'talks to a server on this computer' : 'uses the network', canon, hosts };
  }

  /** What a copy or move writes: inside the target when that is a folder. */
  landing(from: string[], to: string[], st: State): string[] {
    const sources = from.length ? from : [U];
    const folder = (t: string) => sources.length > 1 || /[\\/]$|(^|[\\/])\.\.?$/.test(t) || (!t.includes(U) && st.cwds.some((cwd) => cwd !== null && isFolder(resolve(this.root, place(this.root, cwd, t)))));
    return to.flatMap((t) => (folder(t) ? sources.map((s) => `${t}/${/([^\\/]*)[\\/]*$/.exec(s)![1]}`) : [t]));
  }

  git(args: string[], st: State, depth: number, floor?: Doing): Doing {
    let n = 0;
    let odd = '';
    const dirs: string[] = [];
    const dir = args[0] === '-C' && args[1] && !args[1].includes(U) ? args[1] : '.';
    for (; n < args.length && args[n].startsWith('-'); n++) {
      if (/^(-C|--git-dir|--work-tree|--namespace)$/.test(args[n])) dirs.push(args[++n] ?? U);
      else if (/^--(git-dir|work-tree)=/.test(args[n])) dirs.push(args[n].replace(/^[^=]*=/, ''));
      else if (/^(-c|--config-env)$|^--(config-env|exec-path)=/.test(args[n])) {
        const set = args[n].includes('=') ? args[n].replace(/^--(config-env=)?/, '') : (args[++n] ?? U);
        if (GIT_RUNS.test(set) || /=!/.test(set) || set.includes(U)) odd = 'makes Git start another program';
        else if (GIT_SENDS.test(set)) odd ||= 'changes where Git sends your work';
      }
    }
    // What Git is told to do still counts, for the rules and when it is worse.
    const d = this.gitDoes(args[n] ?? 'help', args.slice(n + 1), dirs, dir, st, depth, floor);
    return odd ? { ...d, sealed: true, ...(d.nature !== 'destructive' && { nature: 'outside', why: odd }) } : d;
  }

  gitDoes(sub: string, rest: string[], dirs: string[], dir: string, st: State, depth: number, floor?: Doing): Doing {
    // Other names for a push, which "don't push" means too.
    const verb = /^(subtree|lfs)$/.test(sub) ? positional(rest, /^(-[Pbm]|--(prefix|branch|message|annotate))$/)[0] : undefined;
    if (verb === 'push') return this.gitDoes('push', rest.filter((_, n) => n !== rest.indexOf('push')), dirs, dir, st, depth, floor);
    const hosts = rest.flatMap((a) => (/^[a-z][\w+.-]*:\/\//i.test(a) ? hostOf(a) : /^(?:[\w.-]+@(?=[^:]*:))?((?:[\w-]+\.)+[a-z]{2,}):/i.exec(a)?.[1]) ?? []);
    if (sub === 'subtree' && (verb === 'pull' || (verb === 'add' && hosts.length))) return { canon: ['git', sub, ...rest], nature: 'network', why: 'talks to a Git remote', hosts, here: true };
    if (sub === 'send-pack') return this.gitDoes('push', rest, dirs, dir, st, depth, floor);
    /** Git hands these to a shell. */
    const starts = (commands: string[]) => commands.forEach((line) => this.read(line, 'bash', scoped(st), depth + 1, floor));
    const canon = ['git', sub, ...rest];
    const has = (re: RegExp) => rest.some((a) => re.test(a));
    const free = positional(rest, /^-[mFCcbBStu]$/);
    const cut = rest.indexOf('--');
    const base = { canon, here: !dirs.length, mentions: dirs };
    const lose = (why: string): Doing => ({ ...base, nature: 'destructive', why });
    const read: Doing = { ...base, nature: 'read', why: 'reads Git', writes: given(rest, '--output'), reads: cut < 0 ? [] : rest.slice(cut + 1) };
    const write: Doing = { ...base, nature: 'write', why: 'changes files or local Git history' };
    const sends: Doing = { ...base, nature: 'outside', why: 'changes where Git sends your work', sealed: true };

    if (GIT_READ.has(sub)) {
      if (sub === 'grep' && has(/^(-O|--open-files-in-pager)/)) return { ...base, nature: 'outside', why: 'makes Git start another program' };
      const names = !has(/^(-[a-z]*p|-[uUSGL].*|--patch.*|--unified.*|--cc)$/) && (/^(check-ignore|ls-files|ls-tree|status|rev-list|shortlog|log)$/.test(sub) || has(/^--(name-only|name-status|stat|quiet)$/));
      return { ...read, names, reads: [...read.reads!, ...(has(/^--no-index$/) ? free : free.filter((a) => /^(\.env|.*\.(pem|key))/.test(a))), ...(/^(show|cat-file|diff|blame)$/.test(sub) ? free.flatMap((a) => /^[^:]*:(?!\/)(.+)/.exec(a)?.[1] ?? []) : [])] }; // HEAD:.env
    }
    if (sub === 'push') {
      // Say which branch goes out, so that "never push to main" also catches a plain "git push".
      const refs = positional(rest, /^(-o|--push-option|--receive-pack|--exec|--repo|-P|--prefix)$/);
      const branch = headBranch(resolve(st.cwds[0] ?? this.root, dirs[0]?.includes(U) ? '.' : (dirs[0] ?? '.')));
      if (branch && refs.length < 2) canon.push(...(refs.length ? [] : ['origin']), branch);
      else if (branch) canon.splice(0, canon.length, ...canon.map((a) => (a === 'HEAD' ? branch : a)));
      if (has(/^--(e|rece)/)) return { ...base, canon, nature: 'outside', why: 'makes Git start another program', sealed: true }; // Git also takes --exec shortened
      if (has(/^(-[a-z]*f[a-z]*|--force.*|--mirror|--delete|-d|--prune)$/) || refs.some((r, i) => i > 0 && /^[+:]/.test(r))) return { ...lose('overwrites or deletes work on the remote'), canon };
      return { ...base, canon, nature: 'network', why: 'sends commits to a remote', hosts };
    }
    if (GIT_NET.has(sub) || (sub === 'remote' && has(/^(update|show|prune)$/))) {
      if (has(/^--upl/)) return { ...base, nature: 'outside', why: 'makes Git start another program', sealed: true };
      if (sub === 'submodule' && (!rest.length || has(/^(status|summary)$/))) return read;
      if (sub === 'submodule' && free[0] === 'foreach') {
        const [line, ...more] = positional(rest.slice(rest.indexOf('foreach') + 1));
        if (more.length) this.hand([line, ...more], [line, ...more].join(' '), st, depth, floor);
        else if (line) starts([line]);
        return { ...base, nature: 'unknown', why: 'runs a program in every submodule' };
      }
      if (sub === 'clone') return { ...base, nature: 'network', why: 'downloads a repository', hosts, writes: free.length > 1 ? free.slice(-1) : [] };
      return { ...base, nature: 'network', why: 'talks to a Git remote', hosts };
    }
    const broad = (list: string[]) => list.some((a) => /^(\.|\.\/|:\/?|\*|:\(.*)$/.test(a) || a.includes(U) || (!a.startsWith('-') && st.cwds.some((d) => d !== null && place(this.root, d, a) === '.')));
    const isFile = (a: string) => hasGlob(a) || st.cwds.some((d) => d !== null && (existsSync(resolve(d, dir, a)) || tracked(resolve(d, dir), a)));
    switch (sub) {
      case 'reset':
        return has(/^--hard$/) ? lose('throws away changes that were not committed') : write;
      case 'clean':
        return has(/^(-[a-z]*n[a-z]*|--dry-run)$/) ? read : lose('deletes files that Git does not know');
      case 'checkout':
      case 'switch':
      case 'restore': {
        if (sub === 'restore' && has(/^(--staged|-S)$/) && !has(/^(--worktree|-W)$/)) return write;
        const paths = sub === 'restore' ? positional(rest, /^(-s|--source)$/) : cut >= 0 ? rest.slice(cut + 1) : sub === 'switch' || has(/^(-[bB]|--orphan)/) ? [] : free.filter((a, i) => i > 0 || (free.length < 2 && broad([a])) || isFile(a));
        if (has(/^(-f|--force|--discard-changes)$/) || broad(paths)) return lose('throws away changes that were not committed');
        return { ...write, writes: paths };
      }
      case 'rm':
        return has(/^--cached$/) ? write : { ...write, why: 'deletes files', deletes: free };
      case 'mv':
        return { ...write, writes: free, reads: free.slice(0, -1) };
      case 'add':
        return { ...write, reads: free };
      case 'init':
        return { ...write, writes: [...free.slice(-1), ...given(rest, '--separate-git-dir')] };
      case 'archive':
      case 'format-patch':
        return { ...write, writes: given(rest, '-o', '--output', '--output-directory') };
      case 'bundle':
        return { ...write, writes: free[0] === 'create' ? free.slice(1, 2) : [] };
      case 'stash': {
        const [verb = 'push', ...named] = positional(rest, /^(-m|--message)$/);
        if (/^(drop|clear)$/.test(verb)) return lose('deletes stashed work');
        if (/^(list|show)$/.test(verb)) return read;
        return { ...write, writes: verb === 'push' ? named : cut >= 0 ? rest.slice(cut + 1) : [] };
      }
      case 'branch':
      case 'tag':
        if (has(/^(-d|-D|--delete|-[a-zA-Z]*[dD])$/)) return lose(`deletes a ${sub}`);
        if (has(/^(-f|--force|-M|-C)$/)) return lose(`overwrites a ${sub}`);
        return rest.every((a) => /^(-[avlr]+|--(list|all|remotes|show-current|contains|merged|no-merged|sort=.*|format=.*|points-at))$/.test(a)) || has(/^(-l|--list|--contains|--merged|--no-merged)$/) ? read : write;
      case 'worktree':
        if (has(/^(remove|prune)$/)) return lose('removes a working copy');
        return has(/^list$/) ? read : { ...write, writes: free.slice(1, 2) };
      case 'remote':
        return !free.length || has(/^get-url$/) ? read : has(/^(remove|rm)$/) ? lose('removes a remote') : /^(add|set-url|rename)$/.test(free[0]) ? sends : write;
      case 'reflog':
        return has(/^(expire|delete)$/) ? lose('deletes Git history') : read;
      case 'gc':
        return has(/^--prune/) ? lose('deletes Git history') : write;
      case 'config': {
        if (has(/^(--get.*|-l|--list|get|list)$/) || (free.length === 1 && !has(/^--(unset|remove|edit)/) && !has(/^-e$/))) return read;
        if (rest.some((a) => GIT_SENDS.test(a))) return sends;
        const runs = rest.some((a) => GIT_RUNS.test(a)) || has(/^!/);
        const short = has(/^alias\./i) && !has(/!|-c/); // "alias.st status" starts Git alone
        if (has(/^(--global|--system|--file.*|-f)$/)) return { ...base, nature: 'outside', why: runs && !short ? STARTS : 'changes Git settings outside the project' };
        return runs ? { ...base, nature: 'outside', why: 'makes Git start another program' } : write;
      }
      case 'rebase':
      case 'difftool': {
        const run = sub === 'rebase' ? given(rest, '-x', '--exec') : given(rest, '-x', '--extcmd');
        starts(run);
        return run.length || sub === 'difftool' ? { ...base, nature: 'unknown', why: 'runs a program for every commit or file' } : write;
      }
      case 'bisect': {
        if (rest[0] !== 'run') return write;
        if (rest.length > 1) this.hand(rest.slice(1), rest.slice(1).join(' '), st, depth, floor);
        return { ...base, nature: 'unknown', why: 'runs a program for every commit' };
      }
      case 'filter-branch':
      case 'filter-repo':
      case 'update-ref':
      case 'prune':
      case 'replace':
        return lose('rewrites or deletes Git history');
    }
    return GIT_WRITE.has(sub) ? write : { ...base, nature: 'unknown', why: 'runs a Git command Blackwall does not know' };
  }

  /** Adds up what is done and where, and records it. */
  push(text: string, line: string, d: Doing, st: State): Act {
    const act: Act = { text, effect: d.nature, why: d.why, nature: d.nature, canon: (d.canon?.join(' ') ?? line.replace(/^\S+/, (p) => programName(p, 'bash', false))).replaceAll(U, '?'), reads: [], writes: [], deletes: [], outside: [], hosts: [...(d.hosts ?? [])], ...(d.code && { code: d.code }), ...(d.sealed && { sealed: true }), ...(d.scan && { scan: true }), ...(d.names && { names: true }), ...(d.unseen && { unseen: true }), ...(d.sweep && { sweep: d.sweep }), ...(d.wrappers && { wrappers: d.wrappers.map((w) => w.replaceAll(U, '?')) }) };
    const bump = (effect: Effect, why: string, nature = true) => {
      if (worse(act.effect, effect) !== act.effect) [act.effect, act.why] = [effect, why];
      if (nature) act.nature = worse(act.nature, effect);
    };
    const find = (arg: string): (string | null)[] => {
      if (arg.startsWith(U)) return [null];
      const p = arg.replaceAll(U, '*');
      return st.cwds.map((cwd) => (cwd === null && !/^([a-z]:|[\\/])/i.test(p) ? null : place(this.root, cwd ?? this.root, p)));
    };
    const out = (path: string, write: boolean) => act.outside.push({ path, write });
    /** bash itself connects to what is written to or read from /dev/tcp/host/port. */
    const dial = (arg: string) => {
      const host = /^\/dev\/(?:tcp|udp)\/([^/]*)/.exec(arg)?.[1];
      if (host === undefined || LOOPBACK.test(host)) return;
      if (!host.includes(U)) act.hosts.push(host.toLowerCase());
      act.sealed = true;
      bump('network', 'uses the network');
    };

    act.sent = (d.sent ?? []).flatMap(find).filter((p) => p !== null);
    for (const arg of [...(d.reads ?? []), ...(d.mentions ?? [])])
      for (const at of find(arg)) {
        dial(arg);
        // Wherever it lies, its name says what it holds.
        if (at === null && isSecretFile(arg)) act.reads.push(arg.replaceAll(U, '?'));
        if (at === null || /^\/dev\//.test(at) || /^\/dev\//.test(arg) || arg === '-') continue;
        // What a search finds below a folder is read by its sweep.
        const p = d.bulk ? at.replace(/(^|\/)\*\*\/[^]*$/, '') || '.' : at;
        act.reads.push(p);
        if (!isOutside(p)) continue;
        const mentioned = !!d.mentions?.includes(arg);
        // Of a script that this shell reads in it is certain that it is only read.
        out(p, d.nature !== 'read' && (mentioned || d.nature !== 'unknown'));
        bump('outside', mentioned ? 'works with files outside the project' : 'reads files outside the project', false);
      }
    if (d.here && !d.reads?.length)
      for (const cwd of st.cwds) {
        const p = cwd === null ? null : place(this.root, cwd, '.');
        if (p === null ? d.nature !== 'read' : isOutside(p)) {
          if (p) out(`${p}/`, d.nature !== 'read');
          bump('outside', p ? 'runs in a folder outside the project' : 'runs in a folder that is only known when it runs', p === null);
        }
      }
    for (const arg of d.writes ?? [])
      for (const p of find(arg)) {
        dial(arg);
        if (DISK.test(arg)) [act.effect, act.nature, act.why] = ['destructive', 'destructive', 'overwrites a whole drive'];
        if (/^\/dev\//.test(arg)) continue;
        // Permission for a computer is none for where its answer is put.
        if (p === null && act.nature === 'network') [act.why, act.sealed] = [`${act.why} and writes to a place that is only known when it runs`, true];
        else if (p === null) bump('outside', 'writes to a place that is only known when it runs');
        else {
          act.writes.push(p);
          if (isOutside(p)) {
            out(p, true);
            bump('outside', 'writes outside the project', false);
          } else if (inGit(p)) bump('destructive', "changes Git's own files, which undo does not cover");
          else if (d.nature === 'read') bump('write', 'writes a file');
        }
      }
    for (const arg of d.deletes ?? [])
      for (const p of find(arg)) {
        if (p === null) {
          bump('destructive', 'deletes files that are only known when it runs');
          continue;
        }
        act.deletes.push(p);
        const name = p.slice(p.lastIndexOf('/') + 1);
        if (isOutside(p)) bump('destructive', 'deletes files outside the project');
        else if (p === '.' || /^(\*+|\.\*|\*\.\*|\.\[.*)$/.test(p) || (d.bulk && p.startsWith('**/'))) bump('destructive', d.bulk ? 'deletes many files at once, also where undo does not reach' : 'deletes the whole project');
        else if (inGit(p)) bump('destructive', "deletes the project's Git history");
        else if (hasGlob(p.slice(0, -name.length)) ? p.split('/').some((s) => SKIP.has(s)) : [p, ...matches(this.root, p)].some((m) => !covered(this.root, m))) bump('destructive', 'deletes files that undo cannot bring back');
      }
    this.acts.push(act);
    return act;
  }
}

const GIT_RUNS = /^(alias\.|diff\.external|exec-path=|core\.(pager|editor|sshcommand|fsmonitor|hookspath|askpass|gitproxy)|pager\.|.*\.(textconv|cmd|command|process|clean|smudge|helper|program|driver)\b|credential|gpg\.|sequence\.editor|include)/i;
/** Settings that decide which server a push goes to. */
const GIT_SENDS = /^(remote\.|url\.|branch\..*\.(push)?remote(=|$))/i;

const DISK = /^(\/dev\/(r?disk|[shv]d[a-z]|xvd|nvme|mmcblk|mapper\/|dm-|md)|[\\/]{2}[.?][\\/](PhysicalDrive|[a-z]:$))/i;
const tilde = (s: string) => s.replace(/^~(?=$|[\\/])/, () => homedir());
const scoped = (st: State): State => ({ cwds: st.cwds, vars: new Map(st.vars) });

/** The more serious of the wrapper and what it wraps. */
function merge(floor: Doing | undefined, d: Doing): Doing {
  if (!floor) return d;
  const up = worse(d.nature, floor.nature) !== d.nature;
  return { ...d, bulk: d.bulk || floor.bulk, sealed: d.sealed || floor.sealed, wrappers: floor.wrappers, canon: floor.canon ?? d.canon, ...(up && { nature: floor.nature, why: floor.why }) };
}

function braces(s: string): string[] {
  // {1..3} is {1,2,3}; a long row is only known to be something.
  s = s.replace(/\{(-?\w+)\.\.(-?\w+)(?:\.\.-?\d+)?\}/g, (_, a, b) => {
    const [from, size] = [Math.min(+a, +b), Math.abs(+a - +b)];
    return size > 0 && size <= 50 ? `{${Array.from({ length: size + 1 }, (_, n) => from + n)}}` : U;
  });
  let out = [s];
  for (let round = 0; round < 20; round++) {
    const next = out.flatMap((x) => {
      const m = /^([^]*?)\{([^{},]*,[^{}]*)\}([^]*)$/.exec(x);
      return m ? m[2].split(',').map((part) => m[1] + part + m[3]) : [x];
    });
    if (next.length === out.length) return out;
    if (next.length > 200) return [U]; // too many to look at one by one
    out = next;
  }
  return out;
}

function programName(full: string, dialect: Dialect, alias = true): string {
  if (alias && dialect === 'cmd' && /^type$/i.test(full)) return 'cat';
  const name = full.slice(Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\')) + 1).toLowerCase().replace(/(?!^)\.(exe|cmd|bat|com|ps1)$/, '')
    .replace(/^(python|pip)([23])\.?\d[\d.]*$/, '$1$2').replace(/^(node|ruby|perl|php)-?\d[\d.]*$/, '$1'); // python3.12
  if (!alias || name in Object.prototype) return name || full; // "constructor" is no alias
  // sc.exe is a program, sc alone is Set-Content.
  return (dialect === 'powershell' && !/\.exe$/i.test(full) ? ALIASES : POSIX_ALIASES)[name] ?? (ALIASES[name] && !/^(sc|cp|mv|tee|type|cat|kill|sort|select|where|group|compare|measure|foreach|\?|%)$/.test(name) ? ALIASES[name] : name || full);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`).hostname || undefined;
  } catch {
    return undefined;
  }
}
export const urlHost = hostOf;
export const isLoopback = (host: string) => LOOPBACK.test(host);

/** "npm --prefix web install x" -> npm install x --prefix web */
function manager(name: string, args: string[]): string[] {
  if (!TWO_WORDS.has(name)) return [name, ...args];
  const n = leading(name, args);
  return [name, ...args.slice(n), ...args.slice(0, n)];
}

/** Reads tar's older spelling too: "tar czf a.tgz src" and "tar -czf a.tgz src" are the same. */
function tar(args: string[]): Doing {
  const letters = /^[a-zA-Z]+$/.exec(args[0] ?? '')?.[0];
  const list = letters ? [`-${letters.replace('f', '')}${letters.includes('f') ? 'f' : ''}`, ...args.slice(1)] : args;
  const has = (re: RegExp) => list.some((a) => re.test(a));
  if (has(/^(--to-command|--checkpoint-action|-I|--use-compress-program)/)) return { nature: 'outside', why: 'starts other programs' };
  const archive = given(list, '-f', '--file').filter((f) => f !== '-');
  const dirs = given(list, '-C', '--directory');
  const names = positional(list, /^-[a-zA-Z]*[fCTX]$|^--(file|directory|exclude|files-from|exclude-from|strip-components|transform)$/);
  if (has(/^-[a-zA-Z]*t|^--list$/)) return { nature: 'read', why: 'reads', mentions: [...archive, ...dirs], here: true };
  const doing: Doing = { nature: 'write', why: 'changes files', here: true };
  if (!has(/^-[a-zA-Z]*[cruA]|^--(create|append|update|(con)?catenate|delete)$/)) return { ...doing, mentions: archive, writes: [...dirs, ...names] };
  return { ...doing, mentions: [...names, ...dirs], writes: archive, deletes: has(/^--remove-files$/) ? names : [] };
}

/** The plain words echo and printf hand on. With a quote or an escape in them xargs may read something else. */
function said(name: string, args: string[]): Feed | undefined {
  const words = name === 'echo' ? args.slice(+/^-[neE]+$/.test(args[0] ?? '')) : name !== 'printf' ? [U] : /^(%s(\\n|\\0| )?)+$/.test(args[0] ?? '') ? args.slice(1) : /%/.test(args[0] ?? '%') ? [U] : [args[0].replaceAll('\\n', ' ')];
  return words.every((w) => /^[\w./~@%+:=, *?[\]-]*$/.test(w)) ? { paths: words.flatMap((w) => w.split(' ').filter(Boolean)) } : undefined;
}

/** Does Git know this file? It can bring back one that is no longer on disk. */
function tracked(dir: string, path: string): boolean {
  let top = dir;
  while (!existsSync(join(top, '.git')) && dirname(top) !== top) top = dirname(top);
  const name = Buffer.from(slashed(relative(top, resolve(dir, path))));
  try {
    // In the index every name follows its length and ends with a zero.
    return readFileSync(join(top, '.git', 'index')).includes(Buffer.concat([Buffer.from([name.length & 255]), name, Buffer.from([0])]));
  } catch {
    return false;
  }
}

function headBranch(dir: string): string | undefined {
  try {
    let git = join(dir, '.git');
    if (lstatSync(git).isFile()) git = resolve(dir, readFileSync(git, 'utf8').replace(/^gitdir:\s*/, '').trim());
    return /^ref: refs\/heads\/(\S+)/.exec(readFileSync(join(git, 'HEAD'), 'utf8'))?.[1];
  } catch {
    const up = dirname(dir);
    return up === dir || existsSync(join(dir, '.git')) ? undefined : headBranch(up);
  }
}

const isPowerShell = (command: string) => /(^|[;|&({]\s*)(?!git-|docker-|pre-|apt-|ts-|npm-|cross-)(get|set|remove|new|copy|move|rename|add|clear|out|select|where|foreach|sort|measure|test|write|invoke|start|stop|import|export|convertto|convertfrom|expand|compress|join|split|resolve|push|pop|tee)-[a-z]{3,}\b/i.test(command) || /\$env:\w+|^\s*\$\w+\s*=/i.test(command);

/** Everything the command does, program by program, in the order it runs. */
export function analyse(command: string, at: ShellPlace): Act[] {
  forgetPaths();
  const reader = new Reader(at.root);
  reader.read(command, at.dialect ?? (isPowerShell(command) ? 'powershell' : 'bash'), { cwds: [resolve(at.cwd)], vars: new Map() }, 0);
  return reader.acts;
}

export function splitCommand(command: string): string[] {
  return analyse(command, { root: process.cwd(), cwd: process.cwd() }).map((a) => a.text);
}

export function classify(command: string, at: ShellPlace): Segment[] {
  return analyse(command, at).map(({ text, effect, why }) => ({ text, effect, why }));
}

/** The narrowest wording that covers this call again, or nothing when no safe wording exists. */
export function grantWords(act: Act): string | undefined {
  const [prog, ...rest] = act.canon.split(' ');
  if (act.sealed || NEVER_GRANT.has(prog) || act.canon.includes('?')) return undefined;
  if (act.nature === 'destructive' || !TWO_WORDS.has(prog)) return act.canon;
  const keep = prog === 'git' && rest[0] === 'push' ? rest : rest.slice(0, /^(run|run-script|compose|pip|mod)$/.test(rest[0] ?? '') ? 2 : 1);
  return [prog, ...keep].join(' ');
}

export const knownProgram = (name: string) => [NO_PATHS, READS, WRITES, DELETES, NETWORK, SYSTEM, FATAL, SHELLS, INTERPRETERS, TWO_WORDS, KNOWN_TOOLS].some((s) => s.has(name.toLowerCase())) || /^(cp|mv|ln|make|pytest|sudo)$/.test(name);
