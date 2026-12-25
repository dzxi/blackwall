// The contract every module is written against. Type-only: no runtime code here.

// ---------- engines ----------

export type EngineKind = 'claude' | 'codex' | 'anthropic' | 'openai' | 'scripted';

export interface EngineConfig {
  id: string; // unique, shown in the UI and used by `--engine`
  kind: EngineKind;
  label: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** kind 'openai': any OpenAI-compatible base URL, for example http://127.0.0.1:11434/v1 */
  baseUrl?: string;
  /** name of the environment variable holding the key; the key itself is never stored */
  apiKeyEnv?: string;
  contextWindow?: number;
  /** USD per million tokens; absent means the spend is shown as "not priced" */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** What a tool call does to the world. Order matters: later is more serious. */
export type Effect = 'read' | 'write' | 'unknown' | 'outside' | 'network' | 'destructive';

export interface ToolCall {
  callId: string;
  name: string; // the engine's own tool name, e.g. "Bash", "edit_file"
  input: Record<string, unknown>;
  /** the folder it runs in, when the engine says so; otherwise the run's own */
  cwd?: string;
}

export interface Segment {
  text: string;
  effect: Effect;
  why: string; // one short plain phrase, e.g. "deletes files"
}

export interface Judgement {
  verdict: 'allow' | 'ask' | 'deny';
  effect: Effect;
  reason: string; // plain sentence for the person, and for the agent on a deny
  segments: Segment[]; // one per shell segment; one entry for a non-shell call
  paths: string[]; // project-relative (forward slashes) or absolute when outside
  ruleId?: string; // the rule that decided, if one did
  /** the exact grant that "allow for this run/project" would save */
  grant?: Grant;
}

export interface Grant {
  tool: 'shell' | 'path' | 'host';
  pattern: string; // shell: command prefix words, e.g. "npm install"; path: glob; host: hostname
}

export interface EngineContext {
  run: Run;
  engine: EngineConfig;
  cwd: string;
  /** the user-side text for this turn */
  prompt: string;
  /** frozen instruction text (project instructions, rules that are advice, house rules) */
  system: string;
  /** engine session id from an earlier turn of the same run, if any */
  sessionId?: string;
  signal: AbortSignal;
  /** added to the environment of what the agent runs */
  env?: Record<string, string>;
  emit(e: EngineEvent): void;
  /** Must be awaited before a tool runs. Never throws; a failure comes back as 'deny'. */
  gate(call: ToolCall): Promise<{ allow: boolean; reason: string }>;
  /** Must be awaited after a tool ran, before the next model call: takes the snapshot, runs line rules.
   *  The returned text, if any, must reach the agent with the tool result. */
  afterTool(call: ToolCall, output?: string): Promise<string | undefined>;
  /** Blocks until the person answers. */
  ask(question: string, options?: string[]): Promise<string>;
  /** Messages the person queued to be read now. Native engines take them between steps. */
  takeSteer(): string[];
  /** Provider messages, kept verbatim and append-only (native engines only). */
  wire: { load(): unknown[]; append(message: unknown): void; reset(reason: string): void };
  /** Search everything this run did, including what is no longer in context. */
  recall(query: string): string;
  /** Build a brief of the run so far, used when the context is full. */
  brief(): string;
  /** Remaining allowance. undefined = no limit. */
  remaining(): { usd?: number; tokens?: number };
  /** Large tool output: stores the full text, returns a capped version that names the handle. */
  cap(text: string): string;
  readOutput(handle: string, offset?: number, limit?: number): string;
  /** For the claude engine: where its hooks must post, and the secret header value. */
  hook: { url: string; token: string };
  redact(text: string): string;
  /** Tools from plugins and MCP servers, ready to use. A native engine offers them next to its own; each call still goes through `gate`. */
  tools?: ExtraTool[];
  /** For engines with a loop of their own: the address where they reach the same tools over MCP, and the bearer token for it. */
  mcp?: { url: string; token: string };
}

/** A tool that is not built in. */
export interface ExtraTool {
  name: string;
  description: string;
  schema: Record<string, unknown>; // JSON Schema of the input
  call(input: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; output: string }>;
}

export type EngineEvent =
  | { type: 'delta'; kind: 'text' | 'thinking'; text: string }
  | { type: 'text'; text: string } // one finished assistant text block
  | { type: 'thinking'; text: string } // one finished readable summary; skip empty ones
  | { type: 'tool'; call: ToolCall }
  | { type: 'tool_result'; callId: string; ok: boolean; output: string; durationMs?: number }
  | { type: 'usage'; call: ModelCall }
  | { type: 'session'; sessionId: string; model?: string }
  | { type: 'quota'; window: string; used: number; resetsAt?: number } // used 0..1, resetsAt in ms
  | { type: 'decision'; text: string; rejected?: string }
  | { type: 'alive'; what: string } // any sign of life that is not one of the above
  | { type: 'note'; level: 'info' | 'warn'; text: string };

export interface EngineResult {
  status: 'end' | 'limit' | 'budget' | 'error' | 'aborted';
  message?: string; // plain sentence for the person when status is not 'end'
  resetsAt?: number; // ms, for 'limit' when the provider says
}

export interface Engine {
  run(ctx: EngineContext): Promise<EngineResult>;
}

export interface ModelCall {
  model: string;
  purpose: string; // 'work' unless the engine says otherwise
  input: number; // uncached input tokens
  cacheRead: number;
  cacheWrite: number;
  output: number;
  usd?: number;
  priced: 'reported' | 'estimated' | 'none';
}

// ---------- trace ----------

export type RunState =
  | 'queued' // waits for the project to be free
  | 'running'
  | 'waiting' // needs the person
  | 'checking'
  | 'held' // limit reached or paused; can be resumed
  | 'done'
  | 'failed'
  | 'stopped';

/** 'weakened': every check passed, but the run made the tests ask for less */
export type Verdict = 'proven' | 'weakened' | 'failing' | 'stale' | 'unproven' | 'no-checks' | 'unchanged';

export interface Project {
  id: string;
  root: string;
  name: string;
  createdAt: number;
}

export interface Run {
  id: string;
  projectId: string;
  title: string; // derived locally from the prompt, never by a model
  prompt: string;
  engineId: string;
  state: RunState;
  stateReason: string;
  /** where the agent works: the project root, or a cell (a separate copy) */
  root: string;
  cell: boolean;
  /** set when a cell's changes were brought back to the project */
  returnedAt?: number;
  parentId?: string;
  parentStep?: number;
  /** shared by runs started together from one prompt */
  raceId?: string;
  baseline?: string; // snapshot id at the start
  tree?: string; // snapshot id now
  sessionId?: string;
  step: number; // last step number used
  limitUsd?: number;
  limitTokens?: number;
  /** globs the run may change without asking; empty = whole project */
  scope: string[];
  readOnly: boolean;
  /** calls pass without the questions Blackwall would ask by itself */
  turbo?: boolean;
  autoFix: number; // how many times failing checks are sent back to the agent
  /** for this run instead of what the engine is set to */
  model?: string;
  effort?: EngineConfig['effort'];
  /** the agent goes on until it says this is met; the checks still decide what is proven */
  goal?: string;
  /** how the agent should write, one of OUTPUT_STYLES */
  style?: string;
  createdAt: number;
  endedAt?: number;
}

export type EventType =
  | 'prompt' // {text, source: 'you'|'checks'|'rules'|'review'|'handover'|'goal'|'plugin'}
  | 'text' // {text}
  | 'thinking' // {text}
  | 'tool' // {callId, name, label, effect, segments, paths, input}
  | 'gate' // {callId, verdict: 'allow'|'deny'|'late', reason, ruleId?, by: 'rule'|'you'|'default'|'plugin'}; 'late' = it ran before it could be stopped
  | 'tool_result' // {callId, ok, output, handle?, durationMs}
  | 'snapshot' // {tree, before, changes: Change[], by: 'agent'|'outside'|'undo'|'return'|'checks', doubt?: string[]} doubt: paths someone else may have changed too
  | 'decision' // {text, rejected?}
  | 'violation' // {ruleId, rule, path, line, text}
  | 'question' // {askId, kind: 'gate'|'question', text, options?, judgement?, label?}
  | 'answer' // {askId, text}
  | 'receipt' // Receipt
  | 'tamper' // {findings: Tamper[]}
  | 'state' // {state, reason}
  | 'undo' // {toStep, restored: string[], skipped: {path, reason}[]}
  | 'handover' // {from, to, brief}
  | 'compact' // {reason, brief}
  | 'note' // {level, text}
  | 'sent' // {system, prompt} what Blackwall handed the engine for one turn, hidden in the transcript
  | 'wire' // {message} provider message, hidden in the transcript
  | 'wire_reset'; // {reason}

export interface TraceEvent<T = any> {
  seq: number;
  runId: string;
  at: number;
  step: number;
  type: EventType;
  data: T;
}

export interface LedgerRow extends ModelCall {
  id: number;
  runId: string;
  engineId: string;
  step: number;
  at: number;
}

export interface Spend {
  usd: number;
  tokens: number; // input + cacheRead + cacheWrite + output
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  calls: number;
  /** true when some calls had no price, so `usd` is a lower bound */
  partial: boolean;
}

/** src/store.ts: `export function openStore(dir: string): Store` */
export interface Store {
  project(root: string): Project; // get or create, by real path, case-insensitive on Windows
  projects(): Project[];
  projectById(id: string): Project | undefined;
  createRun(r: Omit<Run, 'id' | 'createdAt' | 'step' | 'state' | 'stateReason'>): Run; // state 'queued'
  updateRun(id: string, patch: Partial<Omit<Run, 'id'>>): Run;
  run(id: string): Run | undefined;
  runs(opts?: { projectId?: string; raceId?: string; limit?: number }): Run[]; // newest first
  append(runId: string, step: number, type: EventType, data: unknown): TraceEvent;
  /** ascending seq. `after`/`before` are exclusive. With `last`, the newest `last` matching rows, still ascending. */
  events(runId: string, opts?: { after?: number; before?: number; types?: EventType[]; limit?: number; last?: number }): TraceEvent[];
  search(runId: string, query: string, limit?: number): TraceEvent[]; // full text, never throws on odd input
  addCall(runId: string, engineId: string, step: number, call: ModelCall): LedgerRow;
  calls(runId: string): LedgerRow[];
  spend(opts: { runId?: string; projectId?: string; since?: number }): Spend;
  callsSince(at: number): LedgerRow[]; // of all runs, oldest first
  putText(text: string): string; // content-addressed file, returns a handle "out-<hash12>"
  getText(handle: string): string | undefined;
  grants(projectId: string): (Grant & { id: number; at: number })[];
  addGrant(projectId: string, g: Grant): void;
  removeGrant(id: number): void;
  seen(runId: string): Set<string>; // hunk ids the person opened
  markSeen(runId: string, hunkId: string): void;
  close(): void;
}

// ---------- snapshots, diffs, cells ----------

export interface FileEntry {
  hash: string; // sha256 of raw bytes
  size: number;
  mtimeMs: number;
}

export interface Manifest {
  files: Record<string, FileEntry>; // key: project-relative path, forward slashes
  /** files that exist but are not stored, so undo cannot restore them */
  uncovered: { path: string; reason: string }[];
}

export interface Change {
  path: string;
  kind: 'add' | 'modify' | 'delete';
  before?: string; // blob hash
  after?: string;
}

export interface RestoreItem {
  path: string;
  action: 'write' | 'delete';
  hash?: string; // blob to write
  /** the file on disk is not what the run left there, so someone changed it since */
  conflict: boolean;
  /** set with conflict: what to tell the person */
  why?: string;
}

/** src/snapshot.ts: `export function openSnapshots(dir: string): Snapshots` */
export interface Snapshots {
  /** id is a hash of path+content, so the same tree always has the same id */
  take(root: string): Promise<{ id: string; manifest: Manifest }>;
  load(id: string): Manifest;
  diff(from: string, to: string): Change[]; // sorted by path
  read(hash: string): Buffer;
  /** store loose content (used by bring-back merges) */
  put(content: Buffer): string;
  /** how to bring `changes` back to their `before` state; conflict = disk hash differs from `after` */
  planRestore(root: string, changes: Change[]): Promise<RestoreItem[]>;
  /** applies items; conflicting ones only if their path is in `force`. Atomic per file. */
  restore(root: string, items: RestoreItem[], force?: string[]): Promise<{ restored: string[]; skipped: { path: string; reason: string }[] }>;
  /** write a whole snapshot to an empty folder; dependency folders of `linkFrom` are linked, not copied */
  materialize(id: string, dest: string, linkFrom?: string): Promise<void>;
  /** remove a materialized folder; unlinks dependency links first and never follows them */
  discard(dest: string): Promise<void>;
  prune(keep: Set<string>): Promise<{ freedBytes: number }>;
  diskUsage(): Promise<number>;
}

export interface Hunk {
  id: string; // stable hash of path + changed lines
  path: string;
  kind: Change['kind'];
  oldStart: number; // 1-based
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: { t: ' ' | '+' | '-'; s: string }[]; // s without line ending
}

/** src/diff.ts
 *  export function hunksFor(change: Change, before: Buffer | undefined, after: Buffer | undefined, context?: number): Hunk[]   // [] for binary
 *  export function isBinary(b: Buffer): boolean
 *  export function reverseHunk(current: string, hunk: Hunk): string | undefined      // undefined when it no longer applies; keeps CRLF
 *  export function merge3(base: string, ours: string, theirs: string): { text: string; conflicts: number }  // text has no markers when conflicts = 0
 *  export function unified(hunks: Hunk[]): string
 *
 *  src/cell.ts
 *  export async function planReturn(snap: Snapshots, baseline: string, cellTree: string, projectTree: string): Promise<ReturnItem[]>
 *  export async function applyReturn(snap: Snapshots, projectRoot: string, items: ReturnItem[]): Promise<string[]>   // refuses (throws) if any item conflicts
 */
export interface ReturnItem {
  path: string;
  action: 'write' | 'delete';
  hash?: string;
  how: 'clean' | 'merged' | 'conflict';
}

// ---------- rules, privacy, proof, review ----------

/** blackwall.json in the project root */
export interface ProjectConfig {
  checks?: CheckSpec[];
  rules?: RuleSpec[];
  /** globs; changing them always asks */
  protected?: string[];
  hosts?: HostScope;
}

/** Which computers may be reached. "*.example.com" means its subdomains. */
export interface HostScope {
  in?: string[];
  out?: string[];
}

export interface CheckSpec {
  name: string;
  command: string;
  timeoutSec?: number; // default 600
}

/** A rule as written. A bare string is compiled by `compileRules`; an object is explicit. */
export type RuleSpec =
  | string
  | { rule: string; lock: Lock };

export type Lock =
  | { kind: 'path'; globs: string[]; verdict: 'ask' | 'deny' } // changing a matching file
  | { kind: 'command'; pattern: string; verdict: 'ask' | 'deny' } // regex on a shell segment
  | { kind: 'line'; pattern: string; globs?: string[] }; // regex on an added line; returned to the agent

export interface Rule {
  id: string; // stable hash of the text
  text: string;
  lock?: Lock; // absent = advice only
}

export interface Receipt {
  name: string;
  command: string;
  exitCode: number | null; // null = could not run or timed out
  ok: boolean;
  /** neither passed nor failed: the check gave no answer */
  notRun?: 'timed out' | 'could not start' | 'refused';
  durationMs: number;
  tree: string; // snapshot id the check ran on
  treeAfter: string; // snapshot id when it finished; differs if the check changed files
  handle: string; // full output
  tail: string; // last lines
  at: number;
}

export interface Tamper {
  path: string;
  line?: number;
  kind: 'test-deleted' | 'assertion-removed' | 'skip-added' | 'check-changed' | 'threshold-changed';
  text: string;
}

export interface ReviewHunk extends Hunk {
  risk: number; // 0..100
  tags: string[]; // plain words, e.g. "weakened test", "deletes code", "touches auth"
  noise: boolean; // lockfiles, generated files, whitespace-only: folded
  step?: number; // step that last produced it
  seen: boolean;
}

// ---------- server and page ----------

/** One question waiting for the person. */
export interface Ask {
  askId: string;
  runId: string;
  /** the call a gate question is about */
  callId?: string;
  kind: 'gate' | 'question';
  text: string;
  label?: string;
  options?: string[];
  judgement?: Judgement;
  at: number;
}

/** Answer to an Ask. For a gate: allow/deny plus how long it holds. */
export interface AskAnswer {
  allow?: boolean;
  hold?: 'once' | 'run' | 'project';
  text?: string;
}
