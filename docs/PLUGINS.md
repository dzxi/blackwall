# Plugins

A plugin brings skills, commands, tool servers and hooks into Blackwall. They then work with every engine, because
Blackwall serves them itself instead of handing them to one vendor's tool.

The home format is the open [Agent Plugins](https://agent-plugins.org/specification) standard. Packages made for other
tools are read into the same shape, and whatever has no counterpart is named instead of dropped in silence.

## Use one

    blackwall plugin install examples\house-keeper     copy it in; nothing runs yet
    blackwall plugin show house-keeper                 what it brings, and every program it would start
    blackwall plugin enable house-keeper               switch it on
    blackwall plugin disable house-keeper
    blackwall plugin remove house-keeper

The same words work as `/plugin …` in the page and at the prompt, and under *Plugins* in the page.

    blackwall import claude            look at what Claude Code has set up; changes nothing
    blackwall import claude --yes      copy it in, switched off
    blackwall mcp add <name> <command or url>
    blackwall mcp test <server>        start it and list its tools

## What is asked of you, and when

1. **Reading never runs anything.** Listing, showing, importing and installing only read and copy files.
2. **Off until you say yes.** `show`, and the question the page puts, name each program and address before you agree.
3. **Your yes is for exactly these files.** It is tied to a hash of the whole package. One changed byte switches the plugin off, and it says so. A package with a link in it cannot be switched on.
4. **Its tools ask at the wall** like any call that reaches outside. Rules, read-only runs and `/permissions` apply to them.
5. **Keys stay home.** Its programs get a small environment without your keys. A server gets a key only if its settings name it. Keys found in the files of other tools are not copied; the import says which ones to set.

What it does not do: **a plugin's programs are not sandboxed.** Once switched on, a hook or server runs with your rights
and can do what you can. Read what it runs before you say yes.

## Make one

A folder with a `plugin.json`. Everything else is optional.

    my-plugin/
      plugin.json            "$schema" and "name" are needed
      skills/<name>/SKILL.md instructions, called up as /my-plugin:<name> or by the agent
      mcp.json               tool servers
      hooks.json             programs that run around each step

Put it in `~/.blackwall/plugins/`, or for one project in `.blackwall/plugins/`. `examples/house-keeper` is a complete one:
a hook that keeps agents out of generated files, and a notebook server that remembers across runs. It is covered by tests.

A hook gets one JSON object on its standard input and prints nothing, or one JSON object:

| Event | When | What its answer can do |
|---|---|---|
| `SessionStart` | a run starts | `additional_context` goes to the agent |
| `UserPromptSubmit` | you send something | `{"decision":"deny","reason":"…"}` refuses it; `additional_context` is added |
| `PreToolUse` | before a step | `deny` stops the step |
| `PostToolUse` | after a step | `additional_context` goes to the agent |
| `Stop` | the agent stops | `{"decision":"continue","reason":"…"}` sends it on |

`PLUGIN_ROOT` is the plugin's folder and `PLUGIN_DATA` a folder of its own that survives updates. A hook has 60 seconds.
**A hook that crashes or answers nonsense is reported in the log and has no say**, so do not use one as your only lock:
write a rule in `blackwall.json` for that.

## Life of a plugin in a run

    found -> read (problems listed) -> you switch it on -> run starts: hash checked again
      -> servers start and list their tools -> SessionStart -> steps with their hooks -> Stop -> servers are ended

A server that cannot start is named in the log, and the run goes on without it. Plugins are read fresh for each message,
so `/reload-plugins` only reports.

## What works, from where

Checked on 2026-12-24 on Windows 11. **Checked** means with real files or programs, beyond the tests.

| | Skills | Commands | MCP servers | Hooks | Checked |
|---|---|---|---|---|---|
| **Agent Plugins** 1.x | Supported | not in the standard | Supported | Supported, all five events | the example, in a real Claude Code run |
| **Claude Code** plugins | Supported | Supported | Supported | Partial: the same five events, `command` hooks only | 7 published packages read with no problem |
| **Codex** plugins | Supported | – | Supported | Partial, as above | import of a real setup |
| **Gemini CLI** extensions | Supported | Supported (`.toml`) | Supported | Not supported | only made-up packages |
| **Cursor** plugins | Supported | Supported | Supported | Not supported | only made-up packages |
| **OpenCode** | from `.agents`, `.claude` | Supported | Supported, by import | JavaScript plugins: incompatible | import of a real setup |
| `.mcp.json` of a project | – | – | Supported, after your yes | – | `@playwright/mcp`, `context7`, a local server |

Skills and commands in `.claude/`, `.agents/skills`, `.opencode/commands` and `.cursor/commands`, in the project or your home
folder, are found without installing anything. They are texts; they run nothing by themselves.

**MCP**: version 2026-07-28 and the older handshake versions, over stdio and streamable HTTP. Only *tools* are used.

| Engine | Skills | Tools of servers | Hooks |
|---|---|---|---|
| Claude API, local models | yes | yes | yes |
| Claude Code | yes, through a bridge | yes, through the bridge; one real call made | yes |
| Codex | yes, through a bridge | connects and lists them; **no real call made yet** | `PreToolUse` cannot stop a step, since Codex does not ask first |

### Partly, planned, and not

| | State |
|---|---|
| MCP sign-in with OAuth | Planned. A server that asks for it is named as such; servers with a key in a header work |
| Switching single servers or skills | Planned. Today a plugin is on or off as a whole |
| Helper agents, output styles in packages | Planned, in this order. Listed as "cannot use" until then |
| MCP resources, prompts, sampling, elicitation | Not used |
| The old SSE transport | Not supported, and refused with that reason |
| Marketplaces and installing from an address | Not supported. Clone it, read it, then install the folder |
| Themes, language servers, modules that change another tool's window | Incompatible: they are made of that tool's parts |
| Plugins written as code for OpenCode or Pi | Incompatible: they need that tool's own program inside |

Anything not in these tables is unverified. If a package is read wrongly, `blackwall plugin show <name>` lists what was
left out and why.
