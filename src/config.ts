import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { writeWhole } from './snapshot.ts';
import type { EngineConfig, ProjectConfig } from './types.ts';

export function homeDir(): string {
  const dir = process.env.BLACKWALL_HOME || join(homedir(), '.blackwall');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export interface Settings {
  setupDone?: boolean;
  /** engines added by hand; found ones are merged in */
  engines: EngineConfig[];
  defaultEngine?: string;
  /** used for new runs unless the form says otherwise */
  limitUsd?: number;
  autoFix: number;
  /** bug bounty help; on unless switched off */
  tripwires?: boolean;
  replayProof?: boolean;
  scopeImport?: boolean;
  airlock?: boolean;
  /** what the terminal and the page look like; left out means the defaults of UI_DEFAULTS */
  ui?: Partial<UiSettings>;
}

export interface UiSettings {
  /** the eye that opens when Blackwall starts */
  intro: boolean;
  /** 'auto' follows the system's wish for less motion */
  motion: 'auto' | 'full' | 'off';
  /** lets the eye in the terminal follow the mouse */
  mouse: boolean;
  /** says outside the window that a run needs you or has ended */
  notify: boolean;
  theme: 'wall' | 'midnight' | 'slate' | 'crimson' | 'contrast';
}

export const SWITCHES = ['tripwires', 'replayProof', 'scopeImport', 'airlock'] as const;

export const UI_DEFAULTS: UiSettings = { intro: true, motion: 'auto', mouse: true, notify: true, theme: 'wall' };
export const UI_CHOICES: Record<string, (string | boolean)[]> = { intro: [true, false], motion: ['auto', 'full', 'off'], mouse: [true, false], notify: [true, false], theme: ['wall', 'midnight', 'slate', 'crimson', 'contrast'] };

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
}

export function writeJson(file: string, value: unknown): void {
  writeWhole(file, JSON.stringify(value, null, 2) + '\n');
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const KINDS = ['claude', 'codex', 'anthropic', 'openai'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Checks the types, so a mistyped spending limit stops the start and is not a limit that silently does nothing. */
export function loadSettings(home: string): Settings {
  const file = join(home, 'settings.json');
  return checkSettings((readJson(file) ?? {}) as Partial<Settings>, file);
}

function checkSettings(raw: Partial<Settings>, file: string): Settings {
  if (!isObject(raw)) throw new Error(`${file} must hold an object.`);
  const need = (ok: boolean, key: string, what: string) => {
    if (!ok) throw new Error(`${file}: "${key}" must be ${what}.`);
  };
  const text = (v: unknown) => typeof v === 'string' && v !== '';
  const amount = (v: unknown) => typeof v === 'number' && v >= 0;
  need(raw.defaultEngine === undefined || text(raw.defaultEngine), 'defaultEngine', 'the id of an engine, in quotes');
  need(raw.limitUsd === undefined || (amount(raw.limitUsd) && raw.limitUsd > 0), 'limitUsd', 'a number above 0, without quotes. Leave it out for no limit');
  need(raw.autoFix === undefined || (amount(raw.autoFix) && Number.isInteger(raw.autoFix)), 'autoFix', 'a whole number of 0 or more, without quotes');
  need(raw.ui === undefined || isObject(raw.ui), 'ui', 'an object');
  for (const key of SWITCHES) need(raw[key] === undefined || typeof raw[key] === 'boolean', key, 'true or false, without quotes');
  for (const [key, value] of Object.entries(raw.ui ?? {})) need(!!UI_CHOICES[key]?.includes(value), `ui.${key}`, UI_CHOICES[key] ? `one of ${UI_CHOICES[key].join(', ')}` : `left out: there is no such setting. Known: ${Object.keys(UI_CHOICES).join(', ')}`);
  need(raw.engines === undefined || Array.isArray(raw.engines), 'engines', 'a list');
  raw.engines?.forEach((e: unknown, i) => {
    const at = `engines[${i}]`;
    if (!isObject(e)) return need(false, at, 'an object with "id", "kind" and "label"');
    for (const key of ['id', 'label']) need(text(e[key]), `${at}.${key}`, 'a text in quotes');
    need(KINDS.includes(e.kind as string), `${at}.kind`, `one of ${KINDS.join(', ')}`);
    for (const key of ['model', 'baseUrl', 'apiKeyEnv']) need(e[key] === undefined || text(e[key]), `${at}.${key}`, 'a text in quotes');
    need(e.effort === undefined || EFFORTS.includes(e.effort as string), `${at}.effort`, `one of ${EFFORTS.join(', ')}`);
    need(e.contextWindow === undefined || (amount(e.contextWindow) && e.contextWindow !== 0), `${at}.contextWindow`, 'a number of tokens above 0, without quotes');
    if (e.price === undefined) return;
    if (!isObject(e.price)) return need(false, `${at}.price`, 'an object with "input" and "output"');
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'])
      need(amount(e.price[key]) || (key.startsWith('cache') && e.price[key] === undefined), `${at}.price.${key}`, 'a price in dollars per million tokens, without quotes');
  });
  return { engines: raw.engines ?? [], defaultEngine: raw.defaultEngine, limitUsd: raw.limitUsd, autoFix: raw.autoFix ?? 2, ...Object.fromEntries(SWITCHES.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]])), ...(raw.ui && { ui: raw.ui }), ...(raw.setupDone === true && { setupDone: true }) };
}

export function saveSetup(home: string, changes: Pick<Settings, 'setupDone' | 'defaultEngine'>, engine?: EngineConfig): Settings {
  const file = join(home, 'settings.json');
  const current = loadSettings(home);
  const raw = { ...(readJson(file) as object), ...changes };
  if (engine) {
    if (current.engines.some((e) => e.id === engine.id)) throw new Error('This model is already configured.');
    Object.assign(raw, { engines: [...current.engines, engine] });
  }
  const settings = checkSettings(raw, file);
  writeJson(file, raw);
  return settings;
}

/** The settings a person may change from inside Blackwall. Values come as typed text; a wrong one throws and nothing is saved. */
export function changeSettings(home: string, changes: Record<string, string>): Settings {
  const file = join(home, 'settings.json');
  loadSettings(home); // a file that is already broken is the person's to repair, not ours to overwrite
  const raw = { ...((readJson(file) as Record<string, unknown>) ?? {}) };
  for (const [key, text] of Object.entries(changes)) {
    if (!SETTING_KEYS.includes(key)) throw new Error(`There is no setting "${key}". Known: ${SETTING_KEYS.join(', ')}.`);
    const empty = /^(|none|default)$/i.test(text);
    const flag = (key in UI_CHOICES && key !== 'motion') || (SWITCHES as readonly string[]).includes(key);
    const value = /^(on|yes)$/i.test(text) && flag ? true : /^(off|no)$/i.test(text) && flag ? false : /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true' : ['limitUsd', 'autoFix'].includes(key) && text.trim() && !Number.isNaN(Number(text)) ? Number(text) : text;
    if (key in UI_CHOICES) raw.ui = { ...(raw.ui as object), [key]: empty ? UI_DEFAULTS[key as keyof UiSettings] : value };
    else if (empty) delete raw[key];
    else raw[key] = value;
  }
  // Checked as a file before it takes the place of the good one.
  const trial = checkSettings(raw as Partial<Settings>, 'settings.json');
  writeJson(file, raw);
  return trial;
}

export const SETTING_KEYS = ['defaultEngine', 'limitUsd', 'autoFix', ...SWITCHES, ...Object.keys(UI_CHOICES)];

/** How the agent writes. The words go to the engine as part of its instructions. */
export const OUTPUT_STYLES: Record<string, { about: string; text: string }> = {
  default: { about: 'the result first, then what you must decide', text: '' },
  concise: { about: 'as short as it can be', text: 'Write as little as the reader needs. Answer in at most five sentences unless more was asked for. No headings, no lists of what you did.' },
  explanatory: { about: 'explains why along the way', text: 'While you work, say in one or two sentences why you chose each step that has an alternative, and what in this project led you to it. Keep the work itself as small as before.' },
  learning: { about: 'leaves a small piece for you', text: 'The person wants to learn. Explain the idea behind each change. Where one short piece (2 to 10 lines) would teach the most, leave it to the person: mark the place with a comment that starts with "YOUR TURN:", and say what it must do. Never leave such a piece where a check would then fail without saying so.' },
  proactive: { about: 'decides more by itself', text: 'Decide small open questions yourself and name each decision in one line. Ask only when a wrong guess would be costly to take back.' },
};

export const CONFIG_FILE = 'blackwall.json';
/** A range such as 10.0.0.1-50 would pass for a name and then match nothing. */
export const HOST_PATTERN = /^(?!\d+(?:\.\d+){3}-)(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*(\/\d{1,2})?$/i;

export function loadProjectConfig(root: string): ProjectConfig {
  const raw = readJson(join(root, CONFIG_FILE));
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${CONFIG_FILE} must hold an object.`);
  return checkProjectConfig(raw as Record<string, unknown>);
}

/** Checks the shape, so a typo is an error and not a rule that silently does nothing. */
export function checkProjectConfig(raw: Record<string, unknown>): ProjectConfig {
  const fail = (what: string): never => {
    throw new Error(`${CONFIG_FILE}: ${what}`);
  };
  const { checks, rules, protected: guarded, hosts } = raw as Record<string, any>;
  if (hosts !== undefined && !(typeof hosts === 'object' && hosts && !Array.isArray(hosts) && Object.entries(hosts).every(([k, v]) => ['in', 'out'].includes(k) && Array.isArray(v) && v.every((h) => typeof h === 'string' && HOST_PATTERN.test(h))))) return fail('"hosts" must be { "in": [...], "out": [...] } with names such as "example.com" or "*.example.com".');
  if (checks !== undefined) {
    if (!Array.isArray(checks)) return fail('"checks" must be a list.');
    for (const c of checks) if (typeof c?.name !== 'string' || typeof c?.command !== 'string' || !c.command.trim()) fail('each check needs a "name" and a "command".');
  }
  if (rules !== undefined) {
    if (!Array.isArray(rules)) return fail('"rules" must be a list.');
    for (const r of rules) {
      if (typeof r === 'string') continue;
      if (typeof r?.rule !== 'string' || !['path', 'command', 'line'].includes(r?.lock?.kind)) fail('a rule is a sentence, or { "rule", "lock" } with a lock of kind path, command or line.');
      if (r.lock.pattern !== undefined)
        try {
          new RegExp(r.lock.pattern);
        } catch {
          fail(`the pattern of "${r.rule}" is not a valid regular expression.`);
        }
    }
  }
  if (guarded !== undefined && !(Array.isArray(guarded) && guarded.every((g) => typeof g === 'string'))) return fail('"protected" must be a list of file patterns.');
  return raw as ProjectConfig;
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];

/** The project's own instruction file, for engines that do not load it themselves. */
export function rootInstructions(root: string): { file: string; text: string } | undefined {
  for (const file of INSTRUCTION_FILES) {
    const full = join(root, file);
    if (existsSync(full)) return { file, text: readFileSync(full, 'utf8').slice(0, 40_000) };
  }
  return undefined;
}

/** Instruction files in the folders between the root and a touched path. Each is returned once per `loaded` set. */
export function nestedInstructions(root: string, paths: string[], loaded: Set<string>): { file: string; text: string }[] {
  const found: { file: string; text: string }[] = [];
  for (const path of paths) {
    let dir = dirname(join(root, path));
    while (dir.startsWith(root + sep)) {
      for (const name of INSTRUCTION_FILES) {
        const full = join(dir, name);
        const file = relative(root, full).replaceAll('\\', '/');
        if (loaded.has(file) || !existsSync(full)) continue;
        loaded.add(file);
        found.push({ file, text: readFileSync(full, 'utf8').slice(0, 20_000) });
        break;
      }
      dir = dirname(dir);
    }
  }
  return found;
}
