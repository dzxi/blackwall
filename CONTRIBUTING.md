# Contributing

    npm ci
    npm run demo          two scripted agents, no account needed
    npm test              needs no network and no model
    npm run typecheck

You need Node 24 or newer. It runs the TypeScript directly, so there is no build step.

- [DESIGN.md](DESIGN.md) has the shape and the promises that must always hold. [docs/BUILD.md](docs/BUILD.md) has the house rules and what each file owns.
- Keep a change as small as it can be, and bring a test that fails without it.
- The standard library comes first. A new dependency needs a very good reason: there is one, and that is a feature.
- Text for people is short and plain. Say what happened and what to do next.
- After a change to a command, run `npm run docs`.
- `install.cmd` fetches only what running needs, so run `npm ci` again after it.
- The wall got something wrong? A single command and the verdict you expected is a complete report. Most of the tests for it are lines in `test/rules.test.ts`.

Security problems go the private way: [SECURITY.md](SECURITY.md).
