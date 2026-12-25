// Keeps secrets out of the log, the model and the network. Values are never shown, only what kind they are.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

export interface Secrets {
  values: { name: string; value: string }[];
  /** names of the variables that hold them, so "$API_KEY" is noticed too */
  names: Set<string>;
  email?: string;
  /** finds every value, in the ways it can be written; undefined when there are none */
  find?: RegExp;
}

const COMMON = new Set(
  `true false null undefined none default enabled disabled development production staging testing localhost postgres postgresql password passw0rd changeme changeit username
  database example administrator secret secrets anonymous required optional disable enable verbose warning information`.split(/\s+/),
);
const PLAIN_NAME = /(^|_)(NAME|REGION|HOST|HOSTNAME|PORT|ENV|MODE|URL|URI|BUCKET|PATH|DIR|LEVEL|FORMAT|VERSION|USER|USERNAME|EMAIL|FROM|TZ|TIMEZONE|LOCALE|LANG|ID|ORIGIN|DOMAIN|DRIVER|MODEL)$/i;
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASS|PASSWD|PASSWORD|PWD|PASSPHRASE|CREDENTIALS?|AUTH|SALT|DSN)$/i;
const SKIP = new Set('.git .hg .svn node_modules .venv venv __pycache__ .next .turbo .cache target dist build out coverage .gradle Library Temp'.split(' '));
const isSample = (name: string) => /\.(example|sample|template|dist|defaults?)$/i.test(name);

function worthHiding(name: string, value: string): boolean {
  if (value.length < 8 || COMMON.has(value.toLowerCase())) return false;
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) return /:\/\/[^/@\s]*:[^/@\s]+@|[?&][\w-]*(key|token|secret|sig)[\w-]*=|:\/\/hooks\./i.test(value) || SECRET_NAME.test(name);
  if (SECRET_NAME.test(name)) return true;
  if (PLAIN_NAME.test(name)) return false;
  // Words, numbers, paths and addresses are ordinary text that would turn up everywhere.
  return !/^([a-z]+([ _,-][a-z]+)*|[\d.,: -]+|[.~]?[\\/].*|[a-z]:[\\/].*|[\w-]+(\.[\w-]+)+(:\d+)?|[\w.-]+:\d+)$/i.test(value) && !/\s\w+\s\w+/.test(value);
}

/** `.env*` files of the project and of its packages, two folders deep. */
function envFiles(root: string): string[] {
  const found: string[] = [];
  let level = [root];
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = [];
    for (const dir of level.slice(0, 300)) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!SKIP.has(e.name)) next.push(join(dir, e.name));
        } else if (/^\.env(\.|$)/i.test(e.name) && !isSample(e.name)) found.push(join(dir, e.name));
      }
    }
    level = next;
  }
  return found;
}

const readText = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const emailIn = (config: string) => /^\s*\[user\][^[]*?^\s*email\s*=\s*"?([^"\s]+@[^"\s]+)/im.exec(config)?.[1];
const escaped = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
/** The ways one value turns up in text: as it is, inside JSON, inside a URL. */
const formsOf = (value: string) => [JSON.stringify(value).slice(1, -1), value, encodeURIComponent(value.toWellFormed()), value.replaceAll('\n', '\r\n')];

export function loadSecrets(root: string): Secrets {
  const values = new Map<string, string>();
  const add = (name: string, value: string) => {
    if (!worthHiding(name, value)) return;
    values.set(value, name);
    const pass = /^[a-z][\w+.-]*:\/\/[^/@\s:]*:([^/@\s]+)@/i.exec(value)?.[1];
    if (pass && pass.length >= 8 && !COMMON.has(pass.toLowerCase())) values.set(pass, name);
  };
  for (const file of envFiles(root)) for (const [k, v] of Object.entries(parseEnv(readText(file).replace(/^\uFEFF/, '')))) add(k, v ?? '');
  // Keys in Blackwall's own environment reach every command the agent runs.
  for (const [k, v] of Object.entries(process.env)) if (/(API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY)$/i.test(k)) add(k, v ?? '');

  const list = [...values].map(([value, name]) => ({ name, value }));
  const forms = [...new Set(list.flatMap((s) => formsOf(s.value)))].sort((a, b) => b.length - a.length);
  const email = process.env.GIT_AUTHOR_EMAIL || emailIn(readText(join(root, '.git', 'config'))) || emailIn(readText(join(homedir(), '.gitconfig')));
  return { values: list, names: new Set(list.map((s) => s.name)), ...(email && { email }), ...(forms.length && { find: new RegExp(forms.map(escaped).join('|'), 'g') }) };
}

// None of these may match a quote or a backslash: redacted JSON has to stay JSON.
const EDGE = '(?:(?<![A-Za-z0-9_])|(?<=(?<!\\\\)\\\\[nrt]))';
const shape = (re: string) => new RegExp(EDGE + re, 'g');
const SHAPES: [kind: string, re: RegExp][] = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[^"]{0,20000}?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\[nr])*(?:[A-Za-z0-9+/=]{20,}(?:\s|\\[nr])*)+/g],
  ['an Anthropic key', shape('sk-ant-[\\w-]{16,}')],
  ['an API key', shape('sk-(?=[\\w-]{0,200}\\d)(?=[\\w-]{0,200}[A-Za-z])(?:proj-|svcacct-)?(?![a-z]+-[a-z]+-)[\\w-]{20,}')],
  ['a Stripe key', shape('(?:sk|rk|whsec)_(?:(?:live|test)_)?[A-Za-z0-9]{16,}')],
  ['a GitHub token', shape('(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\\w{30,})')],
  ['a GitLab token', shape('glpat-[\\w-]{20,}')],
  ['an AWS key', shape('(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])')],
  ['a Slack token', shape('xox[abeoprs]-[\\w-]{10,}')],
  ['a Google key', shape('AIza[\\w-]{35}')],
  ['an npm token', shape('npm_[A-Za-z0-9]{36}')],
  ['a Hugging Face token', shape('hf_[A-Za-z0-9]{30,}')],
  ['a signed token', shape('eyJ[\\w-]{10,2000}\\.eyJ[\\w-]{10,5000}\\.[\\w-]{10,}')],
];
const URL_LOGIN = /([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s:@/"'\\]{0,200}):([^\s@/"'\\$<{]{3,500})@/gi;
const realLogin = (user: string, pass: string) => user.toLowerCase() !== pass.toLowerCase() && !COMMON.has(pass.toLowerCase()) && !/^(pass|pwd|\*+|x+|\.+)$/i.test(pass);

export function redact(text: string, secrets: Secrets): string {
  let out = text;
  if (secrets.find) {
    const names = new Map(secrets.values.map((s) => [s.value, s.name]));
    out = out.replace(secrets.find, (hit, at: number) => {
      let slashes = 0;
      while (text[at - 1 - slashes] === '\\') slashes++;
      // In JSON the first letter may belong to "\n"; eating it would break the JSON.
      const keep = slashes % 2 ? hit.slice(0, hit[0] === 'u' ? 5 : 1) : '';
      return `${keep}[hidden${names.has(hit) ? ` ${names.get(hit)}` : ''}]`;
    });
  }
  for (const [kind, re] of SHAPES) out = out.replace(re, `[hidden: ${kind}]`);
  return out.replace(URL_LOGIN, (hit, scheme, user, pass) => (realLogin(user, pass) ? `${scheme}${user}:[hidden]@` : hit));
}

/** What would leave with this text, in words. Never the value. */
export function leaks(text: string, secrets: Secrets): string[] {
  const found = new Set<string>();
  for (const { name, value } of secrets.values) if (formsOf(value).some((v) => text.includes(v))) found.add(`the value of ${name}`);
  for (const m of text.matchAll(/\$\{?(?:env:)?(\w+)|%(\w+)%|(?:process\.env|os\.environ)(?:\.get)?[.[(]+["'\\]*(\w+)|getenv\(["'\\]*(\w+)|\b(?:printenv\s+|env:)(\w+)/gi)) {
    const name = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
    if (secrets.names.has(name)) found.add(`the value of ${name}`);
  }
  for (const [kind, re] of SHAPES) if (text.search(re) >= 0) found.add(kind);
  for (const [, , user, pass] of text.matchAll(URL_LOGIN)) if (realLogin(user, pass)) found.add('a password in a web address');
  if (secrets.email && text.toLowerCase().includes(secrets.email.toLowerCase())) found.add('your Git email address');
  return [...found];
}

/** Files whose content should not reach a model without the person's word. */
export function isSecretFile(path: string): boolean {
  const p = path.replaceAll('\\', '/');
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (isSample(name) || /\.pub$/i.test(name)) return false;
  return (
    /^\.env(rc|[^a-z].*)?$|^\.dev\.vars(\..*)?$/i.test(name) ||
    /^(?!(example|sample|template|default|process|meta|import\.meta)\.)[\w.-]+\.env$/i.test(name) || // prod.env
    /^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i.test(name) ||
    /^(\.npmrc|\.pypirc|[._]netrc|\.git-credentials|\.pgpass|\.htpasswd|\.?credentials(\.\w+)?|secrets?\.(json|ya?ml|toml|env)|service[-_]?account.*\.json|application_default_credentials\.json|login data|logins\.json|key[34]\.db|cookies(\.sqlite)?|\.vault-token|rclone\.conf)$/i.test(name) ||
    /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube)(\/|$)|(^|\/)(\.docker\/config|\.codex\/auth|(gh|github cli)\/hosts)\.\w+$/i.test(p) ||
    /\/environ$/.test(p)
  );
}
