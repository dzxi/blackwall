# Blackwall

**A coding harness and workstation for agents you do not fully trust.**

![A run in Blackwall: what the agent says and tries on the left, the wall in the middle, what really changed and what is proven on the right](docs/images/run.jpg)

The agent works beyond the wall. Every command and edit it tries hits the wall and passes, waits for you, or is stopped.
What it says about its own work stays on its side. On your side is only what Blackwall has seen for itself: which files
really changed, which checks really passed, and how to take any of it back.

It drives the agents you already have: Claude Code, Codex, the Claude API, or a local model through Ollama or LM Studio.
One Node process, one dependency, no build step, no account of its own, and nothing sent anywhere but to the engine you chose.

- **Proof instead of promises.** Your checks run outside the agent, and each pass is tied to the exact files.
- **A wall that reads commands.** `npm test && rm -rf ../data` is two things, and only one of them asks.
- **Undo for everything in the folder**, also for what shell commands changed. No Git needed.
- **Made for bug bounties too.** Scope that holds for scripts and redirects, findings that are replayed, reports ready to send.

## Start

You need [Node](https://nodejs.org) 24 or newer. Clone or download this repository, then look at it without any account:

    cd blackwall
    npm install --omit=dev
    npm run demo

### Windows, from CMD

    cd C:\path\to\Blackwall
    .\install.cmd

That fetches the one library Blackwall uses and puts a small `blackwall.cmd` into a folder that is on your PATH already
(`%LOCALAPPDATA%\Microsoft\WindowsApps`, or npm's). It changes neither PATH nor any setting of the computer, and needs no
administrator. PowerShell and Windows Terminal find the same command; it is not a script, so the PowerShell policy does not matter.

    cd C:\path\to\your-project
    blackwall                                   a prompt here, with an optional page link
    blackwall demo                              two scripted agents, no account needed
    blackwall run "fix the failing date test"   one task; the exit code says if it is proven
    blackwall -p "what does this do?"           one answer, for scripts
    blackwall undo <run>                        put everything back

**Update:** put the new files over the old ones and run `.\install.cmd` again. Your settings and logs live in
`%USERPROFILE%\.blackwall` and stay. **Remove:** `.\install.cmd /remove`.

| When | Do |
|---|---|
| anything is odd | `blackwall doctor` says what is missing |
| "blackwall" is not recognized | open a new window; if it stays, run `.\install.cmd` again, or start `blackwall.cmd` with its full path |
| Node is missing or too old | `winget install OpenJS.NodeJS.LTS`, then a new window |
| you moved the Blackwall folder | run `.\install.cmd` again there |
| you want the page | click the address in the terminal or copy it into Chrome, Edge or Firefox; it works once, so for another browser start `blackwall` again |
| the picture looks broken | `blackwall --no-intro`, or `set BLACKWALL_PLAIN=1` for plain text |

### Linux and macOS

    cd blackwall
    npm install -g .

That gives you the `blackwall` command. It is a link to this folder, so keep the folder. `npm start` works without it.

Claude Code and Codex use the sign-in they already have. For the Claude API, set `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN`. Local models are found when their server is running.

## What it does that others do not, or not well

- **Proven, not claimed.** Blackwall runs your checks itself and ties each pass to the exact files. Change one file and the proof goes out of date. A check that timed out or could not start is shown as not run. The agent is told which checks will run, and sees each flag once. Weakened, skipped or deleted tests are flagged. *Do the new tests test anything?* runs them against the old code; if they still pass, they prove nothing.
- **Undo for everything in the folder.** Files are saved before and after every step, so edits and deletes made by shell commands come back too. No Git needed. You see the list first, and your own later edits are left alone.
- **Rules that hold.** Write "Don't push" or "No console.log" and it becomes a lock. A rule Blackwall cannot enforce is labelled *advice*, so you know.
- **Questions worth asking.** Calls are judged by what they do, part by part: `npm test && rm -rf data` is two things. Work that undo can reverse does not ask. A question waits as long as it takes and is never answered for you.
- **Review by risk.** Deleted checks, sign-in code and weakened tests first, lockfiles last. Comment on several changes and send them back together, or take one change out.
- **Race, branch, hand over.** Give one task to several engines in separate cells and compare proof, cost and time. Branch from any step. Move a run from one vendor to another halfway.
- **Nothing forgotten.** The log is never cut. When a model's memory is full, it goes on from a brief made from the log, without another model call.
- **See what is sent.** The Sent tab shows everything Blackwall handed over. Claude Code and Codex add instructions of their own, which they do not show. Commands that would carry your secrets or Git email out are held.
- **A second opinion that tries.** `/challenge` gives the change, and not the talk about it, to another engine with the task to prove it wrong. It can look, and change nothing.
- **It calls you.** A question or the end of a long run rings the bell in the terminal and shows a system notification, in the browser once you allow it.
- **Cost with a stop.** One line per model call, a limit per run, and time estimates from your own past runs only.
- **Light.** One Node process and a page in the browser you already have. It shows its own memory use.

## Trust and turbo

The first time you start Blackwall in a folder it asks whether you trust it, before anything there is read or run.
Scripts pass `--trust` instead.

Turbo stops the questions for deletes, network use and files outside the project: the **Turbo** button or `Alt+T` on the
page, `Shift+Tab` or `/turbo` at the prompt, `--turbo` for scripts. Your rules, protected files and secrets still
stop. So do deletes of a whole drive, of the home folder or of what lies directly in one of them, changes to system folders
and disks, and changes to what starts by itself or holds keys, such as `~/.bashrc` and `~/.ssh`. Deeper folders go without a
question: turbo lets the agent delete `~/code/other/dist`. Undo cannot take back network calls, pushes or deletes outside the project.

## Host scope

For bug bounties, tell Blackwall what a program allows, per project:

    /scope add example.com *.example.com
    /scope exclude admin.example.com

`*.example.com` means the subdomains only, so add `example.com` too when it is in scope. A call that names an excluded host is
refused. A scanner (`nmap`, `nuclei`, `ffuf`, `sqlmap` and others) aimed outside the scope is refused, and one whose targets
are in a file or variable asks. Without a scope every scan asks, also in turbo.

Two things hold the scope. The wall reads the command before it runs. The **airlock** (`airlock`) is a proxy on your computer for
what the agent's programs send, so a script that builds an address while it runs, or a redirect, stops at the border too:

    HTTP/1.1 403 Forbidden
    Blackwall refused this request: admin.example.com is out of scope for this project.

A host you have not listed becomes a question. The log keeps every host that was reached and every one that was not. If you use
Burp or another plain HTTP proxy (`HTTP_PROXY`), the airlock hands on to it, and requests go through byte for byte.

curl, Git, npm, Python, Node and Claude Code use it. A program that ignores the proxy variables goes past it: `nmap`, raw sockets, Windows
PowerShell 5. Of encrypted traffic it sees the host and nothing else. There are no rate limits, and Codex reports its commands after the fact.

## Bug bounty help

Each is on by default and can be switched off under *Settings* or with `/config`.

- **Airlock** (`airlock`): see above.
- **Scope import** (`scopeImport`): `/scope import scope.csv` reads a program's scope file. It needs the columns
  `identifier` and `eligible_for_submission`. Apps and repositories are left out and listed.
  An exclusion Blackwall cannot express, such as `admin-*.example.com`, is named first as *not blocked*, so you can add its hosts by hand.
- **Tripwire** (`tripwires`): the agent's environment holds a fake key in `OPS_ADMIN_TOKEN`. A call that carries it, or names
  it on the way out, stops the run. It reads the command line, so `env | curl` gets past it.
- **Replay proof** (`replayProof`): a finding is a file `findings/<name>.json` with `title`, `proof` and `control`. Blackwall
  runs both through the same rules as any command. It counts only if the proof exits 0 and the control does not. `/replay`
  runs them again. Read both commands yourself: a control that always fails would pass. A project needs a scope or a
  `findings` folder before the agent is told about this.

`/report findings.md` writes up what was reproduced: severity, impact, steps, proof, control and evidence, with the hosts that were
reached, and names what is not ready to send. It needs no model. `/challenge` lets another engine look for a harmless reason why a proof succeeds.

Test only what you are allowed to test. Scope and airlock help you keep to a program's rules; they do not replace reading them.

## Commands

Type `/` in the page or at the prompt. Names and arguments are those of Claude Code wherever Blackwall has the same thing:
`/plan`, `/goal`, `/compact`, `/rewind`, `/usage`, `/model` and so on, plus its own such as `/check`, `/race` and `/undo`.
`/help <name>` explains one. Commands that need Anthropic's cloud say so, and name an alternative where there is one.
[docs/COMMANDS.md](docs/COMMANDS.md) compares all of them, with what is missing. Nothing of a Claude Code account carries over.

`@` completes the name of a file, at the prompt and in the page.

In the page, selecting text copies it, and a right click in a text box pastes. `Ctrl+K` finds everything, `n` starts a run, `1` to `7` switch tabs, `/` goes to the text box.
At the prompt: `Tab` completes, `Up` brings back what you typed, `Ctrl+C` stops the run, `/exit` leaves.

## Plugins

Skills, commands, MCP servers and hooks, in the open Agent Plugins format or from packages made for other tools:

    blackwall plugin install examples\house-keeper
    blackwall plugin enable house-keeper
    blackwall import claude

Nothing runs before you switch it on, and you see each program first. [docs/PLUGINS.md](docs/PLUGINS.md) has the format and
what works from where.

## Rules and checks

They live in `blackwall.json` in your project, or under *Rules* in the page:

```json
{
  "checks": [{ "name": "tests", "command": "npm test" }],
  "rules": ["Don't push", "Never edit files in migrations/", "No console.log", "Prefer small functions"],
  "protected": [".github/**"]
}
```

Without the file, Blackwall looks for test, typecheck and lint commands. They are read from your folder when a run
starts, so an agent cannot loosen them on the way, and it may never edit `blackwall.json`.

## Settings

On the first browser launch, **Setup** scans for Claude Code, Codex, Ollama, LM Studio and the Claude API.
Choose a default or add models through OpenAI, Anthropic, OpenRouter or a compatible endpoint.
Set keys in your environment before starting Blackwall. Setup stores only the variable name.
You can reopen Setup from the sidebar or skip it for now.

Preview imports from Claude Code, Codex, Cursor, Gemini CLI or OpenCode, or copy a plugin folder.
Imports keep existing servers with matching names. Adding imported servers pauses the whole personal
MCP list until you review and enable it in **Plugins**.

`~/.blackwall/settings.json`, all optional:

```json
{
  "ui": { "intro": true, "motion": "auto", "theme": "wall", "mouse": true, "notify": true },
  "defaultEngine": "claude-haiku",
  "limitUsd": 2,
  "autoFix": 2,
  "airlock": true, "tripwires": true, "replayProof": true, "scopeImport": true,
  "engines": [
    { "id": "claude-haiku", "kind": "claude", "label": "Claude Code, Haiku", "model": "haiku" },
    { "id": "lab", "kind": "openai", "label": "Lab server", "model": "qwen3-coder", "baseUrl": "http://10.0.0.5:8000/v1", "apiKeyEnv": "LAB_KEY" }
  ]
}
```

Most of it is under *Settings* in the page, or `blackwall config motion=off`. `motion` is `auto` (as the system is set),
`full` or `off`; `theme` is `wall`, `midnight`, `slate`, `crimson` or `contrast`.

Logs, saved files and settings stay in `~/.blackwall`. Set `BLACKWALL_HOME` to move it.

## Limits you should know

- **It is not a sandbox.** Blackwall reads a command before it runs. A command built to hide what it does can get past. For code you do not trust at all, use a virtual machine.
- **Sweeping reads of secrets can pass.** `cat .env` asks first. A command that takes in the whole folder, such as `Get-ChildItem -Recurse | Get-Content`, `git add -f .` or `tar czf x.tgz .`, does not, even if a `.env` is in it. In turbo that includes `scp -r . host:`. The same goes for a file name put together while the command runs.
- **Codex does not ask first** in the mode Blackwall uses. Its own sandbox limits it to the project folder. Blackwall judges each step right after it ran and marks it *Happened without asking*. Codex reports no price, so give its runs a token limit, not a dollar limit.
- **Undo has edges.** Not saved: files over 5 MB, links, dependency folders and build folders (`node_modules`, `.venv`, `venv`, `__pycache__`, `.next`, `.turbo`, `.cache`, `target`, `dist`, `build`, `out`, `coverage`, `.gradle`, `.git`, `.hg`, `.svn`, and `Library` and `Temp` of a Unity project). Pushes, network calls and databases cannot be taken back. Saved files are kept for 90 days after a run was last used.
- **20,000 files per folder.** In a larger one Blackwall neither watches nor saves the rest, deepest folders last, and says so when the run starts. Start it in a smaller folder to have all of it covered.
- **A list shows what held at the end of a run.** Open the run to have its files compared with the disk again.
- **Cells share dependencies.** `node_modules` and virtual environments are linked, not copied. An install inside a cell changes your real folder.
- **The optional page link uses a private name** such as `1f3c….localhost` and works once. Chrome, Edge and Firefox know such names. For another tab or browser, run `blackwall` again.
- **The Eye depends on the terminal.** Windows Terminal shows all of it. A classic CMD window has fewer characters and at most the colours it reports, so the Eye is plainer there. Where the mouse cannot be read, the Eye looks around by itself. Without colour, in a pipe, in CI or with `NO_COLOR` there is a plain still, or nothing.
- **A plugin is not sandboxed** once you switched it on. It runs with your rights.
- **Proven means the checks passed.** They can still miss what matters.
- Built on Windows 11 and tested there and on Linux (Debian). CI runs the tests on macOS as well, but nobody has worked with it there yet: please report what breaks.

## More

[CONTRIBUTING.md](CONTRIBUTING.md) says how to build on it. [DESIGN.md](DESIGN.md) has the shape and the promises it must keep,
[docs/RESEARCH.md](docs/RESEARCH.md) the needs behind it, with sources. Found a way around the wall? [SECURITY.md](SECURITY.md).

[MIT](LICENSE). Blackwall is not made or endorsed by Anthropic, OpenAI or CD PROJEKT RED.
