# Build contracts

`src/types.ts` is the contract. Change it only by adding an optional field, and say so. Each part owns its files.

## House rules

- Node 24 and newer run the TypeScript directly: erasable syntax only (no enums, namespaces, parameter properties), `import type` for types, `.ts` extensions, `node:` prefixes.
- Standard library first. The only runtime dependency is `@anthropic-ai/sdk`.
- Start child processes only through `src/proc.ts`.
- Smallest code that fully works. No options nobody asked for. Comments say why, in one line.
- A shortcut with a known limit is marked `shortcut: <limit>, <when to upgrade>`.
- Errors reach the person as plain sentences. Never swallow one that loses data.
- Paths inside a project are relative with forward slashes. Windows is a first-class platform: case-insensitive paths, CRLF kept, junctions never followed on delete.
- Tests use `node:test` and temp folders from `mkdtemp`, and clean up after themselves. No network, no real model calls.
- Run `npx tsc --noEmit` and your own test files before you finish.

## Part A: memory (store.ts, snapshot.ts, diff.ts, cell.ts)

- `openStore(dir)`: SQLite through `node:sqlite`, WAL, one file `blackwall.db`. FTS5 over prompt, text, tool label and input, tool_result output, decision. Large JSON fields are fine; `wire` events are not indexed.
- `openSnapshots(dir)`: blobs compressed, content-addressed, written to a temp name then renamed. Skip by folder name: `.git .hg .svn node_modules .venv venv __pycache__ .next .turbo .cache target dist build out coverage .gradle`, and `Library Temp` beside a Unity `ProjectSettings`; but do cover ignored files such as `.env`. Report files over 5 MB and symlinks as uncovered. Stop at 20,000 files and report the rest as one uncovered entry. Reuse the hash when size and mtime are unchanged since the last take of that root (keep the cache in memory), but re-hash a file whose mtime is within 2 seconds of that take, so a same-size quick edit is not missed.
- Restoring keeps raw bytes, creates folders, and removes folders it emptied.
- `cell.ts`: three-way return. Only paths the cell changed since the baseline are considered. Project still at baseline: clean. Both changed: `merge3`; overlapping edits are a conflict.

## Part B: the wall (shell.ts, rules.ts, privacy.ts, checks.ts, review.ts)

- `shell.ts`: `splitCommand(command): string[]` (respects quotes, `$()`, backticks, heredocs; splits on `&& || ; | &` and newlines; unwraps `bash -c`, `powershell -Command`, `cmd /c`, `sudo`, `env X=y`, `timeout N`, `xargs`), and `classify(command, { root, cwd }): Segment[]`, which resolves `cd` across segments. PowerShell cmdlets and POSIX tools are both known. Redirects and `sed -i`, `tee` write. Unknown programs are `unknown`. Interpreters running inline code (`python -c`, `node -e`) are `unknown`, or worse if the code shows deletes or network use.
- `rules.ts`: `compileRules(specs: RuleSpec[]): Rule[]`, `judge(call: ToolCall, ctx: JudgeContext): Judgement`, `lineViolations(rules: Rule[], hunks: Hunk[]): { ruleId; rule; path; line; text }[]`, `effectOf(call, ctx)`. `JudgeContext` holds the root, the scope of files and of hosts, read-only, turbo, rules, protected files, grants and secrets.
  Tool names to understand: ours (`read_file edit_file write_file search shell ask_user recall`), Claude Code (`Read Edit Write MultiEdit NotebookEdit Glob Grep Bash PowerShell WebFetch WebSearch TodoWrite Task Agent`), Codex (`shell`, `file_change` with `changes: [{path}]`). An unknown tool asks.
  Default policy, by effect: read allow; write inside the project allow; unknown program allow when the command stays in the project (tests and builds must not nag); outside, network, destructive ask. Read-only runs deny everything but read. Reading secret files (`.env*`, keys, credential stores) asks. Out of scope asks. `git push`, `git reset --hard`, `git clean`, `git checkout -- .`, publishing, package installs and registry writes ask. Local `git status/diff/log/add/commit` allow.
  Order: rule deny, read-only deny, rule ask, protected ask, secret or identity leaving ask, scope ask, grant allow, then the default. A rule always beats a saved grant. The grant offered is the narrowest useful one, never a bare interpreter, `rm`, `curl` or `ssh`.
  Plain-language rules that must compile: "never touch X", "don't edit X", "do not change files in X/", "ask before changing X", "never run X", "never push to main", "don't push", "ask before running X", "no console.log", "no TODO comments", "never use X in *.ts", "don't add dependencies", "no any". Anything else stays advice. Never compile something you are not sure about.
- `privacy.ts`: `loadSecrets(root): Secrets` (values from `.env*` files and well-known token shapes; the Git `user.email` as identity), `redact(text, secrets): string`, `leaks(text, secrets): string[]` (what kind of thing would leave, never the value).
- `checks.ts`: `detectChecks(root): CheckSpec[]` (package.json scripts test, typecheck, lint; pytest; cargo; go; blackwall.json wins), `runCheck(spec, { cwd, signal, snap, putText, env, onData }): Promise<Receipt>`, `verdictOf({ receipts, tree, baseline, checks }): Verdict`, `tamperScan(changes, read): Tamper[]`, and `biteTest(...)`: rebuild the baseline with only the new test files in a temp folder and expect the check to fail; a pass means the tests prove nothing about the change.
- `review.ts`: `reviewHunks(hunks, { seen, stepOf, tamper }): ReviewHunk[]`, riskiest first, noise last.

- `bounty.ts`: scope files, findings and their report, the planted key. Reading only; what runs goes through the runner.
- `airlock.ts`: a proxy that asks `reach()` about each host. Requests go on byte for byte, because a test may be about a doubled header or a `..`.
- `trust.ts`: the folders the person vouched for. It names what in a folder can start programs, and starts nothing.

## Part C: engines (engines/index.ts, native.ts, tools.ts, claude.ts, codex.ts, scripted.ts, anthropic.ts, openai.ts)

- `engines/index.ts`: `getEngine(config: EngineConfig): Engine` and `detectEngines(): Promise<EngineConfig[]>` (CLIs through `findCli`, a local Ollama or LM Studio through `GET /v1/models` with a one second limit, Anthropic when `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set). Never read credential files.
- `native.ts`: one loop for the `anthropic` and `openai` providers. Tools: `read_file edit_file write_file search shell ask_user recall`. Read-only calls in one turn may run together; the rest run in order. Every call goes `emit(tool)`, `gate`, run, `afterTool`, `emit(tool_result)`. Output goes through `ctx.cap` and `ctx.redact`. `edit_file` refuses a file that was not read or that changed since it was read. Stop with a plain message on three identical failing calls in a row.
- History is append-only through `ctx.wire`. When the window is 80% full: `ctx.wire.reset(reason)`, then start again from `ctx.brief()`; never edit earlier messages.
- `anthropic.ts` uses `@anthropic-ai/sdk` streaming, adaptive thinking, prompt caching, and runs tools only when `stop_reason` is `tool_use`. Default model `claude-opus-5-6`.
- `openai.ts` uses `fetch` streaming on `/chat/completions` with tools. A stream that ends with no finish reason is an error, not a clean stop.
- `claude.ts` and `codex.ts` read the recorded streams in `test/fixtures`. No engine may end silently: no result line, or a non-zero exit, is an error with the last stderr lines.
- `scripted.ts` replays a list of steps for tests and the demo.

## Part D: commands and terminal (commands.ts, usage.ts, cli.ts, session.ts, term.ts)

- One entry in `commands.ts` makes a command appear in the page, the prompt, `-p`, the help and `docs/COMMANDS.md` (run `npm run docs`). It must do something or throw a sentence that says why not. `support` is `full` only if it does all that Claude Code's does; else `note` names the difference.
- `test/claude-commands.txt` is the list of Claude Code's commands. A test fails when one of them is neither done nor explained. Refresh the list when you refresh the comparison.
- `cli.ts` talks to a server through `Client`, over HTTP, so the prompt can do nothing the page cannot.
- `term.ts` writes only what changed since the last picture, and always restores the terminal in a `finally`.
- `BLACKWALL_NO_OPEN`, `BLACKWALL_NO_INTRO` and `BLACKWALL_PLAIN` help when you test by hand.

## Part E: plugins (plugins.ts, mcp.ts)

- `PluginHost` reads and switches; `PluginRun` is what is on during one run. Reading must never run anything.
- A new format is one reader that returns a `Draft`. Name what it cannot use in `ignored`, and add it to the table in `docs/PLUGINS.md` only after trying a real package.
- Claude Code and Codex reach plugins through `/mcp/<runId>` on our own server, with a token that is good for that run only.

## Part F: the page (ui/)

- Plain modules, no build. `dom.js` has `h()`; there is no `innerHTML` anywhere, and it must stay so.
- Everything that moves asks `still()` first, and stops when its canvas is hidden or gone.
- Colour never says something alone. Check new colours for contrast (3:1 for marks, 4.5:1 for text).
- `test/page.test.ts` runs the real modules on a tiny stand-in for the browser. It does not see layout: look at the page too.
