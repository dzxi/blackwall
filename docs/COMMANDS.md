<!-- Made by "npm run docs" from src/commands.ts. Do not edit by hand. -->
# Commands

One table for the page, the terminal and scripts. Compared with the command list of Claude Code as published on 2026-12-24:
<https://code.claude.com/docs/en/commands>, <https://code.claude.com/docs/en/cli-reference>, and the help of the installed version 2.1.358.

"Supported" means that Blackwall does it itself, with whichever engine you use. Nothing here comes from a Claude Code account or carries over from one.

| | Commands | Names with aliases |
|---|---|---|
| Fully supported | 13 | 19 |
| Partially supported | 42 | 57 |
| Requires additional configuration | 2 | 4 |
| Unavailable | 68 | 77 |

## Commands that Claude Code has too

| Command | Also | Support | What it does here | Difference, or what to use instead |
|---|---|---|---|---|
| `/init [what matters]` |  | Partially supported | Write AGENTS.md, the instructions agents read first | Writes AGENTS.md, which Claude Code, Codex and others read, instead of CLAUDE.md. No interactive setup of skills and hooks. |
| `/plan <description> \| go \| open` |  | Partially supported | Have a plan made before anything is changed | The run is read-only at the wall, not only by instruction. /plan go lifts that and carries the plan out. There is no plan file; /plan open shows the last text. |
| `/goal [condition \| clear]` |  | Partially supported | Keep the agent working until something is true | The agent itself reports whether the goal is met, after at most 10 rounds; Claude Code has a second model judge it. Your checks run every round and decide what counts as proven. |
| `/loop [interval] <prompt or command> \| list \| stop [number]` | `/proactive` | Partially supported | Repeat a prompt or command while Blackwall is open | Without an interval it repeats every 10 minutes; the agent does not pace itself. At least 1 minute apart, 100 times or 7 days at most. A turn is skipped while the last one still works. |
| `/btw <question>` |  | Partially supported | Ask something on the side without adding to the conversation | A read-only run of its own that knows the conversation from its log. It may read files, which Claude Code's side questions cannot, so it takes a little longer. |
| `/code-review [low\|medium\|high\|xhigh\|max] [--fix] [--include-nits] [branch\|path]` | `/review` | Partially supported | Look for bugs in the current changes | One agent and no fleet of reviewers; "ultra", --comment, --max-findings and pull request numbers are not supported. Without --fix the wall keeps it from changing files. |
| `/security-review [branch\|path]` |  | Partially supported | Look for security holes in the current changes | One agent that follows its own instructions, read-only at the wall. |
| `/simplify [target]` |  | Partially supported | Make the changed code simpler, same behaviour | One agent instead of four reviewers. |
| `/verify [what]` |  | Partially supported | Have the program started and the change tried out | No recipe is remembered between runs. For the checks of the project use /check, which needs no model. |
| `/run [what to try]` |  | Partially supported | Have the program started and used once | No recipe is remembered between runs. |
| `/deep-research <question>` |  | Partially supported | Answer a question from the web, with sources | One agent instead of many. Needs an engine that can search the web: Claude Code or Codex. Others say that they cannot. |
| `/clear [name]` | `/new` `/reset` | Fully supported | Start a new conversation |  |
| `/resume [run id or words of its title]` | `/continue` | Fully supported | Go on with an earlier run |  |
| `/rename [name]` |  | Fully supported | Name this conversation | Without a name it is taken from your last message, not written by a model. |
| `/branch [name]` |  | Partially supported | Try another direction from here; this conversation stays as it is | The branch works in its own copy of the files, so both can go on. It knows the conversation from a brief of the log and starts with your next message. |
| `/fork <task>` | `/subtask` | Partially supported | Send a copy of this conversation off with a task, and stay here | The copy works in its own copy of the files and knows the conversation from a brief of the log. Its result does not flow back by itself: look at it and use /bring-back. |
| `/compact [what to keep in mind]` |  | Fully supported | Let the engine start fresh from a brief of the log | The brief is put together from the log, word for word where it matters, and costs no model call. It goes out with your next message. |
| `/recap` |  | Partially supported | This conversation in one line | Made from the log, not written by a model. |
| `/copy [N]` |  | Partially supported | Copy the last answer, or the Nth last | Copies the whole answer; there is no picker for single code blocks. |
| `/export [filename]` |  | Fully supported | Save this conversation as plain text |  |
| `/context` |  | Partially supported | What fills the memory of the engine | The total comes from the last model call; the parts are estimated from the log at 4 characters per token. |
| `/tasks` | `/bashes` `/list-agents` `/peers` | Partially supported | What is working right now | Lists runs, side questions and loops. Commands an agent left running in its shell are not listed one by one. |
| `/stop [run id \| all]` |  | Fully supported | Stop the run |  |
| `/background [prompt]` | `/bg` | Fully supported | Leave the run working and start something else | Every run works inside the Blackwall process, so nothing has to be detached. It stops when that process ends. |
| `/cd <folder>` |  | Partially supported | Work in another project | Starts a new conversation there. A run belongs to one folder, so that undo covers all of it. |
| `/diff` |  | Partially supported | What this run changed | Shows what the run changed. Without a run: the uncommitted changes git knows. |
| `/rewind [step] [--force]` | `/undo` `/checkpoint` | Partially supported | Put the files back to how they were after a step | Also takes back what shell commands did to files. The conversation is not cut; the agent is told what was taken back. Files you edited since are left alone without --force. |
| `/config [key=value ...]` | `/settings` | Partially supported | See or change your settings | Blackwall has its own, shorter list of settings. |
| `/model [model \| default]` |  | Partially supported | Which model the engine should use | Holds for this conversation and new ones in this window. Which engine runs it is a choice of its own: /engine. |
| `/effort [low\|medium\|high\|xhigh\|max\|auto\|status]` |  | Partially supported | How hard the model should think | No "ultracode". Engines without such a setting ignore it. |
| `/permissions [allow <command> \| remove <number>]` | `/allowed-tools` | Partially supported | What agents may do without asking | You can only allow what Blackwall has asked about before, so a typing mistake cannot open a door. Deny and ask rules are written as rules of the project. |
| `/fewer-permission-prompts` |  | Partially supported | What you were asked about most, to allow for good | Counted from the log. It changes nothing by itself. |
| `/output-style [style]` |  | Partially supported | How the agent writes | Five styles built in; files with own styles are not read. |
| `/memory` |  | Partially supported | Which instruction files the agent gets | Shows them; edit them in your editor. There is no memory that writes itself. |
| `/privacy-settings` |  | Partially supported | What leaves this computer | There is no account here, so there is nothing to switch on a website. |
| `/login` | `/logout` | Requires additional configuration | Sign in to an engine | Blackwall has no account. Each engine keeps its own sign-in: run "claude auth login" or "codex login" in a terminal, or set ANTHROPIC_API_KEY. |
| `/setup-bedrock` | `/setup-vertex` | Requires additional configuration | Use Claude through Amazon or Google | Set up Claude Code for it; Blackwall starts Claude Code with your environment, so its setting holds here too. Not tested with either. |
| `/plugin [list \| show <name> \| install <folder> \| enable <name> \| disable <name> \| remove <name>]` | `/plugins` | Partially supported | Add and switch plugins | Installs from a folder on this computer; there is no marketplace. Reads Agent Plugins and packages made for Claude Code, Codex, Cursor and Gemini CLI. docs/PLUGINS.md has the details. |
| `/mcp [list \| test <server> \| add <name> <command or url> \| remove <name>]` |  | Partially supported | Tool servers the agents can use | Servers start with each run, so there is nothing to reconnect. No OAuth sign-in; use a header or a variable. Enable or disable the plugin or list a server comes from. Claude Code's own servers are not passed on; /import claude takes them over. |
| `/import [claude\|codex\|gemini\|cursor\|opencode] [--yes]` |  | Partially supported | Take over plugins and tool servers from other tools | Without --yes it only shows what it would do, so --dry-run is the default. Copies plugins and servers. Commands and skills in .claude, .agents, .opencode and .cursor are used where they lie; AGENTS.md and CLAUDE.md are read anyway. Keys are never copied. |
| `/skills` |  | Partially supported | Skills and commands from files and plugins | Switch them together with their plugin; single skills cannot be hidden. |
| `/skill-doctor` |  | Partially supported | What each skill costs, and how often it is used | Sizes are estimated; use is counted from the log of this project. |
| `/hooks` |  | Partially supported | Programs of plugins that run around each step | Shows the hooks of plugins. Hooks in Claude Code's own settings are not run. |
| `/reload-plugins` | `/reload-skills` | Fully supported | Read plugins and skills again | They are read fresh for every message, so this only reports what is there. |
| `/help [command]` |  | Fully supported | All commands, or one of them |  |
| `/usage` | `/cost` `/stats` | Partially supported | What was spent, and how much of your plan is left | Counts what went through Blackwall. Plan limits show once an engine has reported them. |
| `/rate-limit-options` |  | Partially supported | How to go on when a limit is reached | Nothing can be bought from here. |
| `/status` |  | Fully supported | Version, engine, project and state |  |
| `/doctor` | `/checkup` | Partially supported | Find out what is missing or broken | Checks the setup and says what to do; it repairs nothing itself. No "prompt-audit". |
| `/insights` |  | Partially supported | What your runs look like over time | Counted from the log and shown on the usage page; no model writes a report. |
| `/notifications` |  | Partially supported | What needs you | Questions, paused runs and plugins that were switched off. |
| `/changelog` | `/release-notes` | Fully supported | What changed in Blackwall |  |
| `/theme [wall\|midnight\|slate\|crimson\|contrast]` |  | Partially supported | Colours | Five dark themes; wall is obsidian black. The terminal follows your own colours for text. |
| `/focus` |  | Fully supported | Show only what you said, what it answered, and the proof |  |
| `/keybindings` |  | Partially supported | Keyboard shortcuts | Shows them; they cannot be changed yet. |
| `/heapdump` |  | Fully supported | Write a memory snapshot of Blackwall for finding leaks | Goes to the Blackwall folder, not the desktop, because it can hold parts of your files. |
| `/exit` | `/quit` | Partially supported | Leave | In the terminal it ends Blackwall if you started it there. The page can only be closed by you. |

## Blackwall's own

| Command | Also | Support | What it does here | Difference, or what to use instead |
|---|---|---|---|---|
| `/challenge [engine]` |  | Fully supported | Have another engine try to prove this run wrong | Read-only, in a copy of the files, and it sees the changes and findings instead of what the first agent says about them. Without a name it takes an engine of another maker, if there is one. |
| `/race <engine,engine> <prompt>` |  | Fully supported | Give one task to several engines, each in its own copy |  |
| `/handover <engine> [what to do next]` |  | Fully supported | Let another engine go on with this run |  |
| `/redo` |  | Fully supported | Take the last /rewind back |  |
| `/check` |  | Fully supported | Run the checks of the project now |  |
| `/replay` |  | Fully supported | Run the proof of every finding again |  |
| `/report [filename]` |  | Fully supported | Write up the findings that were reproduced, ready to send | Made from findings/*.json and the replays, without a model. Values that look like secrets are blanked; read it before you send it. |
| `/proof` |  | Fully supported | What is proven, and by which command |  |
| `/commit [message]` |  | Fully supported | Commit only what this run changed | Without a message it shows the draft made from the log. It never pushes. |
| `/bring-back` |  | Fully supported | Bring the changes of a copy into your project |  |
| `/discard [yes]` |  | Fully supported | Throw the copy of this run away |  |
| `/rules` |  | Fully supported | The rules of this project, and which of them are enforced |  |
| `/engine [engine]` |  | Fully supported | Which engine starts new conversations |  |
| `/cell [on\|off]` |  | Fully supported | Let new conversations work in a separate copy |  |
| `/turbo [on\|off]` |  | Fully supported | Stop asking before deletes, network use and files outside |  |
| `/scope [add\|exclude\|remove <host...> \| import <file.csv>]` |  | Fully supported | Which computers agents may reach |  |
| `/eye` |  | Fully supported | Look into the Eye again |  |

## Commands from files

Every `.claude/commands`, `.claude/skills`, `.agents/skills`, `.opencode/commands` and `.cursor/commands` entry of the project and of your home folder, and those of plugins that are on, appear under their own name. See [PLUGINS.md](PLUGINS.md).

## Not available

They answer with a sentence that says so, and with the nearest thing there is.

| Command | Also | Support | What it does here | Difference, or what to use instead |
|---|---|---|---|---|
| `/add-dir` |  | Unavailable | Give access to another folder | A run covers one folder, so that undo and proof cover all it does. Files elsewhere can be reached after a question at the wall. |
| `/advisor` |  | Unavailable | Ask a second model for advice | Ending in Claude Code too (January 2027). Use /btw, or /race to compare engines. |
| `/agents` |  | Unavailable | Helper agents | Use /fork for work on the side, or /race. |
| `/autocompact` |  | Unavailable | When memory is compacted | Direct model engines are compacted at 80% by themselves; Claude Code and Codex follow their own settings. /compact does it now. |
| `/batch` |  | Unavailable | Split a large change over many agents | Use /fork for each part, then /bring-back. |
| `/debug` |  | Unavailable | Debug log | Every step is in the log of the run already. See /doctor. |
| `/fast` |  | Unavailable | Faster output | Belongs to a Claude account. Set it in Claude Code. |
| `/color` |  | Unavailable | Colour of the prompt bar | See /theme. |
| `/statusline` |  | Unavailable | Own status line | The status line is fixed. See /status. |
| `/terminal-setup` |  | Unavailable | Shift+Enter in terminals | Not needed: end a line with \ to go on in the next. |
| `/tui` |  | Unavailable | Another terminal renderer | There is one. Without colour or movement it falls back by itself; see /config motion=off. |
| `/scroll-speed` |  | Unavailable | Mouse wheel speed | Blackwall leaves scrolling to your terminal. |
| `/sandbox` |  | Unavailable | Isolate commands from the system | Blackwall asks before risky commands but does not isolate them. /cell keeps the work in a copy of the folder. |
| `/workflows` |  | Unavailable | Watch workflows | There are none. Races show side by side on the page: /race. |
| `/workflow-authoring` |  | Unavailable | Write workflows | There are none. |
| `/ship` |  | Unavailable | Commit, push and open a pull request | Blackwall does not push. /commit commits what a run changed. |
| `/ship:review` |  | Unavailable | Review before shipping | Use /code-review. |
| `/steward` | `/ship:steward` | Unavailable | Watch a pull request | Blackwall does not work with pull requests. |
| `/run-skill-generator` |  | Unavailable | Teach how to start the project | Write it into AGENTS.md; /init does. |
| `/update-config` |  | Unavailable | Change settings by describing it | Use /config key=value. |
| `/plugin-authoring` |  | Unavailable | Reference for writing a mod | Mods change Claude Code's own look. For plugins see docs/PLUGINS.md. |
| `/powerup` |  | Unavailable | Lessons | Use /help, or "blackwall demo" for a run without a model. |
| `/team-onboarding` |  | Unavailable | Guide for new people | Ask for it as a task. |
| `/ide` |  | Unavailable | Editor connections | Your editor can stay open beside it; changes you make are noticed. |
| `/restart` | `/update` | Unavailable | Restart after an update | Leave with /exit and start blackwall again. |
| `/bug` | `/share` | Unavailable | Report a bug | Blackwall has no report service and sends nothing. |
| `/feedback` |  | Unavailable | Send feedback | Blackwall has no report service and sends nothing. |
| `/access` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/artifacts` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/auto-mode-setup` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/autofix-pr` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/big-bets` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/buddy` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/claude-approvals` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/design` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/design-sync` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/desktop` | `/app` | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/eval-builder` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/install-github-app` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/install-slack-app` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/mobile` | `/ios` `/android` | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/motion` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/passes` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/project` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/radio` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/remote-control` | `/rc` | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/remote-env` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/schedule` | `/routines` | Unavailable | Needs a Claude account or Anthropic's cloud | While Blackwall is open, /loop repeats a task. |
| `/slides` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/stickers` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/tags` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/teleport` | `/tp` | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/ultrareview` |  | Unavailable | Needs a Claude account or Anthropic's cloud | Use /code-review max. |
| `/upgrade` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/usage-credits` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/voice` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/web-setup` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/whiteboard` |  | Unavailable | Needs a Claude account or Anthropic's cloud |  |
| `/artifact-capabilities` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/artifact-diagramming` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/claude-api` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/claude-in-chrome` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/chrome` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/dataviz` |  | Unavailable | A skill that comes with Claude Code and is not ours to copy; your own skills work here |  |
| `/pr-comments` |  | Unavailable | Removed from Claude Code too |  |
| `/ultraplan` |  | Unavailable | Removed from Claude Code too | Use /plan. |
| `/vim` |  | Unavailable | Removed from Claude Code too |  |
| `/design-login` |  | Unavailable | Removed from Claude Code too |  |

## Worth doing next

In this order, by how often people ask for it and how much it would take:

1. `/add-dir`: needs snapshots over several folders, so that undo stays complete.
2. `/mcp` sign-in with OAuth, and switching single servers.
3. `/agents` and `/batch`: helpers with their own instructions, on top of forks and copies.
4. `/code-review` for pull requests, by number.
5. `/keybindings`, `/statusline` and own output styles: reading the files Claude Code uses.
6. `/loop` that survives a restart and lets the agent set its own pace.
