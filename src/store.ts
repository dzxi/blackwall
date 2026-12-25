import { hash as digest, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { foldCase, realFolder, writeWhole } from './snapshot.ts';
import type { EventType, Grant, LedgerRow, Project, Run, Spend, Store, TraceEvent } from './types.ts';

// runs.data holds the whole Run; the generated columns exist only to filter on.
const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, root TEXT NOT NULL, name TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL,
  projectId TEXT GENERATED ALWAYS AS (data ->> '$.projectId'), raceId TEXT GENERATED ALWAYS AS (data ->> '$.raceId'));
CREATE INDEX IF NOT EXISTS runs_project ON runs (projectId);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs (id), at INTEGER NOT NULL, step INTEGER NOT NULL,
  type TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_run ON events (runId);
CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5 (body, content = '');
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs (id), engineId TEXT NOT NULL, step INTEGER NOT NULL,
  at INTEGER NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, input INTEGER NOT NULL, cacheRead INTEGER NOT NULL,
  cacheWrite INTEGER NOT NULL, output INTEGER NOT NULL, usd REAL, priced TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS calls_run ON calls (runId);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL, tool TEXT NOT NULL, pattern TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (projectId, tool, pattern));
CREATE TABLE IF NOT EXISTS seen (runId TEXT NOT NULL, hunkId TEXT NOT NULL, PRIMARY KEY (runId, hunkId)) WITHOUT ROWID;
`;

/** Every string in a value. Not JSON.stringify: its "\\n" would glue an n to the next word. */
function wordsOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return value && typeof value === 'object' ? Object.values(value).map(wordsOf).join('\n') : '';
}

function searchable(type: EventType, data: any): string {
  if (type === 'prompt' || type === 'text') return wordsOf(data?.text);
  if (type === 'tool') return wordsOf([data?.label, data?.input]);
  if (type === 'tool_result') return wordsOf(data?.output);
  if (type === 'decision') return wordsOf([data?.text, data?.rejected]);
  return '';
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'blackwall.db'), { timeout: 5000 });
  db.exec(SCHEMA);

  const all = <T>(sql: string, ...args: (string | number)[]): T[] => db.prepare(sql).all(...args) as T[];
  const newId = () => randomBytes(6).toString('hex');
  const toEvent = (row: any): TraceEvent => ({ ...row, data: JSON.parse(row.data) });
  const addEvent = db.prepare('INSERT INTO events (runId, at, step, type, data) VALUES (?, ?, ?, ?, ?)');
  const addWords = db.prepare('INSERT INTO words (rowid, body) VALUES (?, ?)');
  const getRun = db.prepare('SELECT data FROM runs WHERE id = ?');
  const find = db.prepare(
    'SELECT e.* FROM words JOIN events e ON e.seq = words.rowid WHERE words MATCH ? AND e.runId = ? ORDER BY words.rank LIMIT ?',
  );
  const run = (id: string): Run | undefined => {
    const row = getRun.get(id);
    return row && JSON.parse(row.data as string);
  };
  const textFile = (handle: string) => join(dir, 'text', handle);

  return {
    project(path) {
      const root = realFolder(path);
      const id = digest('sha256', foldCase(root)).slice(0, 12);
      db.prepare('INSERT OR IGNORE INTO projects VALUES (?, ?, ?, ?)').run(id, root, basename(root) || root, Date.now());
      return this.projectById(id)!;
    },
    projects: () => all<Project>('SELECT * FROM projects ORDER BY createdAt').map((p) => ({ ...p })),
    projectById: (id) => all<Project>('SELECT * FROM projects WHERE id = ?', id).map((p) => ({ ...p }))[0],

    createRun(r) {
      const made: Run = { ...r, id: newId(), createdAt: Date.now(), step: 0, state: 'queued', stateReason: 'Waiting to start.' };
      db.prepare('INSERT INTO runs (id, data) VALUES (?, ?)').run(made.id, JSON.stringify(made));
      return run(made.id)!;
    },
    updateRun(id, patch) {
      const old = run(id);
      if (!old) throw new Error(`There is no run ${id}.`);
      db.prepare('UPDATE runs SET data = ? WHERE id = ?').run(JSON.stringify({ ...old, ...patch, id }), id);
      return run(id)!;
    },
    run,
    runs({ projectId, raceId, limit = -1 } = {}) {
      const where = [projectId !== undefined && 'projectId = ?', raceId !== undefined && 'raceId = ?'].filter(Boolean).join(' AND ') || '1';
      const args = [projectId, raceId].filter((v) => v !== undefined);
      return all<{ data: string }>(`SELECT data FROM runs WHERE ${where} ORDER BY n DESC LIMIT ?`, ...args, limit).map((r) => JSON.parse(r.data));
    },

    append(runId, step, type, data) {
      const at = Date.now();
      const body = searchable(type, data);
      db.exec('BEGIN IMMEDIATE');
      try {
        const seq = Number(addEvent.run(runId, at, step, type, JSON.stringify(data ?? null)).lastInsertRowid);
        if (body) addWords.run(seq, body);
        db.exec('COMMIT');
        return { seq, runId, at, step, type, data };
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    events(runId, { after = 0, before = Number.MAX_SAFE_INTEGER, types, limit = -1, last } = {}) {
      const only = types ? `AND type IN (${types.map(() => '?').join()})` : '';
      const order = last === undefined ? 'ASC' : 'DESC';
      const sql = `SELECT * FROM events WHERE runId = ? AND seq > ? AND seq < ? ${only} ORDER BY seq ${order} LIMIT ?`;
      const rows = all(sql, runId, after, before, ...(types ?? []), last ?? limit).map(toEvent);
      return last === undefined ? rows : rows.reverse();
    },
    search(runId, query, limit = 20) {
      const terms = query
        .slice(0, 1000)
        .split(/[\s\0]+/)
        .filter((t) => /[\p{L}\p{N}]/u.test(t))
        .slice(0, 32)
        .map((t) => `"${t.replaceAll('"', '""')}"*`);
      if (!terms.length) return [];
      const every = find.all(terms.join(' AND '), runId, limit);
      return (every.length ? every : find.all(terms.join(' OR '), runId, limit)).map(toEvent);
    },

    addCall(runId, engineId, step, c) {
      const at = Date.now();
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO calls (runId, engineId, step, at, model, purpose, input, cacheRead, cacheWrite, output, usd, priced)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(runId, engineId, step, at, c.model, c.purpose, c.input, c.cacheRead, c.cacheWrite, c.output, c.usd ?? null, c.priced);
      return { ...c, id: Number(lastInsertRowid), runId, engineId, step, at };
    },
    calls: (runId) =>
      all<LedgerRow & { usd: number | null }>('SELECT * FROM calls WHERE runId = ? ORDER BY id', runId).map(({ usd, ...row }) =>
        usd === null ? row : { ...row, usd },
      ),
    callsSince(at) {
      return db.prepare('SELECT * FROM calls WHERE at >= ? ORDER BY id').all(at) as unknown as LedgerRow[];
    },
    spend({ runId, projectId, since }) {
      const row = db
        .prepare(
          `SELECT TOTAL(usd) usd, COALESCE(SUM(input), 0) input, COALESCE(SUM(cacheRead), 0) cacheRead, COALESCE(SUM(cacheWrite), 0) cacheWrite,
             COALESCE(SUM(output), 0) output, COUNT(*) calls, COALESCE(MAX(usd IS NULL), 0) partial
           FROM calls JOIN runs ON runs.id = calls.runId
           WHERE (:runId IS NULL OR runId = :runId) AND (:projectId IS NULL OR projectId = :projectId) AND at >= :since`,
        )
        .get({ runId: runId ?? null, projectId: projectId ?? null, since: since ?? 0 }) as unknown as Omit<Spend, 'tokens' | 'partial'> & { partial: number };
      return { ...row, tokens: row.input + row.cacheRead + row.cacheWrite + row.output, partial: row.partial === 1 };
    },

    putText(text) {
      const handle = `out-${digest('sha256', text).slice(0, 12)}`;
      if (!existsSync(textFile(handle))) writeWhole(textFile(handle), text);
      return handle;
    },
    getText(handle) {
      // The handle comes from a model, so it must not be able to name another file.
      if (!/^out-[0-9a-f]{12}$/.test(handle) || !existsSync(textFile(handle))) return undefined;
      return readFileSync(textFile(handle), 'utf8');
    },

    grants: (projectId) =>
      all<Grant & { id: number; at: number }>('SELECT id, tool, pattern, at FROM grants WHERE projectId = ? ORDER BY id', projectId).map((g) => ({ ...g })),
    addGrant(projectId, g) {
      db.prepare('INSERT OR IGNORE INTO grants (projectId, tool, pattern, at) VALUES (?, ?, ?, ?)').run(projectId, g.tool, g.pattern, Date.now());
    },
    removeGrant(id) {
      db.prepare('DELETE FROM grants WHERE id = ?').run(id);
    },
    seen: (runId) => new Set(all<{ hunkId: string }>('SELECT hunkId FROM seen WHERE runId = ?', runId).map((r) => r.hunkId)),
    markSeen(runId, hunkId) {
      db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)').run(runId, hunkId);
    },
    close: () => db.close(),
  };
}
