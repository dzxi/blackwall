# Security

Blackwall stands between a coding agent and your computer, so a way around it matters.

## Report a problem

Please report it privately: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a
public issue for it. Say which version (`blackwall --version`), which system, and the exact command, request or file that shows it.
`blackwall demo` needs no account and makes a good stage.

Only the newest version gets fixes.

## What counts

- a tool call that the wall lets through although a rule, a protected file, a read-only run, the host scope or the default policy should have held or stopped it, in a form an agent would plausibly write
- a way for an agent, a web page or another user of the computer to answer questions, switch on turbo or trust, read the token, or reach the local server
- anything of a project or plugin that runs before you said yes
- undo that loses your own work, or a "proven" that no passing check stands behind
- a secret that ends up in the log, on the page or with a model although Blackwall knew it as one

## What is known, and not a vulnerability

Blackwall reads commands. It is not a sandbox, and the README says so under *Limits*. These are known:

- a command built to hide what it does, or a script that does harm when it runs
- a command that takes in the whole folder, or puts a file name together while it runs, can read a `.env` unasked
- turbo asks nothing about deletes deeper in other folders, the network and installs: that is what it is for
- a program that ignores the proxy variables goes past the airlock (raw sockets, `nmap`, Windows PowerShell 5)
- Codex reports its steps after the fact
- a plugin you switched on runs with your rights

Better detection of these is welcome as an ordinary issue or pull request.

## Testing others

The bug bounty tools here are for targets you are allowed to test. Scope and airlock help you stay inside a program's rules.
They do not replace reading them.
