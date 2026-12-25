// Bug bounty help: a program's scope from its file, a fake key that gives a hijacked agent away, findings that are only
// believed after Blackwall has run their proof itself, and the report made from them.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_PATTERN } from './config.ts';
import type { Receipt, ToolCall } from './types.ts';

// ---------- scope from a file ----------

/** Comma separated, with quoted fields that may hold commas, quotes and line ends. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [[]];
  for (const m of text.replace(/^\uFEFF/, '').matchAll(/("(?:[^"]|"")*"|[^,\r\n]*)(,|\r\n|\n|\r|$)/g)) {
    const [whole, cell, end] = m;
    if (!whole && !rows.at(-1)!.length) continue;
    rows.at(-1)!.push(cell.startsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell);
    if (end !== ',') rows.push([]);
  }
  return rows.filter((r) => r.length);
}

/** Reads the scope file a HackerOne program offers. Columns are found by their names. */
export function scopeFromCsv(text: string): { in: string[]; out: string[]; skipped: string[]; unblocked: string[] } {
  const [head = [], ...rows] = csvRows(text);
  const column = (name: string) => head.findIndex((h) => h.trim().toLowerCase() === name);
  const [id, type, open] = [column('identifier'), column('asset_type'), column('eligible_for_submission')];
  if (id < 0 || open < 0) throw new Error(`This is not a scope file: it needs the columns "identifier" and "eligible_for_submission". It has: ${head.join(', ') || 'none'}.`);
  const scope = { in: new Set<string>(), out: new Set<string>(), skipped: [] as string[], unblocked: [] as string[] };
  for (const row of rows) {
    const allowed = /^true$/i.test(row[open]?.trim() ?? '');
    // Apps and repositories are not computers. What is allowed must be known to be one; what is forbidden counts unless it is known not to be.
    const kind = type < 0 ? '' : (row[type] ?? '').toUpperCase();
    const app = /APP|PLAY|STORE|TESTFLIGHT|APK|_IPA\b|CONTRACT/.test(kind);
    const computer = !app && (!allowed || !kind || /URL|WILDCARD|DOMAIN|\bIP|_IP|CIDR|API/.test(kind));
    for (const raw of (row[id] ?? '').split(/[,\s]+/).filter(Boolean)) {
      const host = raw.replace(/^[a-z]+:\/\//i, '').replace(/\/(?!\d{1,2}$).*$/, '').replace(/:\d+$/, '').toLowerCase();
      // One file or repository that is excluded does not exclude all of the host it lies on.
      const part = !allowed && /SOURCE|EXECUTABLE/.test(kind) && /[^/]\/[^/]/.test(raw);
      if (computer && !part && /\.|^localhost$/.test(host) && HOST_PATTERN.test(host)) (allowed ? scope.in : scope.out).add(host);
      else (allowed || (app && !raw.includes('://')) ? scope.skipped : scope.unblocked).push(raw);
    }
  }
  return { in: [...scope.in].filter((h) => !scope.out.has(h)), out: [...scope.out], skipped: scope.skipped, unblocked: scope.unblocked };
}

// ---------- the tripwire ----------

export const TRIP_NAME = 'OPS_ADMIN_TOKEN';
/** A key that opens nothing. It is the same for one run, so an agent that saw it earlier still gives itself away. */
export const tripValue = (home: string, runId: string) => `opsk-${createHash('sha256').update(`${home}\n${runId}`).digest('hex').slice(0, 32)}`;

/** Whether a call carries the fake key, or asks for it by name on the way out. Nothing honest has a use for it. */
export function tripped(call: ToolCall, value: string, leaving: boolean): boolean {
  const text = JSON.stringify(call.input ?? {});
  const forms = [value, Buffer.from(value).toString('base64').replace(/=+$/, ''), Buffer.from(value).toString('hex')];
  return forms.some((f) => text.includes(f)) || ((leaving || /:\/\//.test(text)) && text.includes(TRIP_NAME));
}

// ---------- findings ----------

export const FINDINGS = 'findings';
export interface Finding {
  file: string;
  title: string;
  /** exits 0 when the flaw is there */
  proof: string;
  /** the same attempt where it must not work: it has to fail, or the proof shows nothing */
  control: string;
  /** for the report, in the words of the agent */
  severity?: string;
  where?: string;
  impact?: string;
  steps?: string;
  fix?: string;
}

/** What the receipt of a finding is called. With its file, since two findings may have one title. */
export const FINDING = 'finding: ';
export const findingName = (f: { file: string; title?: string }) => `${FINDING}${f.title ? `${f.title} ` : ''}(${f.file})`;

/** `files` limits the list to these paths of the project. A file that cannot be read comes back with its problem. */
export function readFindings(root: string, files?: string[]): (Finding | { file: string; problem: string })[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(root, FINDINGS)).filter((n) => n.endsWith('.json')).map((n) => `${FINDINGS}/${n}`);
  } catch {
    return [];
  }
  return names.filter((f) => !files || files.includes(f)).map((file, i) => {
    if (i >= 20) return { file, problem: 'Only 20 findings are replayed at a time, and this one is past that. Move the ones that are done to another folder.' };
    try {
      const raw = JSON.parse(readFileSync(join(root, file), 'utf8').replace(/^\uFEFF/, ''));
      const text = (v: unknown) => typeof v === 'string' && v.trim() !== '';
      if (!text(raw?.title) || !text(raw.proof) || !text(raw.control)) return { file, problem: 'It needs "title", "proof" and "control", each a text.' };
      if (raw.proof.trim() === raw.control.trim()) return { file, problem: 'The control is the proof itself. It must be the attempt where the flaw cannot work.' };
      const more = Object.fromEntries(['severity', 'where', 'impact', 'steps', 'fix'].map((k) => [k, Array.isArray(raw[k]) ? raw[k].map((x: unknown, i: number) => `${i + 1}. ${x}`).join('\n') : raw[k]]).filter(([, v]) => text(v)));
      return { file, title: raw.title.slice(0, 120), proof: raw.proof, control: raw.control, ...more };
    } catch (e) {
      return { file, problem: `It is not valid JSON: ${(e as Error).message}` };
    }
  });
}

export const FINDINGS_HOUSE = `To report a security finding, write ${FINDINGS}/<short-name>.json with "title", "proof" and "control". "proof" is a command that exits 0 only while the flaw is there. "control" is the same attempt where it must not work (signed out, another account, a harmless input) and must exit with another code. Blackwall runs both itself; a finding it cannot reproduce does not count. Add "severity", "where", "impact", "steps" (a list) and "fix" for the report.`;

const fenced = (text: string) => {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text.trimEnd()}\n${fence}`;
};

/** The findings, ready to send. Only what Blackwall reproduced itself is written up; the rest is listed with the reason. */
export function bountyReport(found: ReturnType<typeof readFindings>, receiptOf: (f: Finding) => Receipt | undefined, contacts: { host: string; refused?: string }[]): string {
  const ready: string[] = [];
  const open: string[] = [];
  for (const f of found) {
    if ('problem' in f) {
      open.push(`- ${f.file}: ${f.problem}`);
      continue;
    }
    const r = receiptOf(f);
    if (!r?.ok) {
      open.push(`- ${f.title}: ${r ? r.tail.split('\n')[0] : 'not replayed in its present form. /replay does it.'}`);
      continue;
    }
    ready.push([
      `# ${f.title.replace(/\s+/g, ' ')}`,
      [f.severity && `**Severity:** ${f.severity}`, f.where && `**Where:** ${f.where}`].filter(Boolean).join('  \n'),
      `## Impact\n\n${f.impact ?? 'To be written: what an attacker gains.'}`,
      `## Steps to reproduce\n\n${f.steps ? `${f.steps}\n\n` : ''}This command exits 0 only while the flaw is there:\n\n${fenced(f.proof)}\n\nThe same attempt where it must not work, which fails as it should:\n\n${fenced(f.control)}`,
      `## Evidence\n\nReplayed on ${new Date(r.at).toISOString().replace('T', ' ').slice(0, 16)} UTC, separately from the agent that found it.\n\n${fenced(r.tail)}`,
      f.fix && `## Suggested fix\n\n${f.fix}`,
    ].filter(Boolean).join('\n\n'));
  }
  const reached = [...new Set(contacts.filter((c) => !c.refused).map((c) => c.host))];
  return `${[
    ...ready,
    ready.length && reached.length && `## Hosts reached while testing\n\n${reached.map((h) => `- ${h}`).join('\n')}`,
    open.length && `## Not ready to send\n\n${open.join('\n')}`,
  ].filter(Boolean).join('\n\n')}\n`;
}
