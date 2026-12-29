# Contributing

Toolroll is small on purpose: Node ≥ 22.20 (22.23+, 24.21+ or 26 recommended), a short list of pinned runtime
dependencies, one SQLite file, and a design document that says no more often
than yes.
Contributions that fit that shape are very welcome.

For web changes, check the [page timings and transfer limits](docs/speed.md).

## Getting set up

```sh
git clone https://github.com/ap9000/toolroll && cd toolroll
npm install
npm run check:quick   # typecheck plus the tests named after the files you changed
npm run dev -- --help # run the CLI from source
```

`npm run check:quick` is the loop to use while you work: it runs the
typecheck and only the tests named after your changed files
(`src/foo.ts` runs `src/foo.test.ts` and `src/foo.*.test.ts`), plus the
attack suite when a security-critical file changed. `npm test` runs the
whole fast unit tier, `npm run test:all` adds the slow one, and
`npm run typecheck` is the typecheck alone.

There is nothing else — no services to start, no env file to copy. Tests
create their own temporary databases and repositories and clean up after
themselves.

## Before pushing

Run `npm run check:pre-push` to check changes since the fork from
`origin/main` (or `main`), including local edits and new files. Use
`npm run check:pre-push -- --base <ref>` for another base.

To opt in once per clone, run this from a trusted, up-to-date `main`
after installing dependencies.

```sh
npm run hook:pre-push -- "$(git rev-parse --git-common-dir)"
```

This installs only a local `pre-push` hook and a private copy of its tools
in Git’s default hooks folder. It refuses to replace an existing hook.
Neither this command nor `npm install` changes Git configuration. If you
previously set a custom hooks path, restore the default yourself first.
Remove `pre-push` and `toolroll-pre-push/` from that folder to uninstall
or before refreshing the tools.

The hook checks each pushed branch commit against its remote tip or, for
a new branch, its fork from `origin/main`. It ignores tags, deletions and
uncommitted edits. Fetch first to update the rules and budgets it reads
from `origin/main`. Wire tests run the pushed application code. The hook
keeps failed tool logs under `toolroll-pre-push/evidence/` in Git’s hooks
folder.

The check reports missing `Gate-change:` trailers, including those needed
when you commit local changes. Rust changes need Cargo for formatting.
Browser and server changes run the full wire budgets, which can take minutes
and need loopback access. For the complete local checks, run `npm run check:push`.

`npm run check:clean` checks the same changelog and source rules across the
tree. If you include `## Unreleased`, put it first. Inject a clock,
keep work inside `transact` and `savepoint` synchronous, and page unbounded
reads. Explain unavoidable time reads on the same line with
`// wall-clock: <reason>`.
Lower the corresponding count in `scripts/review-baseline.json` when it
falls, removing zero entries. New files start at zero. Rule 6 compares
both counts with the base branch. Disclose any increase or new allowance
with a `Gate-change: scripts/review-baseline.json — <reason>` trailer.

## What makes a change land

**Every promise is a test.** Security rules, migrations, data integrity and
contracts each have one ([docs/TESTING.md](docs/TESTING.md) says which kinds are kept); a fix that
breaks one of them adds a case to that rule's table, and wording or layout gets
none. Fakes are preferred over mocks — most
of the suite drives real SQLite databases and real git repositories in temp
directories, and the unattended stretch is one end-to-end test
(`src/unattended.slow.test.ts`) that queues twelve tasks and walks away.

**Fail closed.** Where a fact is not established, the code refuses and says
why, rather than guessing. A new adapter that cannot verify an endpoint
should refuse the operation, visibly — see how the GitHub adapter treats
`addEdge`.

**No new runtime dependency** without a conversation first. There are 13
today, plus one optional (`@lydell/node-pty`), listed in `package.json`;
Node's standard library (`node:sqlite`, global `fetch`, `WebSocket`) covers
the rest, and a new one has to earn its place over it.

**Security-sensitive paths need care.** Approval nonces are minted only on
screens that restate the digest-bound terms; credentials never appear in
URLs, the database, or logs; anything an agent's environment can see is
scrubbed of tokens. If your change touches approval, pairing, grants, or
spawning, expect review to be slow and specific.

## End-to-end flows check

`npm run e2e:flows` checks flows end to end with nothing stubbed: a throwaway
instance (the real CLI, console and worker) on a scratch repository, driven
through a real browser, with real Claude turns for the lead and one real
build. It needs `claude` and `gh` logged in and Playwright's Chromium, takes
about seven minutes, and writes `report.md`, screenshots and both logs to
`output/e2e/`.

## Screens check

For any change to how something looks, run `npm run screens` and review the contact sheet it prints (`index.html`): the
iPhone app in its demo, the Mac windows rendered offscreen with demo data, and the web console from `toolroll demo`, each
screen in light and dark (web also at phone width). `--only ios,mac,web` narrows it, `--out DIR` keeps the shots, and
`--keep-build` keeps the iPhone build for a faster next run. It uses its own Simulator (`toolroll-screens`) and a
throwaway demo, so it touches nothing of yours. Mac settings forms and the sidebar list draw blank offscreen; check those
in the running app.

## Writing a provider adapter

The most useful contribution surface, with two ways in. An agent that speaks
the Agent Client Protocol needs only a row in `src/acp-agents.ts` (its name,
binary, argv and sign-in command); the shared transport and a conformance
check against the installed binary do the rest. Any other agent gets its own
adapter: `src/provider.ts` is the only module
that names an agent binary: an adapter supplies argv builders for build,
plan, and repair invocations, an envelope parser for the tool's output
stream, timeout clamps, and an identity probe. `src/provider.test.ts` shows
the argv snapshots expected of each; `src/invoke.slow.test.ts` holds the
architecture rule that keeps spawning confined to `src/invoke.ts`. Copy the
`codex` adapter as a starting point — it is the smallest complete one.

## Reporting bugs

`toolroll --json` output, the command you ran, and what you expected
are usually enough. For daemon issues, `toolroll daemon logs` names
the file to attach. Never include an approver token, bot token, or webhook
URL in an issue — rotate anything you pasted by accident.

## Conduct

Be kind, assume competence, argue about the design rather than the person.
