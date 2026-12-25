# Changelog

## 0.3.0 (2026-12-25)

**Turbo.** One switch stops the questions for deletes, network use and files outside: `Shift+Tab` at the prompt, `Alt+T` on the
page, `--turbo` for scripts. Your rules, protected files, secrets, the home folder and system folders still stop.

**Trust.** Blackwall asks once per folder before anything there is read or run, and lists what could start programs.

**Host scope.** `/scope` holds the hosts a project may reach, or reads them from a program's scope file. Scanners aimed elsewhere are refused.

**Airlock.** With a scope set, what the agent's programs send goes through a proxy on your computer that knows the scope. A redirect
or an address put together by a script stops there too, and the log lists every host that was reached. It hands on to Burp or another HTTP proxy you use.

**Findings.** Replay proof runs each finding and its control again. `/report` writes up the ones that held. `/challenge` lets another
engine try to prove a run wrong. A tripwire stops a run that touches a planted key.

**Files by name.** `@` completes files at the prompt and on the page. A system notification or the bell tells you when a run waits or ends.

**Honest checks.** A check that timed out or could not start is *not run* instead of failed. The agent is told which checks will run and sees each flag once.

**Looks.** Obsidian black, five themes, a wall that never stands still, and in the terminal the Eye on top, the prompt at the foot and text you can select.

**Installing** with `npm install -g` works.

**Closed holes.** A `.claude/settings.json` in a project could switch off the hooks that bring Claude Code's calls to the wall. They stay
on now, a step that did not ask stops the run, and changing engine settings is a question. `-c` with `--read-only`, `--limit`, `--model` or
`--turbo` ignored the option; now it holds, and an option that would do nothing is an error. An agent could type `blackwall config` or
`blackwall -p --turbo` itself; that is refused, in its commands and in programs it starts. On Windows, a `node.cmd` or `git.exe` lying in a
cloned folder ran before the trust question; programs are now started by their full path. Excluded hosts of a type Blackwall did not know were
dropped from a scope file without a word. The wall reads far more of the shell now: wrappers and their options, `xargs` and `find -delete`,
commands inside git, PowerShell scripts, uploads by `scp`, `aws` or `gh`, `/dev/tcp`, address ranges. `cat -n .env` passed where
`cat .env` asked; every reader's options are known now. No agent may change `~/.blackwall` in any mode, nor read its key through a link. A command, a file name or an
agent's text could be drawn turned around, or run over to your side of the page and pass for a check result; both are over.

**Steadier.** A command that names 3,000 files is judged in under a second. Two starts at the same moment share one process, and a finished `-p` no longer ends the run of another, nor an open prompt. A question ends with its run.
A missing saved copy no longer breaks the list of all runs. Checks longer than five minutes work from the command line. A finding that failed is
not covered up by passing checks or by a second one with its title. Without Git Bash, checks that use npm run in PowerShell.
In folders with more than 20,000 files, files that only moved past that limit are not shown as changed. On the page, the buttons of a question
stay in reach at every size, drafts survive a look at another page, turbo counts for the run you chose it for, and nothing moves when movement is off.

## 0.2.0 (2026-12-24)

**The Eye.** Blackwall opens with an eye whose slit is the wall. On the page it follows the pointer; in the terminal it
follows the mouse where that works. Any key skips it. `/config intro=off` ends it for good, `/config motion=off` stops all movement.

**A new page.** Map of a run: every call, how it met the wall, and the files it touched, drawn from the log. Usage, plugins and
settings have pages. Ctrl+K finds everything. Changed words are marked inside changed lines.

**A prompt in the terminal.** `blackwall` opens the page and a prompt side by side. `blackwall chat` is the prompt alone,
`blackwall -p` answers once for scripts.

**Commands.** The same slash commands in the page, the prompt and scripts, with completion and help. `docs/COMMANDS.md`
compares each one with Claude Code.

**Plugins.** Skills, commands, MCP servers and hooks in the open Agent Plugins format, or from packages made for Claude Code,
Codex, Cursor and Gemini CLI. Off until you switch them on. `docs/PLUGINS.md` has what works and what does not.

**Windows.** `.\install.cmd` gives you `blackwall` in every terminal, without touching PATH or the PowerShell policy.
`blackwall doctor` finds out what is missing.

## 0.1.0

First version: the wall, proof, undo, cells, race, handover.
