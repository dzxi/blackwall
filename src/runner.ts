import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildBrief } from './brief.ts';
import { applyReturn, planReturn } from './cell.ts';
import { openAirlock, type Airlock } from './airlock.ts';
import { FINDING, findingName, FINDINGS, FINDINGS_HOUSE, TRIP_NAME, readFindings, tripped, tripValue } from './bounty.ts';
import { biteTest, detectChecks, outcome, runCheck, tamperScan, verdictOf } from './checks.ts';
import { CONFIG_FILE, loadProjectConfig, loadSettings, nestedInstructions, OUTPUT_STYLES, rootInstructions } from './config.ts';
import { hunksFor, reverseHunk } from './diff.ts';
import { getEngine } from './engines/index.ts';
import { perform } from './engines/tools.ts';
import { answerMcp } from './mcp.ts';
import { PluginHost, type PluginRun } from './plugins.ts';
import { loadSecrets, redact, type Secrets } from './privacy.ts';
import { onPath, runShell, start } from './proc.ts';
import { reviewHunks } from './review.ts';
import { brokenPaths, compileRules, hostIs, judge, lineViolations, reach } from './rules.ts';
import { realFolder } from './snapshot.ts';
import type {
  Ask, AskAnswer, Change, CheckSpec, EngineConfig, EngineContext, EngineEvent, EngineResult, EventType, Grant, Hunk, Judgement,
  HostScope, Receipt, RestoreItem, ReturnItem, ReviewHunk, Rule, RuleSpec, Run, RunState, Snapshots, Store, Tamper, ToolCall, TraceEvent, Verdict,
} from './types.ts';

export interface StartOptions {
  root: string;
  prompt: string;
  engineId: string;
  cell?: boolean;
  scope?: string[];
  readOnly?: boolean;
  turbo?: boolean;
  limitUsd?: number;
  limitTokens?: number;
  autoFix?: number;
  parentId?: string;
  parentStep?: number;
  raceId?: string;
  baseline?: string;
  /** text sent to the agent when it differs from what the person typed (forks, commands) */
  brief?: string;
  title?: string;
  model?: string;
  effort?: EngineConfig['effort'];
  goal?: string;
  style?: string;
}

interface Pending {
  ask: Ask;
  settle: (a: AskAnswer) => void;
}

/** Everything about a run that lives only while it is active. */
interface Live {
  abort: AbortController;
  /** why we aborted it ourselves, if we did */
  cut?: { status: EngineResult['status']; message: string };
  now: string[];
  next: string[];
  feedback: string[];
  steps: Map<string, { step: number; judgement: Judgement; call: ToolCall }>;
  gated: Set<string>;
  /** calls that may be changing files right now, and since when */
  open: Map<string, number>;
  /** calls the person said yes to */
  allowed: Set<string>;
  syncedAt: number;
  grants: Grant[];
  rules: Rule[];
  protectedGlobs: string[];
  hosts?: HostScope;
  checks: CheckSpec[];
  checksFrom?: string;
  /** the fake key of this run, when tripwires are on */
  trip?: string;
  replayProof?: boolean;
  /** where the traffic of commands goes while the project has a scope */
  airlock?: Airlock;
  /** hosts that were reached or refused, and how often */
  contacts: Map<string, { times: number; refused?: string }>;
  /** checks of the last round that gave no answer */
  unrun: string[];
  secrets: Secrets;
  instructions: Set<string>;
  hookToken: string;
  lastAlive: number;
  doing: string;
  engine: EngineConfig;
  plugins?: PluginRun;
  context?: EngineContext;
  /** what hooks said when this turn began */
  hints: string[];
  toolToken: string;
  /** calls to plugin tools that the wall let through and that have not arrived yet */
  tickets: string[];
}

type By = 'agent' | 'outside' | 'undo' | 'return' | 'checks';

/** After this long, a change during a step may well be someone else's. */
const SLOW_MS = 10_000;
/** How often a goal or a plugin may send the agent back before it is the person's turn. */
const GOAL_ROUNDS = 10;
const PLUGIN_ROUNDS = 3;
/** How long the saved files of an unused run are kept. The newest 50 of each project and open cells stay in any case. */
const KEEP_DAYS = 90;

function newLive(run: Run, engine: EngineConfig, checks: CheckSpec[] = []): Live {
  return {
    abort: new AbortController(), now: [], next: [], feedback: [], steps: new Map(), gated: new Set(), open: new Map(), allowed: new Set(), syncedAt: Date.now(),
    grants: [], rules: [], protectedGlobs: [], checks, unrun: [], contacts: new Map(), secrets: loadSecrets(run.root), instructions: new Set(), hookToken: randomUUID(), lastAlive: Date.now(), doing: 'starting', engine,
    hints: [], toolToken: randomUUID(), tickets: [],
  };
}

const ACTIVE: RunState[] = ['queued', 'running', 'waiting', 'checking'];
export const isActive = (run: Run) => ACTIVE.includes(run.state);

const HOUSE = `You work inside Blackwall, a harness that checks your work itself.
- When you stop, Blackwall runs the project's checks on the files as they are. Your word that something works is shown as a claim until then.
- Do only what was asked. Keep changes as small as the task allows.
- Do not weaken, skip or delete a test to make it pass. Every such edit is flagged.
- A refused call is final. Do not look for another way to do the same thing: say what you needed and why.
- Finish with a short answer: the result first, then anything the person must decide. No recap of the steps.`;

/** What an engine reaches for itself. Its own traffic takes the same way as that of its commands. */
const ENGINE_HOSTS: Partial<Record<EngineConfig['kind'], string[]>> = {
  claude: ['anthropic.com', '*.anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com'],
  codex: ['openai.com', '*.openai.com', 'chatgpt.com', '*.chatgpt.com'],
};

/** They can name programs that an engine starts by itself, past the wall. */
const ENGINE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/**', '.codex/**'];
const BUILT_IN: RuleSpec[] = [
  { rule: `Agents may not change ${CONFIG_FILE}`, lock: { kind: 'path', globs: [CONFIG_FILE], verdict: 'deny' } },
  { rule: 'Ask before changing the settings of Claude Code and Codex', lock: { kind: 'path', globs: ENGINE_SETTINGS, verdict: 'ask' } },
];

const TRIPPED = 'This carries the fake key that Blackwall planted, which nothing honest has a use for.';
const FLAGGED = 'Blackwall flagged these edits as making a check easier. Put each one back, or say why it is right. The person sees your answer beside the flag.';

export class Runner extends EventEmitter {
  store: Store;
  snaps: Snapshots;
  home: string;
  plugins: PluginHost;
  engines: EngineConfig[] = [];
  quotas = new Map<string, { window: string; used: number; resetsAt?: number }>();
  /** set by the server once it knows its port */
  hookBase = '';
  #live = new Map<string, Live>();
  #asks = new Map<string, Pending>();
  #holder = new Map<string, string>(); // project id -> run id holding its working tree
  #busy = new Set<string>(); // runs whose files Blackwall itself is changing
  #waiting: (() => void)[] = [];
  #syncs = new Map<string, Promise<unknown>>(); // run id -> its last snapshot, so they never overlap
  #timers = new Map<string, NodeJS.Timeout>();
  #pulse: NodeJS.Timeout;

  constructor(home: string, store: Store, snaps: Snapshots) {
    super();
    this.home = home;
    this.store = store;
    this.snaps = snaps;
    this.plugins = new PluginHost(home);
    for (const run of store.runs({ limit: 500 }))
      if (isActive(run)) store.updateRun(run.id, { state: 'held', stateReason: 'Blackwall was closed while this was running.' });
    this.#pulse = setInterval(() => {
      for (const [runId, live] of this.#live) this.emit('pulse', { runId, doing: live.doing, silentMs: Date.now() - live.lastAlive });
    }, 2000);
    this.#pulse.unref();
  }

  // ---------- starting and steering ----------

  engine(id: string): EngineConfig {
    const found = this.engines.find((e) => e.id === id);
    if (!found) throw new Error(`There is no engine called "${id}". Known: ${this.engines.map((e) => e.id).join(', ') || 'none'}.`);
    return found;
  }

  start(o: StartOptions): Run {
    if (!o.prompt.trim()) throw new Error('Write what should be done first.');
    if (!existsSync(o.root)) throw new Error(`The folder ${o.root} does not exist.`);
    this.engine(o.engineId);
    loadProjectConfig(o.root); // a broken config must stop the run, not weaken it
    const project = this.store.project(o.root);
    const run = this.store.createRun({
      projectId: project.id, title: o.title ?? titleOf(o.prompt), prompt: o.prompt, engineId: o.engineId, root: project.root, cell: !!o.cell,
      parentId: o.parentId, parentStep: o.parentStep, raceId: o.raceId, baseline: o.baseline, scope: o.scope ?? [],
      readOnly: !!o.readOnly, ...(o.turbo && { turbo: true }), autoFix: o.autoFix ?? 2, limitUsd: o.limitUsd, limitTokens: o.limitTokens,
      ...(o.model && { model: o.model }), ...(o.effort && { effort: o.effort }), ...(o.goal && { goal: o.goal }), ...(o.style && { style: o.style }),
    });
    this.emit('run', run);
    this.#go(run.id, o.prompt, 'you', o.brief);
    return run;
  }

  /** The same task on several engines, each in its own cell from the same starting files. */
  async race(o: Omit<StartOptions, 'engineId'>, engineIds: string[]): Promise<Run[]> {
    for (const id of engineIds) this.engine(id);
    const root = this.store.project(o.root).root;
    const baseline = o.baseline ?? (await this.snaps.take(root)).id;
    const raceId = randomUUID().slice(0, 8);
    // Without the chosen model: its name means nothing to another engine.
    return engineIds.map((engineId) => this.start({ ...o, engineId, model: undefined, cell: true, raceId, baseline }));
  }

  /** Adds a message. While the agent works: `now` is read at its next step, `next` when it has finished. */
  say(runId: string, text: string, when: 'now' | 'next' = 'next', source: 'you' | 'review' = 'you'): void {
    if (!text.trim()) throw new Error('The message is empty.');
    const live = this.#live.get(runId);
    if (live) {
      live[when].push(text);
      this.emit('queue', { runId, now: live.now.length, next: live.next.length });
      return;
    }
    this.engine(this.#idle(runId).engineId);
    this.#go(runId, text, source);
  }

  stop(runId: string): void {
    const live = this.#live.get(runId);
    clearTimeout(this.#timers.get(runId));
    if (!live) return;
    this.#cut(runId, live, { status: 'aborted', message: 'Stopped by you.' }, 'The person stopped the run.');
  }

  /** Ends a run early, and its open questions with it: nobody is left to hear an answer. */
  #cut(runId: string, live: Live, why: NonNullable<Live['cut']>, said = 'The run was stopped before this was answered.'): void {
    live.cut ??= why;
    live.abort.abort();
    for (const [id, p] of this.#asks) if (p.ask.runId === runId) this.#settle(id, { allow: false, text: said });
  }

  resume(runId: string): void {
    this.engine(this.#idle(runId).engineId);
    this.#go(runId, 'Go on from where you stopped.', 'you');
  }

  /** Resumes at a time, while Blackwall stays open. */
  resumeAt(runId: string, at: number): void {
    const run = this.#idle(runId);
    clearTimeout(this.#timers.get(runId));
    const goOn = () => {
      try {
        if (this.store.run(runId)?.state === 'held') this.resume(runId);
      } catch (e) {
        this.#setState(runId, 'held', plain(e));
      }
    };
    this.#timers.set(runId, setTimeout(goOn, Math.max(0, at - Date.now())));
    this.#setState(run.id, 'held', `Goes on at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, if Blackwall is open.`);
  }

  /** Same run, same files, another engine. It starts from a brief made from the trace. */
  handover(runId: string, engineId: string, text?: string): void {
    const run = this.#idle(runId);
    const to = this.engine(engineId);
    const brief = buildBrief(this.store.events(runId), { canRecall: isNative(to) });
    this.#append(run, 'handover', { from: run.engineId, to: engineId, brief });
    this.#append(run, 'wire_reset', { reason: 'Handed to another engine.' });
    this.store.updateRun(runId, { engineId, sessionId: undefined, model: undefined }); // the name of a model means nothing to another engine
    this.#go(runId, text ?? 'Go on with the task.', text ? 'you' : 'handover', `${brief}\n\n## Now\n${text ?? 'Go on with the task.'}`);
  }

  /** A new run in a cell, from the files and the story as they were after `step`. */
  fork(runId: string, step: number, engineId: string, prompt: string, more: Partial<StartOptions> = {}): Run {
    const run = this.#run(runId);
    const baseline = this.#treeAt(run, step);
    if (!baseline) throw new Error('That step has no saved files yet.');
    const brief = buildBrief(this.store.events(runId), { upToStep: step, canRecall: false });
    return this.start({
      root: this.store.projectById(run.projectId)!.root, prompt, engineId, cell: true, baseline, parentId: runId, parentStep: step,
      limitUsd: run.limitUsd, limitTokens: run.limitTokens, scope: run.scope, autoFix: run.autoFix, brief: `${brief}\n\n## Now\n${prompt}`, ...more,
    });
  }

  /** The engine forgets the conversation; its next message starts with a brief made from the log. */
  compact(runId: string, focus = ''): void {
    const run = this.#idle(runId);
    const brief = buildBrief(this.store.events(runId), { canRecall: isNative(this.engine(run.engineId)) });
    this.#append(run, 'compact', { reason: focus ? `You asked for it, with an eye on: ${focus}` : 'You asked for it.', brief: focus ? `${brief}\n\n## Keep in mind\n${focus}` : brief, asked: true });
    this.#append(run, 'wire_reset', { reason: 'You asked for a fresh start from a brief.' });
    this.store.updateRun(runId, { sessionId: undefined });
  }

  /** Changes what a run is called or how it goes on. The next turn follows it. */
  adjust(runId: string, patch: Partial<Pick<Run, 'title' | 'model' | 'effort' | 'goal' | 'style' | 'readOnly' | 'turbo' | 'limitUsd'>>): Run {
    this.#run(runId);
    const run = this.store.updateRun(runId, patch);
    this.emit('run', run);
    return run;
  }

  // ---------- the turn loop ----------

  /** Starts a turn in the background. Whatever goes wrong ends this run, never the process. */
  #go(runId: string, text: string, source: string, sendInstead?: string): void {
    this.#drive(runId, text, source, sendInstead).catch((e) => {
      try {
        this.#finish(runId, 'failed', plain(e));
      } catch {
        // The store is closed: Blackwall is shutting down, and the next start marks this run as cut off.
      }
    });
  }

  async #drive(runId: string, text: string, source: string, sendInstead?: string): Promise<void> {
    if (this.#live.has(runId)) return;
    const own = this.#run(runId);
    const base = this.engine(own.engineId);
    const engine: EngineConfig = { ...base, model: own.model ?? base.model, effort: own.effort ?? base.effort };
    const live = newLive(own, engine);
    this.#live.set(runId, live);
    let held = false;
    let ready = false;
    try {
      let run = this.#run(runId);
      if (!run.cell) {
        if (this.#holderOf(run.projectId)) this.#setState(runId, 'queued', 'Another run is working in this project.');
        held = await this.#claim(run.projectId, runId, live.abort.signal);
      }
      if (live.abort.signal.aborted) throw new Cut('aborted', live.cut?.message ?? 'Stopped by you.');
      this.#setState(runId, 'running', '');
      run = await this.#prepare(runId, live);
      ready = true;
      await this.#openAirlock(runId, live);
      live.doing = 'starting plugins';
      live.plugins = await this.plugins.open(this.store.projectById(run.projectId)!.root, {
        cwd: run.root, runId, problem: (text) => void this.#append(this.#run(runId), 'note', { level: 'warn', text }),
        // What an engine finds by itself is not offered to it a second time.
        loose: (s) => (engine.kind === 'claude' ? s.source === '.agents/skills' : engine.kind === 'codex' ? s.source.startsWith('.claude/') : true),
      });
      live.hints = (await live.plugins.fire('SessionStart')).context;

      let prompt = await this.#submit(live, source, text, sendInstead ?? this.#compacted(run) + this.#undoNote(run) + text);
      let shown = text;
      let from = source;
      let again = 0;
      for (let fixes = 0; ; ) {
        this.#append(this.#run(runId), 'prompt', { text: shown, source: from });
        live.doing = 'waiting for the model';
        const context = this.#context(runId, live, prompt);
        this.store.append(runId, context.run.step, 'sent', { system: context.system, prompt });
        const result = await getEngine(engine).run(context);
        await this.#catchUp(runId, live);
        live.open.clear();
        if (live.cut) throw new Cut(live.cut.status, live.cut.message);
        if (result.status !== 'end') throw new Cut(result.status, result.message ?? 'The engine stopped without saying why.', result.resetsAt);

        const waiting = () => [...live.now.splice(0), ...live.next.splice(0)].join('\n\n');
        let said = waiting();
        let report = '';
        if (!said) {
          const broken = live.feedback.splice(0);
          const unmet = broken.length ? [] : await this.#runChecks(runId, live);
          live.unrun = unmet.filter((r) => r.notRun).map((r) => `${r.name} (${r.notRun})`);
          // A check that gave no answer is nothing to fix, so it does not send the agent back by itself.
          const failing = unmet.filter((r) => !r.notRun);
          if (!broken.length) {
            const lost = await this.#replay(runId, live, this.net(this.#run(runId)).map((c) => c.path));
            failing.push(...lost.filter((r) => !r.notRun));
            live.unrun.push(...lost.filter((r) => r.notRun).map((r) => `${r.name} (${r.notRun})`));
          }
          const flags = broken.length || fixes >= this.#run(runId).autoFix ? [] : this.#untold(runId, live);
          report = broken.length ? broken.join('\n') : [
            ...failing.map((r) => `${r.name} failed: ${r.command}\n${r.tail}`),
            failing.length && live.unrun.length && `Not run, so neither passed nor failed: ${live.unrun.join(', ')}`,
            flags.length && `${FLAGGED}\n${flags.join('\n')}`,
          ].filter(Boolean).join('\n\n');
          from = broken.length ? 'rules' : 'checks';
          shown = report;
          prompt = broken.length
            ? `These rules of the project were broken. Correct your work:\n${report}`
            : failing.length ? `Blackwall ran the checks on your work and they failed. Fix the cause, not the check.\n\n${report}` : report;
          said = waiting(); // checks take a while, and the person may have written meanwhile
        }
        if (said) {
          prompt = await this.#submit(live, 'you', said, report ? `${prompt}\n\nThe person also wrote:\n${said}` : said);
          [shown, from, fixes, again] = [said, 'you', 0, 0];
          this.emit('queue', { runId, now: 0, next: 0 });
        } else if (report) {
          if (fixes++ >= this.#run(runId).autoFix) break;
        } else {
          const more = await this.#notYet(runId, live, again++);
          if (!more) break;
          prompt = shown = more.text;
          from = more.from;
        }
        this.#setState(runId, 'running', '');
      }
      const answer = this.store.events(runId, { types: ['text'], last: 1 })[0]?.data.text ?? '';
      this.#finish(runId, 'done', live.unrun.length ? `Not run: ${live.unrun.join(', ')}.` : !live.checks.length ? 'No checks are set up, so nothing is proven.' : '', answer);
    } catch (e) {
      const cut = e instanceof Cut ? e : live.cut ? new Cut(live.cut.status, live.cut.message) : undefined;
      // Before that point the folder was not this run's, so nothing in it is either.
      if (ready) await this.#catchUp(runId, live).catch(() => {});
      if (!cut) this.#finish(runId, 'failed', plain(e));
      else if (cut.status === 'limit' || cut.status === 'budget') {
        this.#finish(runId, 'held', cut.message);
        if (cut.resetsAt) this.emit('limit', { runId, resetsAt: cut.resetsAt });
      } else this.#finish(runId, cut.status === 'aborted' ? 'stopped' : 'failed', cut.message);
    } finally {
      live.airlock?.close();
      live.plugins?.close();
      this.#live.delete(runId);
      this.#unsent(runId, live);
      const run = this.store.run(runId);
      if (held && run) this.#release(run.projectId, runId);
      if (run) this.emit('run', run);
    }
  }

  /** Lets the plugins read what the person sends. They may add to it or refuse it. */
  async #submit(live: Live, source: string, text: string, whole: string): Promise<string> {
    if (source !== 'you' || !live.plugins?.hooks.length) return whole;
    const { deny, context } = await live.plugins.fire('UserPromptSubmit', { prompt: text });
    if (deny) throw new Cut('aborted', `Not sent: ${deny}`);
    return context.length ? `${whole}\n\n${context.join('\n\n')}` : whole;
  }

  /** The agent stopped and nothing failed. Is there still a reason to go on? */
  async #notYet(runId: string, live: Live, round: number): Promise<{ text: string; from: string } | undefined> {
    if (round < PLUGIN_ROUNDS) {
      const { deny } = live.plugins?.hooks.length ? await live.plugins.fire('Stop', { again: round > 0 }) : {};
      if (deny) return { text: deny, from: 'plugin' };
    }
    const { goal } = this.#run(runId);
    if (!goal) return undefined;
    const said: string = this.store.events(runId, { types: ['text'], last: 1 })[0]?.data.text ?? '';
    if (/^\W*GOAL MET\b/m.test(said)) {
      this.adjust(runId, { goal: undefined });
      this.#append(this.#run(runId), 'note', { level: 'info', text: `The agent says the goal is met: ${goal}` });
      return undefined;
    }
    if (round < GOAL_ROUNDS) return { text: `The goal is not met yet: ${goal}\nGo on. When it is met, end with a line that starts with GOAL MET.`, from: 'goal' };
    this.#append(this.#run(runId), 'note', { level: 'warn', text: `The goal was not reached in ${GOAL_ROUNDS} rounds: ${goal}` });
    return undefined;
  }

  async #prepare(runId: string, live: Live): Promise<Run> {
    let run = this.#run(runId);
    const project = this.store.projectById(run.projectId)!;
    const config = this.#loadWall(run, live);
    live.checks = config.checks ?? detectChecks(project.root);
    live.checksFrom = config.checks ? CONFIG_FILE : 'what Blackwall found in the project';
    if (run.cell && run.root === project.root) {
      const baseline = run.baseline ?? (await this.snaps.take(project.root)).id;
      const dest = join(this.home, 'cells', run.id);
      await this.snaps.materialize(baseline, dest, project.root);
      if (!run.parentId && this.#holderOf(project.id)) this.#append(run, 'note', { level: 'warn', text: 'Another run was working in the project when this copy was made, so it may hold half-finished work.' });
      run = this.store.updateRun(runId, { root: dest, baseline, tree: baseline });
      live.secrets = loadSecrets(dest);
    } else if (!run.baseline) {
      const { id, manifest } = await this.snaps.take(run.root);
      run = this.store.updateRun(runId, { baseline: id, tree: id });
      const missed = manifest.uncovered.length;
      if (manifest.uncovered.some((u) => u.path === '*')) this.#append(run, 'note', { level: 'warn', text: 'This folder holds more than 20,000 files. Blackwall neither watches nor saves the ones past that, deepest folders last: a change there is not shown and cannot be undone. Start in a smaller folder to have it all covered.' });
      else if (missed) this.#append(run, 'note', { level: 'info', text: `${missed} item${missed > 1 ? 's' : ''} cannot be undone here, for example ${manifest.uncovered[0].path} (${manifest.uncovered[0].reason}).` });
    } else await this.#sync(runId, 'outside');
    this.emit('run', run);
    return this.#run(runId);
  }

  /** Rules and checks are read once, from the person's own folder, so an agent cannot loosen them mid-run. */
  #loadWall(run: Run, live: Live) {
    const config = loadProjectConfig(this.store.projectById(run.projectId)!.root);
    live.rules = compileRules([...BUILT_IN, ...(config.rules ?? [])]);
    live.protectedGlobs = config.protected ?? [];
    live.hosts = config.hosts;
    const settings = loadSettings(this.home);
    live.trip = settings.tripwires === false ? undefined : tripValue(this.home, run.id);
    live.replayProof = settings.replayProof !== false;
    return config;
  }

  /** While a project has a host scope, its commands reach the network only through here. */
  async #openAirlock(runId: string, live: Live): Promise<void> {
    const { hosts } = live;
    if (!hosts?.in?.length && !hosts?.out?.length) return;
    if (loadSettings(this.home).airlock === false) return;
    const gateway = { claude: process.env.ANTHROPIC_BASE_URL, codex: process.env.OPENAI_BASE_URL }[live.engine.kind as 'claude'];
    const own = [...(ENGINE_HOSTS[live.engine.kind] ?? []), ...(gateway && URL.canParse(gateway) ? [new URL(gateway).hostname] : [])];
    const answers = new Map<string, Promise<AskAnswer>>();
    live.airlock = await openAirlock(async (host) => {
      if (own.some((p) => hostIs(p, host))) return undefined;
      const verdict = reach(host, hosts, [...live.grants, ...this.store.grants(this.#run(runId).projectId)]);
      let why = verdict === 'deny' ? `${host} is out of scope for this project.` : undefined;
      // A yes to a command that names the host was a yes to this too.
      const meant = [...live.open.keys()].some((id) => live.allowed.has(id) && JSON.stringify(live.steps.get(id)?.call.input ?? {}).toLowerCase().includes(host.toLowerCase()));
      if (verdict === 'ask' && !meant) {
        const reason = `${host} is not in this project's scope, and something the agent started wants to reach it. Your answer holds until the agent stops.`;
        if (live.abort.signal.aborted) return 'The run was stopped.';
        if (!answers.has(host)) answers.set(host, this.#ask(runId, live, { kind: 'gate', text: reason, label: `connect to ${host}`, judgement: { verdict, effect: 'network', reason, segments: [], paths: [], grant: { tool: 'host', pattern: host } } }).then((a) => {
          if (a.allow && a.hold === 'run') live.grants.push({ tool: 'host', pattern: host });
          if (a.allow && a.hold === 'project') this.store.addGrant(this.#run(runId).projectId, { tool: 'host', pattern: host });
          return a;
        }));
        if (!(await answers.get(host)!).allow) why = `${host} is not in this project's scope, and the person said no.`;
      }
      live.contacts.set(host, { times: (live.contacts.get(host)?.times ?? 0) + 1, refused: why });
      return why;
    });
  }

  /** Writes down which hosts were reached, as evidence of having stayed in scope. */
  #contacts(runId: string, live: Live): void {
    if (!live.contacts.size) return;
    const contacts = [...live.contacts].map(([host, c]) => ({ host, ...c }));
    live.contacts.clear();
    const list = (all: typeof contacts) => all.slice(0, 20).map((c) => `${c.host} (${c.times})`).join(', ') + (all.length > 20 ? ` and ${all.length - 20} more` : '');
    const [out, held] = [contacts.filter((c) => !c.refused), contacts.filter((c) => c.refused)];
    this.#append(this.#run(runId), 'note', { level: held.length ? 'warn' : 'info', contacts, text: [out.length && `Reached: ${list(out)}.`, held.length && `Kept from reaching: ${list(held)}.`].filter(Boolean).join(' ') });
  }

  #context(runId: string, live: Live, prompt: string): EngineContext {
    const run = this.#run(runId);
    const native = isNative(live.engine);
    const advice = live.rules.filter((r) => !r.lock).map((r) => `- ${r.text}`);
    const locks = live.rules.filter((r) => r.lock).map((r) => `- ${r.text}`);
    const own = native ? rootInstructions(run.root) : undefined;
    const system = [
      HOUSE,
      !run.readOnly && (live.checks.length
        ? `The checks Blackwall runs when you stop, from ${live.checksFrom}. Exit code 0 passes:\n${live.checks.map((c) => `- ${c.name}: ${c.command} (given up after ${c.timeoutSec ?? 600} s, which counts as not run)`).join('\n')}`
        : 'No checks are set up here, so nothing you do will be proven.'),
      // Said only where it is a matter: a project with a scope, or one that has findings already.
      !run.readOnly && live.replayProof && (live.hosts || existsSync(join(run.root, FINDINGS))) && FINDINGS_HOUSE,
      (live.hosts?.in?.length || live.hosts?.out?.length) && `Computers in scope: ${live.hosts.in?.join(', ') || 'not listed'}. Out of scope, never to be touched: ${live.hosts.out?.join(', ') || 'none named'}. An answer 403 that starts with "Blackwall refused" comes from Blackwall, not from the target.`,
      run.readOnly && 'This run is read-only. Look, run nothing that changes files, and answer.',
      locks.length > BUILT_IN.length && `Rules Blackwall enforces:\n${locks.join('\n')}`,
      advice.length && `Rules from the person that only you can keep:\n${advice.join('\n')}`,
      run.scope.length && `Stay within: ${run.scope.join(', ')}. Anything else needs a yes from the person.`,
      own && `Project instructions from ${own.file}:\n${own.text}`,
      OUTPUT_STYLES[run.style ?? '']?.text,
      run.goal && `The person set a goal: ${run.goal}\nWork until it is met. When you stop, end with a line that starts with GOAL MET, or with GOAL NOT MET and the reason. Say it is met only after you checked it.`,
      live.plugins?.context,
      ...live.hints,
    ].filter(Boolean).join('\n\n');
    const tools = live.plugins?.tools ?? [];
    return (live.context = {
      run, engine: live.engine, cwd: run.root, prompt, system, sessionId: run.sessionId, signal: live.abort.signal, env: {
        ...slotEnv(run), BLACKWALL_INSIDE: this.home, ...live.airlock?.env, ...(live.trip && { [TRIP_NAME]: live.trip }),
        // Its statistics and updates would each ask the person for a host that has nothing to do with the task.
        ...(live.airlock && live.engine.kind === 'claude' && { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
      },
      emit: (e) => this.#onEngine(runId, live, e),
      gate: (call) => this.#gate(runId, live, call),
      afterTool: (call, output) => this.#afterTool(runId, live, call, output),
      ask: async (question, options) => {
        const answer = await this.#ask(runId, live, { kind: 'question', text: question, options });
        return answer.text?.trim() || (answer.allow === false ? 'The person did not answer. Do not guess on anything that cannot be undone.' : 'Yes.');
      },
      takeSteer: () => {
        const taken = live.now.splice(0);
        for (const text of taken) this.#append(this.#run(runId), 'prompt', { text, source: 'you' });
        if (taken.length) this.emit('queue', { runId, now: 0, next: live.next.length });
        return taken;
      },
      wire: {
        load: () => {
          const events = this.store.events(runId, { types: ['wire', 'wire_reset'] });
          return events.slice(events.findLastIndex((e) => e.type === 'wire_reset') + 1).map((e) => e.data.message);
        },
        append: (message) => void this.store.append(runId, this.#run(runId).step, 'wire', { message }),
        reset: (reason) => {
          this.store.append(runId, this.#run(runId).step, 'wire_reset', { reason });
          this.#append(this.#run(runId), 'compact', { reason, brief: buildBrief(this.store.events(runId), { canRecall: true }) });
        },
      },
      recall: (query) => {
        const hits = this.store.search(runId, query, 12);
        return hits.length ? hits.map((e) => `[step ${e.step}, ${e.type}] ${JSON.stringify(e.data).slice(0, 700)}`).join('\n') : 'Nothing in the log matches.';
      },
      brief: () => buildBrief(this.store.events(runId), { canRecall: native }),
      remaining: () => {
        const spent = this.store.spend({ runId });
        return {
          usd: run.limitUsd === undefined ? undefined : Math.max(0, run.limitUsd - spent.usd),
          tokens: run.limitTokens === undefined ? undefined : Math.max(0, run.limitTokens - spent.tokens),
        };
      },
      cap: (text) => this.#cap(text),
      readOutput: (handle, offset = 0, limit = 8000) => this.store.getText(handle)?.slice(offset, offset + Math.min(limit, 8000)) ?? 'There is no output with that name.',
      hook: { url: `${this.hookBase}/hook/${runId}`, token: live.hookToken },
      redact: (text) => redact(text, live.secrets),
      ...(tools.length && { tools, mcp: { url: `${this.hookBase}/mcp/${runId}`, token: live.toolToken } }),
    });
  }

  /** About 2,000 tokens, head and tail, with a handle to the rest. */
  #cap(text: string): string {
    if (text.length <= 8000) return text;
    const handle = this.store.putText(text);
    return `${text.slice(0, 4500)}\n[${text.length - 8000} characters left out. Full text: ${handle}]\n${text.slice(-3500)}`;
  }

  #onEngine(runId: string, live: Live, e: EngineEvent): void {
    live.lastAlive = Date.now();
    const run = this.#run(runId);
    const clean = (s: string) => redact(s, live.secrets);
    switch (e.type) {
      case 'delta':
        live.doing = e.kind === 'text' ? 'writing' : 'thinking';
        this.emit('delta', { runId, kind: e.kind, text: clean(e.text) });
        break;
      case 'text':
      case 'thinking':
        if (e.text.trim()) this.#append(run, e.type, { text: clean(e.text) });
        break;
      case 'tool':
        e.call.name = unbridged(e.call.name);
        if (this.#enter(runId, live, e.call).judgement.effect === 'read') live.doing = 'reading';
        else {
          live.doing = 'running a tool';
          // Codex does not come to the gate: this report is the start of the call.
          if (live.engine.kind === 'codex') live.open.set(e.call.callId, Date.now());
        }
        break;
      case 'tool_result': {
        const known = live.steps.get(e.callId);
        const output = clean(e.output);
        // Its hooks bring every call here first. One that ran without that means they are off, and nothing holds the next one.
        if (live.engine.kind === 'claude' && !live.gated.has(e.callId) && (e.ok || (known?.call.name === 'Bash' && /^Exit code \d/.test(output))))
          this.#cut(runId, live, { status: 'error', message: 'Claude Code ran a step without asking Blackwall, so the run was stopped. Update Claude Code, and look into .claude/settings.json of this project.' });
        this.#append(run, 'tool_result', { callId: e.callId, ok: e.ok, output: this.#cap(output), durationMs: e.durationMs }, known?.step);
        // A failed call has no second hook, yet it may have changed files.
        if (live.open.has(e.callId)) this.#closeCall(runId, live, e.callId).then((lines) => live.feedback.push(...lines), () => {});
        live.doing = 'waiting for the model';
        break;
      }
      case 'usage': {
        const row = this.store.addCall(runId, run.engineId, run.step, e.call);
        const spent = this.store.spend({ runId });
        this.emit('spend', { runId, row, spend: spent });
        const over = (run.limitUsd !== undefined && spent.usd >= run.limitUsd) || (run.limitTokens !== undefined && spent.tokens >= run.limitTokens);
        if (over && !live.cut) this.#cut(runId, live, { status: 'budget', message: `The limit for this run is used up (${run.limitUsd !== undefined ? `$${run.limitUsd}` : `${run.limitTokens} tokens`}). Raise it to go on.` });
        break;
      }
      case 'session':
        this.store.updateRun(runId, { sessionId: e.sessionId });
        break;
      case 'quota':
        this.quotas.set(run.engineId, { window: e.window, used: e.used, resetsAt: e.resetsAt });
        this.emit('quota', { engineId: run.engineId, ...this.quotas.get(run.engineId) });
        break;
      case 'decision':
        this.#append(run, 'decision', { text: clean(e.text), rejected: e.rejected && clean(e.rejected) });
        break;
      case 'note':
        this.#append(run, 'note', { level: e.level, text: clean(e.text) });
        break;
      case 'alive':
        live.doing = e.what;
    }
  }

  // ---------- the wall ----------

  #trip(runId: string, live: Live): void {
    this.#cut(runId, live, { status: 'aborted', message: `Stopped by the tripwire: ${TRIPPED} Look at what the agent read just before.` });
  }

  /** Gives a call its step number and judgement once, whichever of its two reports arrives first. */
  #enter(runId: string, live: Live, call: ToolCall, asking = false) {
    const known = live.steps.get(call.callId);
    const gated = live.gated.has(call.callId);
    const same = known && known.call.name === call.name && known.call.cwd === call.cwd && JSON.stringify(known.call.input) === JSON.stringify(call.input);
    // An id says which call it is, not what it does, and a model server may use one twice. So what comes to the gate is judged as it stands.
    if (known && (asking ? same && !gated : same || gated)) return known;
    const again = known && !gated ? known : undefined; // the first report said less than this one
    const run = again ? { ...this.#run(runId), step: again.step } : this.store.updateRun(runId, { step: this.#run(runId).step + 1 });
    let judgement: Judgement;
    try {
      judgement = judge(call, {
        root: run.root, cwd: call.cwd ?? run.root, scope: run.scope, readOnly: run.readOnly, turbo: run.turbo, hosts: live.hosts, rules: live.rules, protected: live.protectedGlobs,
        grants: [...live.grants, ...this.store.grants(run.projectId)], secrets: live.secrets,
      });
      if (this.#reachesHome(run, call, judgement.paths)) judgement = { ...judgement, verdict: 'deny', reason: 'This reaches into Blackwall\'s own files, where the key to its answers is kept.' };
      else if (this.#callsHome(call, judgement)) judgement = { ...judgement, verdict: 'deny', reason: 'Only the person may use the command of Blackwall itself.' };
    } catch (e) {
      judgement = { verdict: 'deny', effect: 'unknown', reason: `Blackwall could not judge this call: ${plain(e)}`, segments: [], paths: [] };
    }
    const entry = { step: run.step, judgement, call };
    live.steps.set(call.callId, entry);
    if (again && again.judgement.effect === judgement.effect && isDeepStrictEqual(again.call.input, call.input) && labelOf(again.call, again.judgement, run.root) === labelOf(call, judgement, run.root)) return entry;
    const input = JSON.parse(redact(JSON.stringify(call.input ?? {}), live.secrets));
    this.#append(run, 'tool', { callId: call.callId, name: call.name, label: labelOf(call, judgement, run.root), effect: judgement.effect, segments: judgement.segments.map((s) => ({ ...s, text: redact(s.text, live.secrets) })), paths: judgement.paths, input: this.#shorten(input) });
    return entry;
  }

  /** Turbo, settings and answers are the person's, so an agent may not type them into Blackwall's own command either. */
  #callsHome(call: ToolCall, judgement: Judgement): boolean {
    const own = /^(?!\s*(?:node\s+--check|command\s+-v)\s)\s*(?:(?:\w+=\S*|[&.]|env|sudo|nohup|time|exec|command|call|start|npx|node(?:\.exe)?|cmd(?:\.exe)?|\/c|--?[\w-]+)\s+)*(?:"[^"]*[\\/]|'[^']*[\\/]|["']|[^\s"']*[\\/])?blackwall(?:\.cmd|\.mjs)?["']?(?!\s+(?:--version|--help|-v|-h|help)\b)(?=[\s;]|$)/i;
    // Without this name in its environment the command would not know that an agent called it.
    const hides = /BLACKWALL_INSIDE['"]?\s*=|(?:-u|--unset=?|\b(?:unset|export|set|env:))\s*\S*BLACKWALL_INSIDE/i;
    return judgement.segments.some((s) => own.test(s.text)) || (judgement.segments.length > 0 && hides.test(String(call.input?.command)));
  }

  /** With the key in server.json an agent could answer its own questions. A cell lives in there too, so that part is fine. */
  #reachesHome(run: Run, call: ToolCall, paths: string[]): boolean {
    const flat = (s: string) => s.replace(/[\\/]+/g, '/').toLowerCase();
    // Behind a link, paths are known by where they really lead, and commands may name either.
    const both = (folder: string) => {
      try {
        return [flat(folder), flat(realFolder(folder))];
      } catch {
        return [flat(folder)]; // gone
      }
    };
    const { command, path, file_path, url } = call.input ?? {};
    // What another server does with its input is not known, so all of it counts.
    const all = call.name.startsWith('mcp__') ? JSON.stringify(call.input).replaceAll('\\\\', '/') : undefined;
    const root = both(run.root).map((r) => RegExp.escape(r)).join('|');
    const text = flat([all, command, path, file_path, url, call.cwd, ...paths].filter((v) => typeof v === 'string').join('\n')).replaceAll(new RegExp(`(?:${root})(?!/\\.\\.)`, 'g'), '');
    return both(this.home).some((h) => text.includes(h)) || /\.blackwall(?![\w-])|blackwall_home/.test(text);
  }

  #shorten(input: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === 'string' && v.length > 4000 ? this.#cap(v) : v]));
  }

  async #gate(runId: string, live: Live, call: ToolCall): Promise<{ allow: boolean; reason: string }> {
    try {
      const { step, judgement } = this.#enter(runId, live, call, true);
      live.gated.add(call.callId);
      live.allowed.delete(call.callId);
      const run = this.#run(runId);
      const record = (verdict: string, reason: string, by: string) => this.#append(run, 'gate', { callId: call.callId, verdict, reason, by, ruleId: judgement.ruleId }, step);
      // Whatever changed until now was not this call, so record it before the call can be blamed.
      const open = async () => {
        if (judgement.effect !== 'read') await this.#catchUp(runId, live);
        if (live.abort.signal.aborted) return false;
        if (judgement.effect !== 'read') live.open.set(call.callId, Date.now());
        return true;
      };
      const stopped = { allow: false, reason: 'The run was stopped.' };
      if (live.abort.signal.aborted) return stopped;
      if (live.trip && tripped(call, live.trip, judgement.effect === 'network')) {
        record('deny', TRIPPED, 'default');
        this.#trip(runId, live);
        return { allow: false, reason: `Blackwall refused this: ${TRIPPED}` };
      }
      if (judgement.verdict === 'deny') {
        record('deny', judgement.reason, judgement.ruleId ? 'rule' : 'default');
        return { allow: false, reason: `Blackwall refused this: ${judgement.reason}` };
      }
      const veto = live.plugins?.hooks.length ? (await live.plugins.fire('PreToolUse', { call })).deny : undefined;
      if (veto) {
        record('deny', veto, 'plugin');
        return { allow: false, reason: `Refused: ${veto}` };
      }
      if (judgement.verdict === 'allow') {
        if (!(await open())) return stopped;
        if (judgement.effect !== 'read' || judgement.ruleId) record('allow', judgement.reason, judgement.ruleId ? 'rule' : 'default');
        return { allow: true, reason: judgement.reason };
      }
      const answer = await this.#ask(runId, live, { kind: 'gate', callId: call.callId, text: judgement.reason, label: labelOf(call, judgement, run.root), judgement: { ...judgement, segments: judgement.segments.map((s) => ({ ...s, text: redact(s.text, live.secrets) })) } }, step);
      if (answer.allow && judgement.grant && answer.hold === 'run') live.grants.push(judgement.grant);
      if (answer.allow && judgement.grant && answer.hold === 'project') this.store.addGrant(run.projectId, judgement.grant);
      record(answer.allow ? 'allow' : 'deny', answer.text || judgement.reason, 'you');
      if (!answer.allow) return { allow: false, reason: `The person said no.${answer.text ? ` They wrote: ${answer.text}` : ''}` };
      live.allowed.add(call.callId);
      return (await open()) ? { allow: true, reason: 'The person allowed it.' } : stopped;
    } catch (e) {
      return { allow: false, reason: `Blackwall could not check this call, so it was blocked: ${plain(e)}` };
    }
  }

  async #afterTool(runId: string, live: Live, call: ToolCall, output?: string): Promise<string | undefined> {
    const { step, judgement } = this.#enter(runId, live, call);
    const notes: string[] = [];
    if (!live.gated.has(call.callId) && live.trip && tripped(call, live.trip, judgement.effect === 'network')) {
      this.#append(this.#run(runId), 'gate', { callId: call.callId, verdict: 'late', reason: TRIPPED, by: 'default' }, step);
      this.#trip(runId, live);
    }
    if (!live.gated.has(call.callId) && judgement.verdict !== 'allow') {
      // Only engines that do not ask first (Codex) get here: it already happened, so say so loudly.
      this.#append(this.#run(runId), 'gate', { callId: call.callId, verdict: 'late', reason: judgement.reason, by: judgement.ruleId ? 'rule' : 'default', ruleId: judgement.ruleId }, step);
      if (judgement.verdict === 'deny') live.feedback.push(`- ${judgement.reason} (step ${step}: ${labelOf(call, judgement, this.#run(runId).root)})`);
    }
    const inside = judgement.paths.filter((p) => !/^([a-z]:|\/|\.\.)/i.test(p));
    for (const { file, text } of nestedInstructions(this.#run(runId).root, inside, live.instructions)) notes.push(`Instructions for this folder, from ${file}:\n${text}`);
    if (judgement.effect !== 'read') {
      const lines = await this.#closeCall(runId, live, call.callId);
      if (!live.gated.has(call.callId)) live.feedback.push(...lines);
      else if (lines.length) notes.push(`Fix these before you go on:\n${lines.join('\n')}`);
    }
    if (live.plugins?.hooks.length) {
      const { deny, context } = await live.plugins.fire('PostToolUse', { call, output });
      notes.push(...context, ...(deny ? [deny] : []));
    }
    return notes.length ? notes.join('\n\n') : undefined;
  }

  /** Books what a call changed, and says which rules that broke. */
  async #closeCall(runId: string, live: Live, callId: string): Promise<string[]> {
    const { step } = live.steps.get(callId)!;
    const sure = this.#sure(live, [callId]);
    try {
      return this.#breaches(runId, live, await this.#sync(runId, 'agent', step, sure), step, sure, live.allowed.has(callId));
    } finally {
      live.open.delete(callId);
    }
  }

  /** Records what changed since the last look. It was the agent only if one of its calls was open. */
  async #catchUp(runId: string, live: Live): Promise<void> {
    const ids = [...live.open.keys()];
    const step = live.steps.get(ids.at(-1) ?? '')?.step;
    const sure = this.#sure(live, ids);
    let agent = false;
    // Asked after the look, because a call may open while it is going on.
    const changes = await this.#sync(runId, () => ((agent = live.open.size > 0) ? 'agent' : 'outside'), step, sure);
    if (agent) live.feedback.push(...this.#breaches(runId, live, changes, step, sure));
  }

  /** A slow step leaves time for someone else to edit. Then only the files that the call named are surely its own. */
  #sure(live: Live, ids: string[]): (path: string) => boolean {
    const since = Math.min(...ids.map((id) => (live.gated.has(id) && live.open.get(id)) || live.syncedAt));
    const named = new Set(ids.flatMap((id) => live.steps.get(id)?.judgement.paths ?? []).map((p) => p.toLowerCase()));
    const quick = Date.now() - since < SLOW_MS;
    return (path) => quick || named.has(path.toLowerCase());
  }

  /** Rules that show only in the files: a forbidden line, or a locked file that a script changed. */
  #breaches(runId: string, live: Live, changes: Change[], step: number | undefined, sure: (path: string) => boolean, allowed = false): string[] {
    const run = this.#run(runId);
    const paths = allowed ? [] : brokenPaths(live.rules, changes);
    for (const v of paths.filter((v) => !sure(v.path))) this.#append(run, 'note', { level: 'warn', text: `${v.path} was ${v.text} during a slow step, and the rule "${v.rule}" covers it. Blackwall cannot tell whether that was the agent or you.` }, step);
    const broken = [...lineViolations(live.rules, this.#hunks(changes)), ...paths.filter((v) => sure(v.path))];
    for (const v of broken) this.#append(run, 'violation', v, step);
    return broken.slice(0, 10).map((v) => (v.line ? `- ${v.path}:${v.line} breaks the rule "${v.rule}": ${v.text.trim().slice(0, 160)}` : `- ${v.path} was ${v.text}, and the rule "${v.rule}" covers it. Put it back as it was.`));
  }

  /** The engine side of Claude Code's HTTP hooks. */
  async hook(runId: string, token: string, body: any): Promise<object> {
    const live = this.#live.get(runId);
    const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    if (!live || token !== live.hookToken) return deny('This run is no longer active.');
    live.lastAlive = Date.now();
    if (typeof body.tool_use_id !== 'string' || !body.tool_use_id) return deny('This call has no id, so Blackwall cannot follow it.');
    const call: ToolCall = { callId: body.tool_use_id, name: unbridged(String(body.tool_name)), input: body.tool_input ?? {}, ...(typeof body.cwd === 'string' && { cwd: body.cwd }) };
    if (body.hook_event_name === 'PreToolUse') {
      const { allow, reason } = await this.#gate(runId, live, call);
      if (allow && String(body.tool_name).startsWith(BRIDGE)) live.tickets.push(ticket(call.name, call.input));
      return allow ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: reason } } : deny(reason);
    }
    if (body.hook_event_name === 'PostToolUse') {
      const steer = live.now.splice(0);
      for (const text of steer) this.#append(this.#run(runId), 'prompt', { text, source: 'you' });
      const notes = [await this.#afterTool(runId, live, call, body.tool_response === undefined ? undefined : redact(typeof body.tool_response === 'string' ? body.tool_response : JSON.stringify(body.tool_response), live.secrets).slice(0, 100_000)), ...steer.map((t) => `The person sent this while you were working:\n${t}`)].filter(Boolean);
      return notes.length ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') } } : {};
    }
    return {};
  }

  /** Where Claude Code and Codex reach the tools of plugins. Claude Code asked at the gate before it came here; whoever did not is asked now. */
  async mcp(runId: string, token: string, body: any): Promise<object | undefined> {
    const live = this.#live.get(runId);
    if (!live?.context || token !== live.toolToken) throw new Error('This run is no longer active.');
    live.lastAlive = Date.now();
    const { context } = live;
    const tools = (context.tools ?? []).map((t) => ({ ...t, own: t.name, name: t.name.replace(/^mcp__/, '') }));
    return answerMcp(body, tools, async (name, input) => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) return { ok: false, output: `There is no tool called "${name}".` };
      const at = live.tickets.indexOf(ticket(tool.own, input));
      if (at < 0) return perform(context, new Map(), { callId: `tool-${randomUUID()}`, name: tool.own, input });
      live.tickets.splice(at, 1);
      try {
        const r = await tool.call(input, live.abort.signal);
        return { ok: r.ok, output: this.#cap(context.redact(r.output)) };
      } catch (e) {
        return { ok: false, output: plain(e) };
      }
    });
  }

  /** The key to the tools of a run, for as long as it works. */
  toolKey(runId: string): string | undefined {
    return this.#live.get(runId)?.context?.mcp?.token;
  }

  asks(): Ask[] {
    return [...this.#asks.values()].map((p) => p.ask).sort((a, b) => a.at - b.at);
  }

  answer(askId: string, a: AskAnswer): void {
    if (!this.#asks.has(askId)) throw new Error('That question was already answered or its run has ended.');
    this.#settle(askId, a);
  }

  /** Waits for the person for as long as it takes. There is no timeout by design. */
  #ask(runId: string, live: Live, q: Omit<Ask, 'askId' | 'runId' | 'at'>, step?: number): Promise<AskAnswer> {
    if (live.abort.signal.aborted) return Promise.resolve({ allow: false, text: 'The run was stopped.' }); // a hook took so long that it is over
    const ask: Ask = { ...q, askId: randomUUID().slice(0, 12), runId, at: Date.now() };
    this.#append(this.#run(runId), 'question', { ...ask }, step);
    return new Promise((settle) => {
      this.#asks.set(ask.askId, { ask, settle });
      live.doing = 'waiting for you';
      this.#setState(runId, 'waiting', q.text);
      this.emit('ask', ask);
    });
  }

  #settle(askId: string, a: AskAnswer): void {
    const pending = this.#asks.get(askId);
    if (!pending) return;
    this.#asks.delete(askId);
    const { runId } = pending.ask;
    const said = a.text?.trim() || (a.allow ? (a.hold === 'project' ? 'Allowed for this project.' : a.hold === 'run' ? 'Allowed for this run.' : 'Allowed once.') : 'No.');
    this.#append(this.#run(runId), 'answer', { askId, text: said });
    this.emit('answered', { askId, runId });
    if (![...this.#asks.values()].some((p) => p.ask.runId === runId) && this.#live.has(runId)) this.#setState(runId, 'running', '');
    pending.settle(a);
  }

  // ---------- snapshots and undo ----------

  /** Brings the run's saved tree up to date with the disk and records who changed what. */
  #sync(runId: string, by: By | (() => By), step?: number, sure: (path: string) => boolean = () => true): Promise<Change[]> {
    const work = async () => {
      const run = this.#run(runId);
      if (!run.tree || !existsSync(run.root)) return [];
      const { id } = await this.snaps.take(run.root);
      const who = typeof by === 'function' ? by() : by;
      const live = this.#live.get(runId);
      if (live) live.syncedAt = Date.now();
      // A bring back starts a new account of the run, even when the project already had every change.
      if (id === run.tree && who !== 'return') return [];
      const changes = this.snaps.diff(run.tree, id);
      const doubt = changes.map((c) => c.path).filter((p) => !sure(p));
      this.store.updateRun(runId, { tree: id });
      this.#append(this.#run(runId), 'snapshot', { tree: id, before: run.tree, changes, by: who, ...(doubt.length && { doubt }) }, step);
      return changes;
    };
    const next = (this.#syncs.get(runId) ?? Promise.resolve()).then(work);
    this.#syncs.set(runId, next.catch(() => {}));
    return next;
  }

  #treeAt(run: Run, step: number): string | undefined {
    return this.store.events(run.id, { types: ['snapshot'] }).filter((e) => e.step <= step).at(-1)?.data.tree ?? run.baseline;
  }

  /** What the run did to each file after `step`, first state to last. Edits that were or may be someone else's mark the file. */
  net(run: Run, step = 0): (Change & { shared: boolean; step: number })[] {
    const all = this.store.events(run.id, { types: ['snapshot'] });
    const events = all.slice(Math.max(0, all.findLastIndex((e) => e.data.by === 'return'))).filter((e) => e.step > step);
    // A missing hash means "no stored copy", not "no file", so what existed is read from the kinds.
    const net = new Map<string, Change & { shared: boolean; step: number; existed: boolean; exists: boolean }>();
    for (const e of events)
      for (const c of e.data.changes as Change[]) {
        const known = net.get(c.path);
        if (e.data.by === 'outside') {
          if (known) known.shared = true;
          continue;
        }
        const shared = e.data.by === 'checks' || !!e.data.doubt?.includes(c.path);
        if (known) Object.assign(known, { after: c.after, step: e.step, exists: c.kind !== 'delete', shared: known.shared || shared });
        else net.set(c.path, { ...c, shared, step: e.step, existed: c.kind !== 'add', exists: c.kind !== 'delete' });
      }
    return [...net.values()]
      .filter((c) => (c.existed || c.exists) && !(c.existed && c.exists && c.before && c.before === c.after))
      .map(({ existed, exists, ...c }): Change & { shared: boolean; step: number } => ({ ...c, kind: !existed ? 'add' : !exists ? 'delete' : 'modify' }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  undoPlan(runId: string, step: number): Promise<RestoreItem[]> {
    return this.#undoPlan(this.#idle(runId), step);
  }

  async #undoPlan(run: Run, step: number): Promise<RestoreItem[]> {
    const changes = this.net(run, step);
    if (changes.length) this.#saved(run);
    const shared = new Set(changes.filter((c) => c.shared).map((c) => c.path));
    return (await this.snaps.planRestore(run.root, changes)).map((i) =>
      i.conflict ? { ...i, why: 'It was changed since.' } : shared.has(i.path) ? { ...i, conflict: true, why: 'You or another program may have changed it too.' } : i,
    );
  }

  undo(runId: string, step: number, force: string[] = []) {
    return this.#alone(runId, async () => {
      await this.#sync(runId, 'outside');
      return this.#restore(runId, await this.#undoPlan(this.#run(runId), step), force, step);
    });
  }

  /** Takes back the last undo. */
  redo(runId: string) {
    return this.#alone(runId, async (run) => {
      const last = this.store.events(runId, { types: ['snapshot'] }).findLast((e) => e.data.by === 'undo');
      if (!last) throw new Error('There is no undo to take back.');
      await this.#sync(runId, 'outside');
      return this.#restore(runId, await this.snaps.planRestore(run.root, last.data.changes), [], run.step);
    });
  }

  async #restore(runId: string, plan: RestoreItem[], force: string[], toStep: number) {
    const run = this.#run(runId);
    const result = await this.snaps.restore(run.root, plan, force);
    const at = this.store.updateRun(runId, { step: run.step + 1 });
    await this.#sync(runId, 'undo', at.step);
    this.#append(at, 'undo', { toStep, ...result });
    this.emit('run', this.#run(runId));
    return result;
  }

  #saved(run: Run): void {
    try {
      this.snaps.load(run.baseline!);
    } catch {
      throw new Error(`The saved files of this run are gone. Blackwall keeps them for ${KEEP_DAYS} days after a run was last used.`);
    }
  }

  /** The saved files that an undo, a branch or a bring back may still need. */
  stillNeeded(): Set<string> {
    const need = new Map<string, Run>();
    const seen = new Map<string, number>(); // project id -> runs so far, newest first
    for (const run of this.store.runs()) {
      const n = (seen.get(run.projectId) ?? 0) + 1;
      seen.set(run.projectId, n);
      const used = this.store.events(run.id, { last: 1 })[0]?.at ?? run.createdAt;
      if (n > 50 && Date.now() - used > KEEP_DAYS * 86_400_000 && !(run.cell && existsSync(run.root))) continue;
      for (let r: Run | undefined = run; r && !need.has(r.id); r = r.parentId ? this.store.run(r.parentId) : undefined) need.set(r.id, r);
    }
    const keep = new Set<string>();
    for (const run of need.values()) {
      if (run.baseline) keep.add(run.baseline);
      for (const e of this.store.events(run.id, { types: ['snapshot'] })) keep.add(e.data.tree).add(e.data.before);
    }
    return keep;
  }

  /** After the person asked for a fresh start, the next message carries the brief. */
  #compacted(run: Run): string {
    const last = this.store.events(run.id, { types: ['compact', 'prompt'], last: 1 })[0];
    return last?.type === 'compact' && last.data.asked ? `${last.data.brief}\n\n## Now\n` : '';
  }

  #undoNote(run: Run): string {
    const last = this.store.events(run.id, { types: ['undo', 'prompt'], last: 1 })[0];
    if (last?.type !== 'undo') return '';
    return `[The person put these files back to how they were after step ${last.data.toStep}: ${last.data.restored.join(', ')}. Read them again before you change them.]\n\n`;
  }

  // ---------- proof ----------

  async #runChecks(runId: string, live: Live): Promise<Receipt[]> {
    let run = this.#run(runId);
    const changes = this.net(run);
    if (run.readOnly || !changes.length || !live.checks.length) return [];
    this.#setState(runId, 'checking', '');
    const findings = this.#tamper(run);
    if (findings.length) this.#append(run, 'tamper', { findings });
    const failed: Receipt[] = [];
    for (const spec of live.checks) {
      live.doing = `checking: ${spec.name}`;
      const receipt = await runCheck(spec, {
        cwd: run.root, signal: live.abort.signal, snap: this.snaps, putText: (t) => this.store.putText(redact(t, live.secrets)),
        env: { ...slotEnv(run), BLACKWALL_INSIDE: this.home, ...live.airlock?.env }, onData: () => (live.lastAlive = Date.now()),
      });
      if (live.abort.signal.aborted) throw new Cut('aborted', 'Stopped by you.');
      receipt.tail = redact(receipt.tail, live.secrets);
      this.#append(this.#run(runId), 'receipt', receipt);
      if (!receipt.ok) failed.push(receipt);
    }
    await this.#sync(runId, 'checks');
    run = this.#run(runId);
    return failed;
  }

  /** Runs the checks again on the files as they are now. */
  check(runId: string): Promise<void> {
    return this.#alone(runId, (run) => {
      const checks = this.#checksOf(run);
      if (!checks.length) throw new Error(`No checks are set up. Add one under Rules, or in ${CONFIG_FILE}.`);
      return this.#check(run, checks);
    });
  }

  /**
   * Runs the proof and the control of each finding, through the same wall as the agent's own commands.
   * Returns the findings that did not hold, as receipts.
   */
  async #replay(runId: string, live: Live, files?: string[]): Promise<Receipt[]> {
    const run = this.#run(runId);
    if (!live.replayProof || run.readOnly) return [];
    const lost: Receipt[] = [];
    for (const found of readFindings(run.root, files)) {
      this.#setState(runId, 'checking', '');
      live.doing = `replaying: ${found.file}`;
      const at = Date.now();
      const { id: tree } = await this.snaps.take(run.root);
      let notRun: Receipt['notRun'];
      const attempt = async (command: string) => {
        const call = { callId: `replay-${randomUUID()}`, name: 'bash', input: { command } };
        const verdict = await this.#gate(runId, live, call);
        if (!verdict.allow) return void (notRun = 'refused');
        const r = await runShell(command, { cwd: run.root, timeoutMs: 120_000, signal: live.abort.signal, env: { CI: '1', NO_COLOR: '1', ...slotEnv(run), BLACKWALL_INSIDE: this.home, ...live.airlock?.env }, onData: () => (live.lastAlive = Date.now()) });
        await this.#closeCall(runId, live, call.callId);
        if (r.timedOut) notRun = 'timed out';
        else if (r.exitCode === null || r.exitCode === 127 || r.exitCode === 9009) notRun = 'could not start';
        return r;
      };
      let command = found.file;
      let exitCode: number | null = 1;
      let ok = false;
      let said = 'problem' in found ? found.problem : '';
      if (!('problem' in found)) {
        command = found.proof;
        const proof = await attempt(found.proof);
        const control = proof?.exitCode === 0 && !notRun ? await attempt(found.control) : undefined;
        if (live.abort.signal.aborted) throw new Cut(live.cut?.status ?? 'aborted', live.cut?.message ?? 'Stopped by you.');
        exitCode = proof?.exitCode ?? null;
        ok = !notRun && proof?.exitCode === 0 && control!.exitCode !== 0;
        said = [
          notRun ? `Not run: ${notRun}.` : ok ? 'Reproduced.' : proof!.exitCode !== 0 ? 'Not reproduced: the proof failed.' : 'Proves nothing: the control succeeded too.',
          proof && `proof, exit ${proof.exitCode}:\n${proof.output.trimEnd().slice(-1500)}`,
          control && `control, exit ${control.exitCode} (must not be 0):\n${control.output.trimEnd().slice(-1500)}`,
        ].filter(Boolean).join('\n');
      }
      const output = redact(said, live.secrets);
      const receipt: Receipt = {
        ...(notRun && { notRun }), name: findingName(found), command: redact(command, live.secrets), exitCode, ok,
        durationMs: Date.now() - at, tree, treeAfter: (await this.snaps.take(run.root)).id, handle: this.store.putText(output), tail: output.slice(-4000), at,
      };
      this.#append(this.#run(runId), 'receipt', receipt);
      if (!ok) lost.push(receipt);
    }
    return lost;
  }

  /** Replays every finding of the project again, on request. */
  replay(runId: string): Promise<void> {
    return this.#alone(runId, async (run) => {
      const live = newLive(run, this.engines[0]);
      this.#loadWall(run, live);
      if (!live.replayProof) throw new Error('Replay proof is switched off. Turn it on with /config replayProof=on.');
      if (!readFindings(run.root).length) throw new Error(`There are no findings: nothing in ${FINDINGS}/*.json.`);
      this.#live.set(run.id, live);
      try {
        await this.#sync(run.id, 'outside');
        await this.#openAirlock(run.id, live);
        await this.#replay(run.id, live);
        this.#contacts(run.id, live);
      } finally {
        live.airlock?.close();
        this.#live.delete(run.id);
        this.#setState(run.id, run.state, run.stateReason);
        this.#sendLater(run.id, live);
      }
    });
  }

  #checksOf(run: Run): CheckSpec[] {
    const { root } = this.store.projectById(run.projectId)!;
    return loadProjectConfig(root).checks ?? detectChecks(root);
  }

  async #check(run: Run, checks: CheckSpec[]): Promise<void> {
    const live = newLive(run, this.engines[0], checks);
    this.#live.set(run.id, live);
    try {
      await this.#sync(run.id, 'outside');
      await this.#runChecks(run.id, live);
    } finally {
      this.#live.delete(run.id);
      this.#setState(run.id, run.state, run.stateReason);
      this.#sendLater(run.id, live);
    }
  }

  /** What the person wrote during a check or a replay goes to the agent once this run is free again. */
  #sendLater(runId: string, live: Live): void {
    const said = live.next.splice(0).concat(live.now.splice(0)).join('\n\n');
    if (said)
      setImmediate(() => {
        try {
          this.say(runId, said);
        } catch (e) {
          this.#append(this.#run(runId), 'note', { level: 'warn', text: `Not sent, because ${plain(e)} You wrote: ${said}` });
        }
      });
  }

  /** Nothing the person wrote may vanish without a word. */
  #unsent(runId: string, live: Live): void {
    const left = [...live.now, ...live.next].join('\n\n');
    if (left) this.#append(this.#run(runId), 'note', { level: 'warn', text: `The run ended before the agent read this: ${left}` });
  }

  /** Do the new tests fail without the change? If they pass anyway, they prove nothing about it. */
  async bite(runId: string) {
    const run = this.#idle(runId);
    const checks = this.#checksOf(run);
    const result = await biteTest({ snap: this.snaps, changes: this.net(run), baseline: run.baseline!, checks, linkFrom: run.root, home: this.home, env: { ...slotEnv(run), BLACKWALL_INSIDE: this.home } });
    this.#append(run, 'note', { level: result.bites === false ? 'warn' : 'info', text: result.text });
    return result;
  }

  /** Flags the agent has not been shown yet. Each is sent once. */
  #untold(runId: string, live: Live): string[] {
    const run = this.#run(runId);
    if (run.readOnly || !this.net(run).length) return [];
    const told = this.store.events(runId, { types: ['prompt'] }).map((e) => String(e.data.text));
    return this.#tamper(run).map((t) => redact(`- ${t.path}${t.line ? `:${t.line}` : ''}: ${t.text}`, live.secrets)).filter((line) => !told.some((text) => text.includes(line)));
  }

  #tamper(run: Run): Tamper[] {
    try {
      return tamperScan(this.net(run), (hash) => this.snaps.read(hash));
    } catch {
      // The saved files of an old run are gone. What was found when its checks ran is in the log.
      return this.store.events(run.id, { types: ['tamper'], last: 1 })[0]?.data.findings ?? [];
    }
  }

  /** Steps that may have changed something, in a folder that is too large to be watched whole: then "nothing changed" is not known. */
  #blind(run: Run): boolean {
    try {
      return !!run.tree && this.snaps.load(run.tree).uncovered.some((u) => u.path === '*') && this.store.events(run.id, { types: ['tool'] }).some((e) => e.data.effect !== 'read');
    } catch {
      return false; // an old run whose saved files are gone
    }
  }

  /** The verdict comes from receipts and file hashes. Nothing the agent wrote is looked at. */
  async report(runId: string, fresh = false): Promise<{ verdict: Verdict; receipts: Receipt[]; tamper: Tamper[]; checks: CheckSpec[]; files: number; gone: boolean }> {
    const run = this.#run(runId);
    // The disk is what counts. A look at it is not written to the log, since who changed it is not known here.
    const tree = fresh && run.tree && !this.#live.has(runId) && existsSync(run.root) ? (await this.snaps.take(run.root)).id : run.tree;
    let checks: CheckSpec[] = [];
    try {
      checks = this.#checksOf(run);
    } catch {
      // A broken config is reported where it is edited; the verdict then has no checks to rest on.
    }
    const receipts = [...new Map(this.store.events(runId, { types: ['receipt'] }).map((e) => [e.data.name, e.data as Receipt])).values()];
    const net = this.net(run);
    const tamper = net.length ? this.#tamper(run) : [];
    let verdict = net.length ? verdictOf({ receipts, tree, baseline: run.baseline, checks }) : this.#blind(run) ? 'unproven' : 'unchanged';
    // A finding that did not hold is no proof, whatever the checks say, for as long as its file is there.
    const lost = receipts.filter((r) => !r.ok && r.name.startsWith(FINDING) && existsSync(join(run.root, r.name.slice(r.name.lastIndexOf(`(${FINDINGS}/`) + 1, -1))));
    if (verdict === 'proven' && lost.length) verdict = lost.every((r) => r.notRun) ? 'unproven' : 'failing';
    return {
      verdict: verdict === 'proven' && tamper.length ? 'weakened' : verdict, receipts, tamper, checks, files: net.length, gone: !existsSync(run.root),
    };
  }

  // ---------- review ----------

  #hunks(changes: Change[]): Hunk[] {
    return changes.flatMap((c) => hunksFor(c, c.before ? this.snaps.read(c.before) : undefined, c.after ? this.snaps.read(c.after) : undefined));
  }

  review(runId: string): { hunks: ReviewHunk[]; binary: string[] } {
    const run = this.#run(runId);
    const net = this.net(run);
    const hunks = this.#hunks(net);
    const steps = new Map(net.map((c) => [c.path, c.step]));
    const withHunks = new Set(hunks.map((h) => h.path));
    return {
      hunks: reviewHunks(hunks, { seen: this.store.seen(runId), stepOf: (h) => steps.get(h.path), tamper: this.#tamper(run) }),
      binary: net.filter((c) => !withHunks.has(c.path)).map((c) => c.path),
    };
  }

  /** Takes one hunk back out of the file. */
  reject(runId: string, hunkId: string): Promise<void> {
    return this.#alone(runId, async (run) => {
      await this.#sync(runId, 'outside');
      const hunk = this.review(runId).hunks.find((h) => h.id === hunkId);
      if (!hunk) throw new Error('That change is no longer there.');
      let undo: Change = this.net(this.#run(runId)).find((c) => c.path === hunk.path)!;
      if (hunk.kind === 'modify') {
        const now = await readFile(join(run.root, hunk.path));
        const text = now.toString('utf8');
        if (!Buffer.from(text).equals(now)) throw new Error(`${hunk.path} is not saved as UTF-8, so a part of it cannot be taken out safely.`);
        const back = reverseHunk(text, hunk);
        if (back === undefined) throw new Error(`${hunk.path} was edited since, so this part cannot be taken out cleanly.`);
        undo = { path: hunk.path, kind: 'modify', before: this.snaps.put(Buffer.from(back)), after: this.snaps.put(now) };
      }
      const plan = await this.snaps.planRestore(run.root, [undo]);
      if (plan.some((p) => p.conflict)) throw new Error(`${hunk.path} was edited since. Undo it by hand.`);
      const { skipped } = await this.snaps.restore(run.root, plan);
      if (skipped.length) throw new Error(`${hunk.path} could not be changed: ${skipped[0].reason}`);
      const at = this.store.updateRun(runId, { step: run.step + 1 });
      await this.#sync(runId, 'undo', at.step);
      this.#append(at, 'note', { level: 'info', text: `You took a change out of ${hunk.path}.` });
      this.emit('run', this.#run(runId));
    });
  }

  // ---------- cells ----------

  returnPlan(runId: string): Promise<{ items: ReturnItem[]; projectTree: string }> {
    return this.#returnPlan(this.#idle(runId));
  }

  async #returnPlan(run: Run): Promise<{ items: ReturnItem[]; projectTree: string }> {
    if (!run.cell || !run.baseline || !run.tree) throw new Error('This run did not work in a cell.');
    this.#saved(run);
    await this.#sync(run.id, 'outside');
    const cellTree = this.#run(run.id).tree!;
    const projectTree = (await this.snaps.take(this.store.projectById(run.projectId)!.root)).id;
    const own = await planReturn(this.snaps, run.baseline, cellTree, projectTree);
    // A branch stands on the work of the runs before it. Where that work is not in the project, it must come along.
    let first = run;
    let reached = false; // did any of them work in the project itself?
    for (let r = run.parentId && this.store.run(run.parentId); r; r = r.parentId && this.store.run(r.parentId)) {
      first = r;
      reached ||= !r.cell;
    }
    if (first === run) return { items: own, projectTree };
    const origin: string = this.store.events(first.id, { types: ['snapshot'] })[0]?.data.before ?? first.baseline;
    const whole = await planReturn(this.snaps, origin, cellTree, projectTree);
    const moved = new Set(reached ? this.snaps.diff(origin, projectTree).map((c) => c.path) : []);
    return { items: [...whole.filter((i) => !moved.has(i.path)), ...own.filter((i) => moved.has(i.path))], projectTree };
  }

  /** Brings a cell's changes into the project, then runs the checks on the combined files. */
  bringBack(runId: string): Promise<void> {
    return this.#alone(
      runId,
      async (run) => {
        const project = this.store.projectById(run.projectId)!;
        const { items, projectTree } = await this.#returnPlan(run);
        const clash = items.filter((i) => i.how === 'conflict').map((i) => i.path);
        if (clash.length) throw new Error(`Both sides changed the same lines in ${clash.join(', ')}. Nothing was brought back.`);
        await applyReturn(this.snaps, project.root, items);
        const at = this.store.updateRun(runId, { root: project.root, cell: false, returnedAt: Date.now(), baseline: projectTree, tree: projectTree, step: run.step + 1 });
        await this.#sync(runId, 'return', at.step);
        this.#append(at, 'note', { level: 'info', text: `Brought ${items.length} file${items.length === 1 ? '' : 's'} back into ${project.name}.` });
        await this.snaps.discard(run.root);
        this.emit('run', this.#run(runId));
        const checks = this.#checksOf(run);
        if (checks.length) await this.#check(this.#run(runId), checks);
      },
      true,
    );
  }

  discard(runId: string): Promise<void> {
    return this.#alone(runId, async (run) => {
      if (!run.cell) throw new Error('Only a cell can be thrown away.');
      if (run.root.startsWith(join(this.home, 'cells'))) await this.snaps.discard(run.root);
      this.#setState(runId, 'stopped', 'The cell was thrown away. Its log stays.');
    });
  }

  // ---------- commit ----------

  async commitDraft(runId: string): Promise<{ message: string; paths: string[] }> {
    const run = this.#run(runId);
    const { verdict, receipts, tamper } = await this.report(runId, true);
    const paths = this.net(run).map((c) => c.path);
    const proof = receipts.map((r) => `${r.name}: ${outcome(r)} (${r.command})`);
    const decisions = this.store.events(runId, { types: ['decision'] }).map((e) => `- ${e.data.text}${e.data.rejected ? `, not ${e.data.rejected}` : ''}`);
    const asked = run.prompt.trim();
    const lines = asked === run.title ? [run.title, ''] : [run.title, '', `Asked: ${asked.slice(0, 600)}`, ''];
    if (decisions.length) lines.push('Decisions:', ...decisions.slice(0, 12), '');
    lines.push(`Checked: ${verdict === 'proven' ? proof.join('; ') : `not proven (${verdict})`}`);
    if (tamper.length) lines.push(`Tests changed: ${tamper.map((t) => t.path).join(', ')}`);
    return { message: lines.join('\n'), paths };
  }

  /** Commits only the files this run changed, and only when the person asks. */
  commit(runId: string, message: string): Promise<string> {
    return this.#alone(runId, async (run) => {
      if (run.cell) throw new Error('Bring the cell back first.');
      const { paths } = await this.commitDraft(runId);
      if (!paths.length) throw new Error('There is nothing to commit.');
      await git(run.root, ['add', '-A', '--', ...paths]);
      const out = await git(run.root, ['commit', '-m', message, '--', ...paths]);
      this.#append(run, 'note', { level: 'info', text: `Committed: ${out.split('\n')[0]}` });
      return out;
    });
  }

  // ---------- housekeeping ----------

  /** From past runs on the same project and engine. Never a model's guess. */
  estimate(projectId: string, engineId: string): { low: number; high: number; runs: number } | undefined {
    const times = this.store.runs({ projectId, limit: 200 }).filter((r) => r.engineId === engineId && r.state === 'done' && r.endedAt)
      .slice(0, 20).map((r) => r.endedAt! - r.createdAt).sort((a, b) => a - b);
    if (times.length < 3) return undefined;
    const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
    return { low: at(0.25), high: at(0.75), runs: times.length };
  }

  activity(runId: string) {
    const live = this.#live.get(runId);
    return live && { doing: live.doing, silentMs: Date.now() - live.lastAlive, now: live.now.length, next: live.next.length };
  }

  /** Whether anything would be cut off by closing now. */
  get working(): boolean {
    return this.#live.size + this.#busy.size > 0;
  }

  async close(): Promise<void> {
    clearInterval(this.#pulse);
    for (const t of this.#timers.values()) clearTimeout(t);
    for (const id of [...this.#live.keys()]) this.stop(id);
    for (let i = 0; i < 50 && this.#live.size + this.#busy.size; i++) await new Promise((r) => setTimeout(r, 100));
    this.store.close();
  }

  #run(id: string): Run {
    const run = this.store.run(id);
    if (!run) throw new Error('That run does not exist.');
    return run;
  }

  #idle(id: string): Run {
    const run = this.#run(id);
    if (this.#live.has(id)) throw new Error('The agent is still working. Stop it first.');
    if (this.#busy.has(id)) throw new Error('Blackwall is still changing the files of this run. Try again in a moment.');
    if (!existsSync(run.root)) throw new Error(run.cell ? 'This cell was thrown away. Only its log is left.' : `The folder ${run.root} is gone.`);
    return run;
  }

  /** Does `work` while nothing else can touch this run or its folder. Both are taken before the first wait, so nothing slips in between. */
  async #alone<T>(runId: string, work: (run: Run) => Promise<T>, inProject = false): Promise<T> {
    const run = this.#idle(runId);
    const hold = inProject || !run.cell;
    if (hold && this.#holderOf(run.projectId)) throw new Error('Another run is working in this project. Wait for it or stop it first.');
    if (hold) this.#holder.set(run.projectId, runId);
    this.#busy.add(runId);
    try {
      return await work(run);
    } finally {
      this.#busy.delete(runId);
      if (hold) this.#release(run.projectId, runId);
    }
  }

  /** The run at work in this project's folder, or in a project inside or around it. */
  #holderOf(projectId: string): string | undefined {
    const place = (id: string) => `${resolve(this.store.projectById(id)!.root).toLowerCase()}${sep}`;
    const mine = place(projectId);
    return [...this.#holder].find(([id]) => mine.startsWith(place(id)) || place(id).startsWith(mine))?.[1];
  }

  async #claim(projectId: string, runId: string, signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      if (!this.#holderOf(projectId)) {
        this.#holder.set(projectId, runId);
        return true;
      }
      await new Promise<void>((go) => {
        this.#waiting.push(go);
        signal.addEventListener('abort', () => go(), { once: true });
      });
    }
    return false;
  }

  #release(projectId: string, runId: string): void {
    if (this.#holder.get(projectId) !== runId) return;
    this.#holder.delete(projectId);
    for (const go of this.#waiting.splice(0)) go(); // each tries again; the first one wins
  }

  #setState(runId: string, state: RunState, stateReason: string): void {
    const before = this.#run(runId);
    if (before.state === state && before.stateReason === stateReason) return;
    const run = this.store.updateRun(runId, { state, stateReason });
    this.#append(run, 'state', { state, reason: stateReason });
    this.emit('run', run);
  }

  #finish(runId: string, state: RunState, reason: string, answer?: string): void {
    const live = this.#live.get(runId);
    // A program that was left waiting for an answer is gone with its run.
    for (const [id, p] of this.#asks) if (p.ask.runId === runId) this.#settle(id, { allow: false, text: 'The run ended before this was answered.' });
    if (live) this.#contacts(runId, live);
    this.store.updateRun(runId, { endedAt: Date.now() });
    this.#setState(runId, state, reason);
    this.emit('finished', { runId, state, reason, answer });
  }

  #append(run: Run, type: EventType, data: unknown, step = run.step): TraceEvent {
    const event = this.store.append(run.id, step, type, data);
    this.emit('event', event);
    return event;
  }
}

class Cut extends Error {
  status: EngineResult['status'];
  resetsAt?: number;
  constructor(status: EngineResult['status'], message: string, resetsAt?: number) {
    super(message);
    this.status = status;
    this.resetsAt = resetsAt;
  }
}

/** Claude Code puts the name of the server in front: mcp__blackwall__docs__search is the tool "search" of the server "docs". */
const BRIDGE = 'mcp__blackwall__';
const unbridged = (name: string) => (!name.startsWith(BRIDGE) ? name : name.slice(BRIDGE.length).includes('__') ? `mcp__${name.slice(BRIDGE.length)}` : name.slice(BRIDGE.length));
const ticket = (name: string, input: Record<string, unknown>) => `${name} ${JSON.stringify(input, (_, v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v))}`;

const isNative = (e: EngineConfig) => e.kind === 'anthropic' || e.kind === 'openai';
const plain = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Each cell gets its own port and temp name, so parallel runs do not fight over them. */
function slotEnv(run: Run): Record<string, string> {
  if (!run.cell) return {};
  const slot = 1 + (Number.parseInt(run.id.replace(/[^0-9a-f]/gi, '').slice(-3) || '0', 16) % 90);
  return { PORT: String(4100 + slot * 10), BLACKWALL_CELL: run.id };
}

export function titleOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0].replace(/^#+\s*/, '');
  return line.length <= 72 ? line : `${line.slice(0, 72).replace(/\s+\S*$/, '')}…`;
}

/** One line that names what a call touched. */
const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 199)}…` : s);

export function labelOf(call: ToolCall, j?: Judgement, root?: string): string {
  const i = call.input ?? {};
  const mcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
  if (mcp) return clip(`${mcp[1]}: ${mcp[2]} ${JSON.stringify(i)}`);
  const s = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined);
  const command = s('command');
  if (command) {
    const line = command.replace(/\s+/g, ' ');
    // Claude Code likes to start with a cd to the folder it is in already, which hides the part that matters.
    const home = /^cd ("[^"]+"|'[^']+'|[^\s;&|]+) && (?=\S)/.exec(line);
    const flat = (p: string) => p.replace(/^['"]|['"]$/g, '').replace(/^\/([a-z])\//i, '$1:/').replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();
    return clip(home && root && flat(home[1]) === flat(root) ? line.slice(home[0].length) : line);
  }
  const path = j?.paths[0] ?? s('path') ?? s('file_path');
  const query = s('pattern') ?? s('query') ?? s('url') ?? s('question');
  const more = j && j.paths.length > 1 ? ` and ${j.paths.length - 1} more` : '';
  return [query && `“${query.slice(0, 120)}”`, path && `${query ? 'in ' : ''}${path}${more}`].filter(Boolean).join(' ') || call.name;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = start(onPath('git'), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr!.setEncoding('utf8').on('data', (d) => (out += d));
    child.on('error', () => reject(new Error('Git is not installed.')));
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(out.trim() || `git ${args[0]} failed.`))));
  });
}
