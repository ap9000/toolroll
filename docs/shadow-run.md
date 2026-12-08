# Shadow run

A shadow run starts an **unpublished build's worker** against this computer's **real setup**: a fresh copy of the live
database, the real project repositories, the real watch loops and build lanes. A fence keeps it from changing anything.
Use it to test a fix on the owner's real data before anything is released, instead of publishing a release to find out.

```sh
node scripts/shadow-run.mjs --build <worktree> --minutes 5
node scripts/shadow-run.mjs --help
```

`<worktree>` is a checkout of the candidate with `npm run build` done (`dist/`) and `node_modules` (a symlink to a
shared one is fine). The live database is found the way Toolroll finds it (`TOOLROLL_DB`, else the config folder), or
pass `--live-db <file>`. `--out <dir>` picks where the throwaway folder goes (default: the temp folder); `--keep` keeps
the database copy and what the candidate wrote beside it; `--runner <name>` picks a builder other than the freshest live one.

## When to use it

- Performance work: event-loop freezes, slow passes, hot queries, anything that only shows on real data.
- Any fix to live behaviour of the worker: watch loops, build lanes, reconcile, housekeeping.
- Before asking for a release that claims to fix something the owner saw live.

**Reproduce on the current release first.** Make a worktree at `main` (the released code), build it and shadow-run it.
If the live symptom doesn't show, the shadow is missing something: find out what differs from live and fix the shadow
before trusting any candidate's numbers. Then run the candidate the same way, with the same minutes, and compare.

## What it does

1. Copies the live database through a read-only connection (`sqlite3 'file:…?mode=ro' .backup`) into a throwaway
   folder, with the saved project list and per-project concurrency beside it.
2. Inside the fence, the candidate's own store opens the copy (its migrations run on the copy only) and takes over the
   live builder's name there as a restarted `up` would, bound to the same projects. Runs the live builder had open
   are recovered in the copy, as after a restart.
3. Starts `dist/up-role-child.js worker` inside the fence and sends it the start message `up` sends: the real worker
   code path on every real project, for N minutes from the moment it is ready.
4. Records every `event loop blocked for Xs (labels)` line the worker logs (its own monitor, `src/loop-lag.ts`, the
   same lines the live service log shows).
5. Stops the worker (the parent's stop, then its own process group, proved gone) and deletes the copy and everything
   the candidate wrote beside it (`--keep` keeps them).

## The fence

macOS `sandbox-exec`, the deploy check's approach (`scripts/deploy-check.mjs`, docs/plans/release-from-main.md part C):

- **Writes** only inside the throwaway folder (and `/dev/null`, `/dev/tty`, `/dev/fd`). A git write, a new checkout or
  a cleanup in a real repository or the live config folder fails, as it should.
- **No network** at all: no Telegram, no phone relay, no console, no agent API, not even loopback. Unix sockets only
  inside the throwaway folder.
- **Reads**: the throwaway folder, the build and its dependencies, node, the OS, git's toolchain, the real repositories
  and the live builder's checkouts folder. The person's secret folders and the live database are not readable.
- **No signals** to any process outside the fence's own.
- A throwaway HOME, XDG folders and TMPDIR, and a PATH of approved tools only (`scripts/isolated-env.mjs`): no agent
  CLI and no credentials, so an agent launch fails at once instead of doing work, and nothing is sent.
- The worker role opens no port, so nothing clashes with the live console. The live service is never stopped or
  touched; the script stops only the worker it started, by its process group.

Accident-proofing for a build the owner chose to try, not a sandbox against hostile code.

## Reading the summary

```
event loop blocks: 22 in 5 min (22 over 5 s); max 23.3s; total 282.1s blocked = 56.4 s per minute
by kind (a block counts for each kind it names):
  launch                 12 blocks    163.5s  max 23.3s
  tick                   10 blocks    153.4s  max 23.3s
  idle                    7 blocks     78.9s  max 12.2s
  reconcile:gate          1 blocks     12.4s  max 12.4s
```

- **count / over 5 s / max**: how often and how long the worker's event loop froze (threshold 1 s).
- **s per minute**: total blocked seconds divided by the minutes run; 60 means the loop never ran.
- **by kind**: the labelled work running during each block (`launch` = a build lane's pass, `tick` = housekeeping,
  `reconcile:gate` …). A block names every kind active at the time, so the kinds overlap and don't add up to the total.
  `idle` means no labelled work was running: the block came from unlabelled code (between or around the labelled passes).

That example is 0.9.151 on the owner's setup; the live worker logged 56.3 s blocked per minute over the same period.

The log (`worker.log`) and `summary.json` (every block, plus those during the stop, counted apart) stay in the throwaway
folder. To summarise a live log the same way: `node scripts/shadow-run.mjs --summarise <service.log> [--minutes N]`.

What it can't show: work that needs an agent to run (launches fail fast in the fence) and anything that needs the
network. The copy also drifts from live as it runs (recovered runs, failed launches), so compare runs of the same length.
