# Blackwall design

Blackwall runs coding agents (Claude Code, Codex, the Claude API, or a local model) behind a wall. What an agent says
and tries stays on its side. Only what gets through, and what the harness has seen for itself, counts on yours.

The needs behind it, with sources, are in `docs/RESEARCH.md`.

## The idea

The name is a nod to Cyberpunk's barrier against things nobody controls any more. No art, logo or text is taken from it.
The idea does work here:

- **Beyond the wall** is the agent: hot, red on black, never taken at its word. "All tests pass" is only something it said.
- **The wall** is where every call arrives. It passes, is held for you, or is stopped. If an engine acts without asking, the mark shows red all the way through.
- **This side** is cold and calm: files that really changed, checks that really ran, and your own words. Red on this side always means something got through or went wrong.
- **A cell** is a separate copy to work in. What happens there is brought back through the checks, or thrown away.

The window is split the same way: the agent on the left, the wall down the middle, everything of yours on the right.

## Shape

    page (ui/, plain modules)  <-- events + JSON -->  one Node process
    prompt (session.ts term.ts) <- events + JSON ->   commands.ts   one table of slash commands for page, prompt, scripts
    blackwall command (cli.ts) ------------------->   server.ts     sign-in, routes, hook endpoint
                                                      runner.ts     a run's life: steps, gate, proof loop, undo
                                                      engines/      native loop, claude, codex, scripted
                                                      rules.ts shell.ts privacy.ts    the wall
                                                      checks.ts review.ts             proof and review
                                                      snapshot.ts diff.ts cell.ts     undo, changes, copies
                                                      airlock.ts bounty.ts            traffic, findings
                                                      trust.ts                        folders you vouched for
                                                      plugins.ts mcp.ts               skills, servers, hooks
                                                      store.ts      SQLite log and ledger

- Node 24 or newer runs the TypeScript directly. There is no build step.
- One runtime dependency, `@anthropic-ai/sdk`. The rest is the standard library.
- Data lives in `~/.blackwall` (or `BLACKWALL_HOME`). A project may hold `blackwall.json` with its checks and rules.

## What must always hold

1. Nothing an engine says changes a verdict. Only receipts do: a command, an exit code, and the hash of the files it ran on.
2. Every tool call of an engine that can ask passes `gate` and is judged as it stands, whatever its id. If the gate cannot answer, the call is blocked. If a call of Claude Code ran without asking, the run stops.
3. A change is the agent's only if one of its calls was open when it happened. Undo restores only those, and asks first where someone else edited the file since or may have edited it meanwhile (during checks, or during a step of more than 10 seconds that did not name the file).
4. Rules and checks are read from your folder when a run starts. The agent cannot loosen them, and may not edit `blackwall.json`. A locked file that a script changed anyway is found by comparing the files after the step.
5. The log is append-only. Compaction and undo add entries; they remove none.
6. History sent to a provider is append-only too, so caches and thinking blocks stay valid.
7. A question waits for you for as long as it takes. Nothing is ever answered for you.
8. The server listens on 127.0.0.1 only, needs a token, and checks Host and Origin. The page has a host name of its own, because a cookie for 127.0.0.1 would also go to a server the agent started. Its sign-in link works once.
9. Nothing leaves the machine except to an engine you configured.
10. One process manages a settings folder; a second command line works through the first. One run at a time works in a folder. Undo, commit, checks and bringing a cell back count as work too.
11. Nothing of a plugin runs before you switched it on, and that yes ends when one of its files changes. Its tools pass the wall like any other call.
12. A command that is not there says so. None does nothing in silence.
13. The terminal is given back as it was found: screen, cursor, mouse and paste mode, also after a crash.
14. The files saved for a run stay for 90 days after its last use, and as long as its cell exists.
15. Nothing of a folder is run before the person said they trust it. That list lies in Blackwall's own folder, where no agent may write.
16. Turbo turns questions into a yes, never a refusal. Rules, protected files, secrets, excluded hosts, whole drives, the home folder, system folders, and files that start by themselves or hold keys are held in turbo too. Blackwall's own folder is refused in every mode. Only the person switches it on.
17. What you read is what runs. Characters that hide text or turn it around are written out wherever a command, a path, a change or an answer is shown, and what an agent says stays on its side of the wall.

## The Eye

The mark of Blackwall is an eye. Its slit is the wall: hot on the agent's side, cold on yours. It is one drawing, made of
characters, in `ui/eye.js`: a function of time, size and where it looks. The terminal prints it, the page paints it on a canvas,
and the wall in the middle of a run is made of the same signs.

- It is never in the way. Its opening takes less than 3 seconds, while the server starts anyway, any key ends it, and that key is not lost.
- It works from real state: it widens when a question waits for you, and it looks where you point.
- It costs little: at most 60 pictures a second, 30 when nothing moves, 15 when nobody has been there for a minute, none in a hidden tab or when movement is off.
- The map of a run is the same eye: one strand for each call, in the order they came, the files around it. Shape says what colour says, and a table says it in words.

## Limits

- Reading a command is not a sandbox. A command that hides what it does can get past the wall.
- Codex does not ask before each call in the mode used here. Its own sandbox guards it; Blackwall judges each step right after, and says so.
- With Codex, an edit you make while it works can be booked to its next step. If that step took over 10 seconds and did not name the file, undo asks first.
- If Blackwall is killed in the middle of a step, what that step changed is booked as not the agent's, so undo leaves it.
- The airlock is a proxy. A program that does not use the proxy variables goes past it, and of encrypted traffic it sees only the host.
- Undo covers files up to 5 MB outside dependency and build folders. It cannot take back network calls, pushes or databases.
- Cells share the project's `node_modules` and virtual environments. An install inside a cell changes the real folder.
- Passing checks means these checks passed. It does not mean the work is right.
