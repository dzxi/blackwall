// Which folders the person said they trust. Kept in Blackwall's own folder, where no agent may reach.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProjectConfig, writeJson } from './config.ts';
import { foldCase, realFolder } from './snapshot.ts';

const file = (home: string) => join(home, 'trusted.json');
const key = (dir: string) => foldCase(realFolder(dir));

function list(home: string): string[] {
  try {
    const all = JSON.parse(readFileSync(file(home), 'utf8'));
    return Array.isArray(all) ? all : [];
  } catch {
    return []; // missing or broken: nothing is trusted, so the question comes again
  }
}

/** Whether two paths name one folder, however they are spelled. */
export function sameFolder(a: string, b: string): boolean {
  try {
    return key(a) === key(b);
  } catch {
    return resolve(a) === resolve(b); // one of them is not there
  }
}

/** A drive or the home folder can never be a project, so there is nothing to ask about. */
export const isProjectFolder = (dir: string) => !sameFolder(dir, homedir()) && resolve(dir, '..') !== resolve(dir);

export const isTrusted = (home: string, dir: string) => list(home).includes(key(dir));

export function trustFolder(home: string, dir: string): void {
  const all = list(home);
  if (!all.includes(key(dir))) writeJson(file(home), [...all, key(dir)]);
}

/** What in this folder can start programs, in words for the question. */
export function runnableIn(dir: string): string[] {
  const found: string[] = [];
  try {
    for (const c of loadProjectConfig(dir).checks ?? []) found.push(`blackwall.json runs: ${c.command}`);
  } catch {
    found.push('blackwall.json, which cannot be read');
  }
  for (const name of ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.codex/config.toml', 'package.json']) if (existsSync(join(dir, name))) found.push(name);
  try {
    if (readdirSync(join(dir, '.claude', 'hooks')).length) found.push('.claude/hooks/');
  } catch {} // no such folder
  return found;
}
