import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadSettings } from '../src/config.ts';
import { tempDir } from './engine-helper.ts';

test('a mistake in settings.json is named instead of dropped', (t) => {
  const home = tempDir(t);
  const file = join(home, 'settings.json');
  const engine = { id: 'lab', kind: 'openai', label: 'Lab' };
  const wrong: [unknown, RegExp][] = [
    [{ limitUsd: '5' }, /"limitUsd" must be a number above 0/],
    [{ limitUsd: 0 }, /"limitUsd"/],
    [{ autoFix: '2' }, /"autoFix" must be a whole number of 0 or more/],
    [{ defaultEngine: 1 }, /"defaultEngine" must be/],
    [{ engines: engine }, /"engines" must be a list/],
    [{ engines: [{ ...engine, kind: 'gpt' }] }, /"engines\[0\]\.kind" must be/],
    [{ engines: [engine, { ...engine, label: undefined }] }, /"engines\[1\]\.label" must be/],
    [{ engines: [{ ...engine, contextWindow: '32000' }] }, /"engines\[0\]\.contextWindow" must be/],
    [{ engines: [{ ...engine, price: { input: 1 } }] }, /"engines\[0\]\.price\.output" must be/],
    [[], /must hold an object/],
  ];
  for (const [value, message] of wrong) {
    writeFileSync(file, JSON.stringify(value));
    assert.throws(() => loadSettings(home), (e: Error) => e.message.startsWith(file) && message.test(e.message), JSON.stringify(value));
  }
});

test('correct settings are read as before', (t) => {
  const home = tempDir(t);
  assert.deepEqual(loadSettings(home), { engines: [], defaultEngine: undefined, limitUsd: undefined, autoFix: 2 });
  const all = { defaultEngine: 'lab', limitUsd: 1.5, autoFix: 0, engines: [{ id: 'lab', kind: 'openai', label: 'Lab', model: 'm', effort: 'low', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', contextWindow: 8000, price: { input: 1, output: 2, cacheRead: 0 } }] };
  writeFileSync(join(home, 'settings.json'), JSON.stringify(all));
  assert.deepEqual(loadSettings(home), all);
});
