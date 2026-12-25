import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findCli, findShell, onPath, runShell } from '../src/proc.ts';
import { tempDir } from './engine-helper.ts';

const windows = { skip: process.platform !== 'win32' && 'only on Windows' };

test('a program lying in the folder is not taken for the one on the PATH', windows, (t) => {
  const dir = tempDir(t);
  const env = { ...process.env, BLACKWALL_HOME: join(dir, 'home') };
  for (const k of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(k)) delete (env as any)[k];
  writeFileSync(join(dir, 'node.cmd'), '@echo PLANTED\r\n');
  // Any other program will do: it does not know --version, or answers in another form.
  for (const name of ['node.exe', 'git.exe', 'claude.exe']) copyFileSync(join(process.env.SystemRoot!, 'System32', 'where.exe'), join(dir, name));
  const start = fileURLToPath(new URL('../blackwall.cmd', import.meta.url));
  const old = process.env.PATH;
  const back = process.cwd();
  t.after(() => (process.env.PATH = old));
  for (const first of ['', ';', '.;']) {
    const path = `${first}${old}`;
    const r = spawnSync(join(process.env.SystemRoot!, 'System32', 'cmd.exe'), ['/d', '/c', start, '--version'], { cwd: dir, env: { ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^path$/i.test(k))), PATH: path }, encoding: 'utf8' });
    assert.match(r.stdout, /^\d+\.\d+\.\d+\s*$/, r.stdout + r.stderr);
    process.env.PATH = path;
    process.chdir(dir);
    const found = [onPath('git'), findCli('claude')?.file ?? ''];
    process.chdir(back);
    for (const f of found) assert.ok(!f || (isAbsolute(f) && dirname(f).toLowerCase() !== dir.toLowerCase()), f);
  }
  process.env.PATH = `"${dir}"`;
  assert.equal(onPath('git'), join(dir, 'git.exe'), 'an entry in quotes counts');
});

test('without Git Bash, PowerShell tells a missing program from a failing one', windows, async (t) => {
  const names = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'];
  const old = names.map((n) => process.env[n]);
  t.after(() => names.forEach((n, i) => (process.env[n] = old[i])));
  for (const n of names) process.env[n] = 'C:\\nowhere';
  assert.equal(findShell().kind, 'powershell');
  const commands = ['nosuchlinter src', 'node -e "process.exit(3)"', 'Get-Content missing.txt', 'node --version # fine', 'npm --version', `node -e "process.stderr.write('a warning')" 2>&1`, 'if (Get-Command nosuch -ErrorAction SilentlyContinue) { nosuch } else { node -e "process.exit(4)" }', 'node --version; nosuch'];
  const codes = await Promise.all(commands.map(async (c) => (await runShell(c, { cwd: tempDir(t), timeoutMs: 60_000 })).exitCode));
  assert.deepEqual(codes, [127, 3, 1, 0, 0, 0, 4, 127]);
});
