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

Before `npm run ready` or `npm run e2e:phone:night` copies commits, it
checks each build address against `toolroll-build-copies` beside the hook.
If any are missing, it stops before copying and prints the file and the exact
lines to add. Check that you own those folders, then add each address on its
own line. The tools never add entries. Only an exact match lets a push to a
build copy through without checks. GitHub addresses are never eligible.

The hook checks each pushed branch commit against its remote tip or, for
a new branch, its fork from `origin/main`. It ignores tags, deletions and
uncommitted edits. Fetch first to update the rules and budgets it reads
from `origin/main`. **The hook runs pushed code on your computer**, including
build scripts, Rust workspace code and tests. Only push code you trust.
The hook builds in separate folders and uses main's checks to judge the
result. This separation is not a sandbox. The hook keeps failed tool logs under `toolroll-pre-push/evidence/` in Git’s hooks
folder.

The check reports missing `Gate-change:` trailers, including those needed
when you commit local changes. Changes to `tui/`, the engine API or its
fixtures, or the Rust workflow run formatting, Clippy and workspace tests
in that order. The hook and local `ready` runs reuse one Cargo build folder
across worktrees. Each remote machine reuses its own. The checks print
the folder so you can clear it when no build is running.
Browser and server changes run the full wire budgets, which can take minutes
and need loopback access. They also build the console and visit each page
once in Playwright's Chromium, to compare its bytes and requests with
`test/perf/speed-ceilings.json`. Nothing is timed. The hook doesn't repeat
either check for files that already passed. A change to the iPhone app, its
journeys or the server's words also checks that every label the journeys look
for still exists, which takes two seconds.

When Toolroll itself pushes a finished task, the hook runs inside its guard,
beside programs it can't trust. It then writes nothing, reads the commits from
Git, and uses the rules installed with it, so refresh it when main's rules
change. It leaves out the page budgets, and refuses Rust changes. For the
complete local checks, run `npm run check:push`.

`npm run ready` runs guard checks first on your last commit against
`origin/main`. A failed commit or quick check stops the run before tests.
Then it runs the tests and journeys once, including data limits, page sizes,
and the Mac and iPhone builds and tests when they change. A changed screen
brings the iPhone journeys that use it. Changes to shared controls add the
smoke journeys too. A release branch runs them all.
It lists all failures and says which checks only GitHub can settle. `npm run check:push` warns when
the proof is missing, the code or main has changed, or the run covered
less than the branch needs. Add `-- --plan` to see what
would run, or `-- --repeat 5 src/a.test.ts` to run tests you name five more
times after fixing a timing issue.

The proof is about the code, and squashing or rewording a commit keeps it. The
commit's own message can still fail, so run `npm run ready:commit` on the exact
commit you are about to push. It runs guard checks and gate changes with
`main`'s copy of the rules, as GitHub does, and looks for private names in the
lines, file names and messages of every commit in the push: your account, your
computers, and any words listed under `private` in the machines file. Taking a
name out in a later commit isn't enough, so squash. `ready` and `check:push`
run it too.

It uses your computer alone unless `~/.config/toolroll-ready/machines.json`
names more. Another machine needs SSH without a password, and Node in one of
the folders in `path` (relative to `folder`). Each machine runs one `ready` at
a time, and everything stays in the `ready` folder inside `folder`.
If GitHub uses one of these machines as its own runner, `ready` warns you while
a job runs there, because its load can fail that job.

```json
{
  "machines": [
    { "name": "this Mac", "folder": "~/.cache/toolroll-ready", "workers": 12, "sideBySide": 2 },
    { "name": "second Mac", "host": "builder", "folder": "~/toolroll-builds", "workers": 5, "path": ["node/bin"] }
  ]
}
```

`sideBySide` is how many parts may run at once there (tests beside journeys).
`env` sets variables for the tests, and `node26` names the folder of a Node 26
to test SQLite with. `iphone` is the ID of a Simulator there; without one, no
iPhone journey runs and `ready` says so. A new pull-request check must be added to
`scripts/ready-checks.mjs`; a test fails until it is.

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
