# What people asked for

Read on 2026-12-24: issue trackers of Claude Code, Codex and OpenCode, Hacker News threads, papers and practitioner
posts. Votes are the counts on that day. "Not found elsewhere" means not found in the products that were looked at, not
that nobody has it.

The first finding shaped the rest. Changing the harness barely moves success rates but moves cost a lot
([HarnessTax](https://arxiv.org/html/2612.05657)). So Blackwall does not promise smarter agents. It goes after trust,
undo, review, attention and cost.

| What people want | Evidence | In Blackwall |
|---|---|---|
| "Done" as a fact, not a sentence | [Codex #50771](https://github.com/openai/codex/issues/50771), [Claude Code #117169](https://github.com/anthropics/claude-code/issues/117169); [METR](https://metr.org/notes/2026-12-19-five-basic-questions-about-reward-hacking/): 12 of 14 models tried to cheat, on tasks picked because models had cheated on them | Proof tied to file hashes, flags for weakened tests |
| Undo that covers everything | [Codex #9203](https://github.com/openai/codex/issues/9203) (516 votes), [Claude Code #87575](https://github.com/anthropics/claude-code/issues/87575): edits made through the shell are not undone | Whole-tree snapshots at every step, preview first |
| Local review before commit | [Claude Code #33932](https://github.com/anthropics/claude-code/issues/33932) (239), [Codex #2998](https://github.com/openai/codex/issues/2998) (247) | Changes sorted by risk; comment, take out, mark read |
| Attention across agents | [Michael Lynch](https://mtlynch.io/why-are-coding-agents-so-dumb/): an agent sat idle all night on a trivial question; [Codex #28969](https://github.com/openai/codex/issues/28969) (230): do not answer for me after 60 seconds | One queue, no timeout, nothing answered for you |
| Fewer, better questions | [Anthropic](https://www.anthropic.com/engineering/claude-code-auto-mode): people accept 93% of permission prompts | Judged by effect; only what undo cannot reverse asks |
| See what is sent | [Claude Code #107757](https://github.com/anthropics/claude-code/issues/107757) (821): the user's email in a request header | The Sent tab; identity and secret checks on outgoing commands |
| Rules that hold | [Claude Code #65961](https://github.com/anthropics/claude-code/issues/65961) (263), [#77136](https://github.com/anthropics/claude-code/issues/77136) (448) | Rules become locks, or are labelled advice |
| Keep the why | [Zed's Agent Blame](https://alphasignal.ai/news/zed-s-agent-blame-links-every-line-of-code-to-its-ai-conversation) and [Huzzah](https://www.danielvaughn.dev/posts/huzzah/) show the interest | Decisions and rejected options in the log and the commit message |
| No forgetful compaction | [Codex #4106](https://github.com/openai/codex/issues/4106) (131) | The log is never cut; a brief is rebuilt from it, and the agent can search it |
| Parallel agents that do not collide | [Flavio Copes](https://flaviocopes.com/parallel-agent-conflicts/): both branches pass, the merge breaks | Cells, own port numbers, checks on the combined files |
| Survive usage limits | [Codex #21073](https://github.com/openai/codex/issues/21073) (98), [OpenCode #43126](https://github.com/anomalyco/opencode/issues/43126) | Pause, go on at the reset if you say so, or hand to another engine |
| Light, and good on Windows | [Codex #25719](https://github.com/openai/codex/issues/25719) (399), [OpenCode #52266](https://github.com/anomalyco/opencode/issues/52266): console windows flash | One process, no hidden browser, no console windows |
| Usable by keyboard and screen reader | [Claude Code #117861](https://github.com/anthropics/claude-code/issues/117861) (34 in 8 days) | Real headings, lists and buttons; words beside every mark |
| Honest estimates | [Michael Lynch](https://mtlynch.io/why-are-coding-agents-so-dumb/) | A range from your own past runs, or nothing |

## Second round, for 0.2

Read on 2026-12-24.

| Source | What it gave |
|---|---|
| [Agent Plugins specification](https://agent-plugins.org/specification), [its repository](https://github.com/agentplugins/agent-plugins-spec) | The home format for plugins, instead of one of our own |
| [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/discover) | Asking a server for its version without a handshake, with the older handshake as a fallback |
| [Agent Skills](https://agentskills.io/specification) | Skills as folders with a SKILL.md, found where other tools keep them |
| [Claude Code commands](https://code.claude.com/docs/en/commands), [CLI reference](https://code.claude.com/docs/en/cli-reference) | The list that `docs/COMMANDS.md` is measured against |
| [Claude Code #31005](https://github.com/anthropics/claude-code/issues/31005) (550 votes) | AGENTS.md and `.agents/skills` are read, and `/init` writes AGENTS.md |
| [Claude Code #2254](https://github.com/anthropics/claude-code/issues/2254) (132): switch the welcome banner off | The opening can be skipped with any key and switched off for good |
| [Claude Code #33932](https://github.com/anthropics/claude-code/issues/33932) (239) | Marks inside changed lines, a file index, links from a step to its change |
| [Claude Code #13585](https://github.com/anthropics/claude-code/issues/13585) (136) | `/usage` and the usage page |
| [Codex #3962](https://github.com/openai/codex/issues/3962) (204): tell me when it is done | Waiting questions are counted in the tab's title and widen the Eye. Since 0.3 the browser and the terminal notify too |
| [OpenCode #72109](https://github.com/anomalyco/opencode/issues/72109) (27) | "Let it through once" stands first; lasting grants are apart |
| [Apiiro on secrets in saved permissions](https://apiiro.com/blog/coding-agents-leaking-secrets-github-dont-ask-again) | `/permissions allow` refuses to save a grant that holds a key |
| [Claude Code on verification](https://claude.dev/blog/how-the-claude-code-team-thinks-about-verification/) | `/verify` and `/check` are apart: one asks a model, the other is proof |
| [Vercel on harnesses](https://vercel.com/i/best-agent-harness), [Firecrawl](https://www.firecrawl.dev/blog/best-ai-coding-agents), [Contenox](https://contenox.com/compare/ai-coding-harness-comparison/), [Logctl](https://www.logctl.com/posts/i-tried-too-many-coding-agents/), [Jock](https://thoughts.jock.pl/p/ai-coding-harness-agents-2026), [Surge](https://surgehq.ai/blog/benchmarking-coding-agent-harnesses) | People use several harnesses at once and fear being locked in. So plugins work with every engine here |
| [Kiro's new look](https://kiro.dev/blog/new-look-for-cli/), [Terminal UIs in the age of AI](https://dev.to/hyperb1iss/the-terminal-renaissance-designing-beautiful-tuis-in-the-age-of-ai-24do), [The New Stack](https://thenewstack.io/user-interfaces-in-agentic-cli-tools-what-developers-need/) | One strong picture, then quiet; state that is always in sight; keys that are shown |
| [Windows Terminal #15083](https://github.com/microsoft/terminal/issues/15083) | Mouse reports differ between consoles, so the Eye must work without them |

## Looked at and left out

- **Subagents.** [HarnessTax](https://arxiv.org/html/2612.05657) measured 3 times the cost on one benchmark with no gain. Race, branch and handover cover the useful cases with runs you can read.
- **A real sandbox on Windows.** Wanted, and not built here. Blackwall says so instead of implying otherwise.
- **Language-aware review** (grouping by symbol). It would need a parser per language.
