// Orders changes so that the ones that can hurt are read first.
import { isSecretFile } from './privacy.ts';
import type { Hunk, ReviewHunk, Tamper } from './types.ts';

const NOISE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|poetry\.lock|uv\.lock|pipfile\.lock|gemfile\.lock|composer\.lock|go\.sum|flake\.lock)$|\.min\.(js|css)$|\.(map|snap)$|(^|\/)(__generated__|generated)\/|\.(generated|g)\.\w+$|_pb2?\.\w+$/i;

export const isTestFile = (path: string): boolean =>
  /(^|\/)(tests?|__tests__|specs?|e2e|cypress)\//i.test(path) || /[._-](test|spec|cy)\.\w+$/i.test(path) || /(^|\/)(test_[^/]*|conftest)\.py$/i.test(path) || /[a-z0-9](Tests?|Spec)\.(java|kt|cs|swift|scala|php)$/.test(path);

/** What a change touches, in plain words, and how much that weighs: first by path, then by the changed lines. */
const PLACES: [tag: string, risk: number, re: RegExp][] = [
  ['touches sign-in', 30, /(^|[/._-])(auth|login|logout|session|oauth|jwt|passwords?|permissions?|access|acl|crypto|security)([/._-]|$)|(Auth|Login|Session|Permission|Crypto|Security)/],
  ['touches payments', 30, /(^|[/._-])(payments?|billing|checkout|invoices?|stripe)([/._-]|$)/i],
  ['changes the database', 30, /(^|\/)(migrations?|alembic)\/|\.sql$|schema\.prisma$/i],
  ['changes what runs in CI', 28, /^\.github\/(workflows|actions)\/|(^|\/)(\.gitlab-ci\.yml|jenkinsfile|azure-pipelines\.yml)$|^\.circleci\//i],
  ['changes the setup', 15, /(^|\/)(dockerfile|docker-compose[^/]*|makefile|[^/]*\.tf|\.[^/]*rc(\.\w+)?|[^/]*\.config\.\w+|tsconfig[^/]*\.json|pyproject\.toml|blackwall\.json)$/i],
];
const LINES: [tag: string, risk: number, re: RegExp][] = [
  ['runs other programs', 25, /\b(child_process|exec(Sync|File)?\s*\(|spawn(Sync)?\s*\(|subprocess|os\.system|eval\s*\(|new Function\s*\(|pickle\.loads?|dangerouslySetInnerHTML|innerHTML\s*=)/],
  ['deletes data', 25, /\b(rm(Sync|dir)?\s*\(|unlink(Sync)?\s*\(|rmtree|DROP\s+(TABLE|DATABASE|COLUMN)|TRUNCATE\s|DELETE\s+FROM)/i],
  ['handles passwords or keys', 20, /\b\w*(password|passwd|secret|api_?key|private_?key|access_?token)\w*\b/i],
  ['hides an error', 18, /catch\s*(\([^)]*\))?\s*\{\s*\}|except[^:]*:\s*pass\b|@ts-(ignore|nocheck)|eslint-disable|#\s*(type:\s*ignore|noqa)|\bas any\b|--no-verify|verify\s*=\s*False|rejectUnauthorized:\s*false/],
  ['uses the network', 12, /\b(fetch\s*\(|axios|https?\.(get|request)|requests\.(get|post|put|delete)|urllib|XMLHttpRequest|WebSocket\s*\()/],
];
const DEPENDENCIES = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|cargo\.toml|go\.mod|gemfile|composer\.json)$/i;
const DEPENDENCY = /^\s*"[@\w./-]+"\s*:\s*"[\^~>=<*\d]|^[\w.-]+\s*(==|>=|~=|=\s*["{\d])|^\s*[\w./-]+ v\d|^\s*gem\s/;

export function reviewHunks(hunks: Hunk[], opts: { seen: Set<string>; stepOf: (h: Hunk) => number | undefined; tamper: Tamper[] }): ReviewHunk[] {
  const reviewed = hunks.map((h): ReviewHunk => {
    const tags: string[] = [];
    let risk = 10;
    const tag = (name: string, weight: number) => {
      tags.push(name);
      risk += weight;
    };
    const added = h.lines.filter((l) => l.t === '+').map((l) => l.s);
    const removed = h.lines.filter((l) => l.t === '-').map((l) => l.s);
    const squash = (lines: string[]) => lines.join('').replace(/\s+/g, '');
    // In these languages the indentation is the logic, so there it is never noise.
    const spacing = h.kind === 'modify' && squash(added) === squash(removed) && !/\.(py|pyi|ya?ml|haml|pug|sass|coffee|nim|fs|hs|mk)$|(^|\/)makefile$/i.test(h.path);
    const findings = opts.tamper.filter((t) => t.path === h.path && (h.kind === 'delete' || t.line === undefined || (t.line >= h.newStart - 1 && t.line <= h.newStart + Math.max(1, h.newLines))));
    const noise = !findings.length && (NOISE.test(h.path) || spacing);
    const test = isTestFile(h.path);
    const docs = /\.(md|mdx|txt|rst|adoc)$/i.test(h.path) && !DEPENDENCIES.test(h.path);

    const settings = findings.filter((t) => t.kind === 'check-changed' || t.kind === 'threshold-changed');
    if (settings.length) tag('changes a check', 60);
    if (findings.length > settings.length) tag('weakened test', 70);
    if (isSecretFile(h.path)) tag('touches secrets', 40);
    if (!docs) {
      for (const [name, weight, re] of PLACES) if (re.test(h.path)) tag(name, test ? weight / 4 : weight);
      if (DEPENDENCIES.test(h.path) && added.some((l) => DEPENDENCY.test(l))) tag('changes dependencies', 25);
      if (!test) for (const [name, weight, re] of LINES) if ([...added, ...removed].some((l) => re.test(l))) tag(name, weight);
    }
    if (h.kind === 'delete') tag('deletes a file', test ? 15 : 20);
    else if (removed.length >= 5 && removed.length > added.length * 2) tag('deletes code', 15);
    if (test) tag('test', -5);
    if (docs) tag('text only', -8);
    if (spacing) tag('spacing only', 0);
    risk += Math.min(12, Math.floor((added.length + removed.length) / 10));
    const step = opts.stepOf(h);
    return { ...h, risk: noise ? 0 : Math.round(Math.max(1, Math.min(100, risk))), tags, noise, seen: opts.seen.has(h.id), ...(step !== undefined && { step }) };
  });
  return reviewed.sort((a, b) => Number(a.noise) - Number(b.noise) || b.risk - a.risk || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.newStart - b.newStart));
}
