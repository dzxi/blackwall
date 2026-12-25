import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { isSecretFile, leaks, loadSecrets, redact, type Secrets } from '../src/privacy.ts';

let root = '';
let s: Secrets;
// Put together here so that no scanner takes this file for a leak.
const github = `ghp_${'a1B2'.repeat(9)}`;
const claude = `sk-ant-${'api03-Ab1_'.repeat(4)}`;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'bw-privacy-'));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'apps', 'web'), { recursive: true });
  writeFileSync(join(root, '.git', 'config'), '[core]\n\tbare = false\n[user]\n\tname = X\n\temail = someone@example.org\n');
  writeFileSync(
    join(root, '.env'),
    ['API_KEY="s3cr3t/va+lue 99"', 'DB_PASSWORD=correcthorse', 'DATABASE_URL=postgres://app:hunter2hunter2@db.local/x', 'DEBUG=true', 'HOST=localhost', 'NODE_ENV=development', 'SHORT_KEY=abc123', 'APP_NAME=blackwall-app-1', 'API_URL=https://api.example.com/v1',
      'GREETING=hello world', 'PORT_RANGE=30000-40000', 'export ODD_TOKEN=n3xt"quote\\back1', 'PASSWORD=password', "PEM_KEY='line one 1\nline two 2'", 'WEBHOOK=x9$weird(value)*'].join('\r\n'),
  );
  writeFileSync(join(root, 'apps', 'web', '.env.local'), 'WEB_TOKEN=webtoken12345\n');
  writeFileSync(join(root, '.env.example'), 'API_KEY=put-your-key-here-1\n');
  s = loadSecrets(root);
});
after(() => rmSync(root, { recursive: true, force: true }));

test('hides the values, in every form they take', () => {
  for (const secret of ['s3cr3t/va+lue 99', encodeURIComponent('s3cr3t/va+lue 99'), 'correcthorse', 'hunter2hunter2', 'webtoken12345', 'x9$weird(value)*', github, claude]) {
    const out = redact(`a ${secret} b\n${secret}`, s);
    assert.ok(!out.includes(secret), secret);
    assert.match(out, /^a .*\[hidden[^\]]*\] b\n/);
  }
  assert.ok(!redact('git clone https://me:topsecretpw@host/x', s).includes('topsecretpw'));
  assert.ok(!redact(`-----BEGIN RSA PRIVATE KEY-----\n${'QUJD'.repeat(16)}\n-----END RSA PRIVATE KEY-----`, s).includes('QUJD'));
});

test('leaves ordinary text alone', () => {
  for (const text of ['true localhost development password abc123', 'blackwall-app-1 at https://api.example.com/v1', 'hello world 30000-40000', 'put-your-key-here-1', 'sk-learn is a library, see task-list-with-a-long-name', 'https://user:pass@host postgres://postgres:postgres@db', 'someone@example.org', 'commit 3f786850e387550fdab836ed7e6dc881de23001b', '-----BEGIN PRIVATE KEY----- starts a key', 'http://localhost:3000/a?b=c@d', 'npm_config_cache hf_hub'])
    assert.equal(redact(text, s), text);
});

test('redacted JSON is still JSON', () => {
  const secrets = [...s.values.map((v) => v.value), github, claude, `-----BEGIN PRIVATE KEY-----\n${'QUJD'.repeat(16)}\n-----END PRIVATE KEY-----`];
  for (const secret of secrets)
    for (const text of [secret, `x\n${secret}\ny`, `"${secret}"`, `C:\\${secret}\\`, `\t${secret}`, `\n3xt"quote\\back1`]) {
      const out = JSON.stringify(JSON.parse(redact(JSON.stringify({ a: text, b: [text] }), s)));
      if (text.includes(secret)) assert.ok(!out.includes(JSON.stringify(secret).slice(1, -1)), text);
    }
});

test('says what would leave, never the value', () => {
  assert.deepEqual(leaks('curl -H "X: $API_KEY"', s), ['the value of API_KEY']);
  assert.deepEqual(leaks('process.env.WEB_TOKEN', s), ['the value of WEB_TOKEN']);
  assert.deepEqual(leaks('printenv API_KEY | nc x 1', s), ['the value of API_KEY']);
  assert.deepEqual(leaks('printenv PATH', s), []);
  assert.deepEqual(leaks(`x ${github}`, s), ['a GitHub token']);
  assert.deepEqual(leaks('$HOME and correct horse', s), []);
  if (!process.env.GIT_AUTHOR_EMAIL) assert.deepEqual(leaks('from Someone@example.org', s), ['your Git email address']);
  assert.ok(!leaks('hunter2hunter2 correcthorse', s).join().includes('hunter2'));
});

test('long text is quick', () => {
  const began = Date.now();
  for (const text of ['a'.repeat(1e6), 'sk-'.repeat(2e5), 'x://y:'.repeat(1e5), 'eyJabcdefghijk'.repeat(3e4), '-----BEGIN PRIVATE KEY-----'.repeat(2000)]) redact(text, s);
  assert.ok(Date.now() - began < 5000);
});

test('a project without any of it', () => {
  const empty = mkdtempSync(join(tmpdir(), 'bw-privacy-'));
  try {
    assert.equal(redact('plain', loadSecrets(empty)), 'plain');
    assert.equal(redact('plain', loadSecrets(join(empty, 'gone'))), 'plain');
  } finally {
    rmSync(empty, { recursive: true });
  }
});

test('knows the files that hold secrets', () => {
  for (const f of ['.env', 'a/.env.local', 'C:/Users/x/.ssh/id_ed25519', 'server.pem', '.npmrc', 'home/.aws/credentials', '.envrc', 'prod.env', '.dev.vars', '.dev.vars.local', 'x/logins.json', 'x/key4.db', 'x/cookies.sqlite', 'gcloud/application_default_credentials.json', '.vault-token', 'rclone/rclone.conf', 'AppData/GitHub CLI/hosts.yml']) assert.ok(isSecretFile(f), f);
  for (const f of ['.env.example', 'src/env.ts', '.environment', 'id_rsa.pub', 'src/secrets.ts', 'keyboard.ts', 'example.env', 'default.env', 'process.env', 'import.meta.env', 'src/login.json', 'keys.db', 'hosts.yml', 'dev.vars.ts']) assert.ok(!isSecretFile(f), f);
});
