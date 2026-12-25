// What the page draws on #/usage: sums over the log. Days and hours are those of this computer's clock.
import type { LedgerRow, Run, Verdict } from './types.ts';

export interface Usage {
  days: { day: string; usd: number; partial: boolean; input: number; cacheRead: number; cacheWrite: number; output: number; calls: number }[];
  /** model calls by weekday (0 = Monday) and hour */
  hours: number[][];
  engines: { id: string; runs: number; proven: number; failed: number; usd: number; partial: boolean; tokens: number; medianMs?: number }[];
  verdicts: Partial<Record<Verdict, number>>;
}

const dayOf = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** The first moment of the oldest of `days` days that end today. Counted in calendar days, since not every day has 24 hours. */
export function firstDay(days: number, now = Date.now()): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days + 1).getTime();
}

export function usageOf(calls: LedgerRow[], runs: (Run & { verdict: Verdict })[], days = 30, now = Date.now()): Usage {
  const start = new Date(firstDay(days, now));
  const list = Array.from({ length: days }, (_, i) => ({ day: dayOf(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i).getTime()), usd: 0, partial: false, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }));
  const byDay = new Map(list.map((d) => [d.day, d]));
  const hours = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const engines = new Map<string, Usage['engines'][number] & { times: number[] }>();
  const engine = (id: string) => engines.get(id) ?? engines.set(id, { id, runs: 0, proven: 0, failed: 0, usd: 0, partial: false, tokens: 0, times: [] }).get(id)!;
  for (const c of calls) {
    const d = byDay.get(dayOf(c.at));
    if (!d) continue;
    const e = engine(c.engineId);
    for (const k of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) (d[k] += c[k]), (e.tokens += c[k]);
    d.calls++;
    for (const x of [d, e]) (x.usd += c.usd ?? 0), (x.partial ||= c.priced === 'none');
    const at = new Date(c.at);
    hours[(at.getDay() + 6) % 7][at.getHours()]++;
  }
  const verdicts: Usage['verdicts'] = {};
  for (const r of runs) {
    if (r.createdAt < start.getTime()) continue;
    const e = engine(r.engineId);
    e.runs++;
    if (r.verdict === 'proven') e.proven++;
    if (r.state === 'failed' || r.verdict === 'failing') e.failed++;
    if (r.state === 'done' && r.endedAt) e.times.push(r.endedAt - r.createdAt);
    verdicts[r.verdict] = (verdicts[r.verdict] ?? 0) + 1;
  }
  return {
    days: list, hours, verdicts,
    engines: [...engines.values()].map(({ times, ...e }) => ({ ...e, medianMs: times.sort((a, b) => a - b)[Math.floor(times.length / 2)] })).sort((a, b) => b.runs - a.runs || b.tokens - a.tokens),
  };
}
