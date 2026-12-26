# Shadow run

A shadow run starts an **unpublished build** against this computer's **real setup**: a fresh copy of the live
database, the real project repositories, the real watch loops, and the console under a steady workload. A fence keeps
it from changing anything. Use it to test a fix on the owner's real data before anything is released, instead of
publishing a release to find out.

```sh
node scripts/shadow-run.mjs --build <worktree> --minutes 5      # the worker and console on the real setup
node scripts/shadow-run.mjs --build <worktree> --dispatch-proof  # dispatch end to end, in a throwaway world
node scripts/shadow-run.mjs --summarise <service.log> [--minutes N]
node scripts/shadow-run.mjs --help
```

`<worktree>` is a checkout of the candidate with `npm run build` done (`dist/`, and `dist/engine/` when the build ships
`toolroll-engine`) and `node_modules` (a symlink to a shared one is fine). Run the script with the Node the candidate
needs: a build with the engine warns on a Node whose SQLite lacks the WAL-reset fix (`src/engine-sqlite-floor.ts`); use Node 22.23+, 24.21+ or 26 for clean runs. The live
database is found the way Toolroll finds it (`TOOLROLL_DB`, else the config folder), or pass `--live-db <file>`.
`--out <dir>` picks where the throwaway folder goes (default: the temp folder; keep its path short, Unix sockets inside
it have a length limit); `--keep` keeps the database copy and what the candidate wrote beside it; `--runner <name>`
picks a builder other than the freshest live one; `--no-console` runs the worker alone; `--profile` has the worker
and the console write a CPU profile of each of their threads into the throwaway folder (`profiles/<role>/`) when they
end.

## When to use it

- Performance work: event-loop freezes, slow passes, hot queries, anything that only shows on real data.
- Any fix to live behaviour of the worker or console: watch loops, dispatch, reconcile, housekeeping, pages.
- Before asking for a release that claims to fix something the owner saw live.

**Reproduce on the current release first.** Make a worktree at `main` (the released code), build it and shadow-run it.
If the live symptom doesn't show, the shadow is missing something: find out what differs from live and fix the shadow
before trusting any candidate's numbers. Then run the candidate the same way, for the same minutes (at the same time is
fairest: both see the same machine), and compare.

## The real-setup run (`--minutes N`)

1. Copies the live database through a read-only connection (`toolroll-engine backup-copy` when the build ships one,
   else `sqlite3 'file:…?mode=ro' .backup`) into a throwaway folder, with the saved project list and per-project
   concurrency beside it.
2. Inside the fence, the candidate's own store opens the copy (its migrations run on the copy only) and takes over the
   live builder's name there as a restarted `up` would, bound to the same projects.
3. Starts `dist/up-role-child.js console` (loopback only, on a free port) and `dist/up-role-child.js worker`, each with
   the start message `up` sends. A build with the engine starts it from the worker, as `up` does, as the worker's child
   inside the same fence.
4. Drives the console the whole time, signed in: `/healthz` every 2 s, `/work/rows` (each view in turn) every 5 s,
   `/agents/live` and `/engine/projects` every 10 s, and one `/live` stream held open.
5. Records both roles' pauses, such as `event loop blocked for 1.5s (project: tick) — longest measured sync: project: tick 240ms`.
   Labels span waits. The timing covers only work before the first await and appears when it accounts for at least
   a tenth of the pause. Also records the engine's `engine runtime blocked` lines and its metrics snapshot every 20 s
   (`TOOLROLL_ENGINE_METRICS_EVERY_S`).
6. Stops both roles (the parent's stop, then each process group, proved gone), deletes the copy (`--keep` keeps it),
   prints the summary and the verdict, and leaves the logs and `summary.json` in the throwaway folder.

### The verdict

Each check prints PASS or FAIL with what was seen:

| Check | Pass |
|---|---|
| worker `launch` blocks | 0 |
| worker blocked | under 1 s per minute |
| worker `reviewBeat` / `idle` blocks over 1 s | 0 |
| engine runtime lag (worst 20 s window) | p99 under 25 ms, max under 250 ms |
| console blocks over 5 s | 0 |
| console blocked | under 1 s per minute |
| `/healthz` | p99 under 250 ms, max under 2 s, no timeouts |
| `/work/rows`, `/agents/live`, `/engine/projects` | all answered 200, p99 under 1.5 s |
| `/live` | connected, no unexpected drops |

A build without the engine (the current release) skips the engine checks.

### Reading the block summary

```
event loop blocks: 22 in 5 min (22 over 5 s); max 23.3s; total 282.1s blocked = 56.4 s per minute
by kind (a block counts for each kind it names):
  launch                 12 blocks    163.5s  max 23.3s
  tick                   10 blocks    153.4s  max 23.3s
  idle                    7 blocks     78.9s  max 12.2s
  reconcile:gate          1 blocks     12.4s  max 12.4s
```

- **count / over 5 s / max**: how often and how long the event loop froze (threshold 1 s).
- **s per minute**: total blocked seconds divided by the minutes run; 60 means the loop never ran.
- **by kind**: the labelled work running during each block (`launch` = a dispatch pass, `tick` = housekeeping,
  `reconcile:gate` …). A block names every kind active at the time, so the kinds overlap and don't add up to the total.
  `idle` means no labelled work was running: the block came from unlabelled code.

That example is 0.9.151 on the owner's setup; the live worker logged 56.3 s blocked per minute over the same period.

What it can't show: an agent doing work on a real project (the real repositories are read-only in the fence, so a
launch fails there) and anything that needs the network. Stand-in `claude` and `codex` commands that answer `--version`
and do no work are on its PATH, as live has the real ones, so dispatch gets as far as the launch the way it does live
(without them every task stopped at the installed-agent check and a launch-failure loop never showed). The copy also drifts from live as it runs (recovered runs,
failed launches), so compare runs of the same length. The dispatch proof covers the launch.

## The dispatch proof (`--dispatch-proof`)

Everything inside one throwaway folder: its own database, its own git repository, and a stand-in `claude` that answers
in Claude's stream-json shape, writes a file and its done handoff. A standalone `toolroll watch` runs exactly as a person
starts it (its own engine, the off-loop dispatch thread, no test seams), and three tasks must each be built end to end
(claimed, checked out, the agent run, the work kept):

- **approved build**: approved while the watch runs;
- **dependency unblock**: waits on the first, and starts only once the first is marked done;
- **hold expiry**: held for 3 s, and starts only after the hold lapses.

It reports each task's dispatch latency (the moment it became eligible to its run starting) and the longest an eligible
task waited; the budget is 2 s each. The folder is kept when the proof fails (`dispatch-proof.json` has the watch's last
lines).

## The fence

macOS `sandbox-exec`, the deploy check's approach (`scripts/deploy-check.mjs`, docs/plans/release-from-main.md part C):

- **Writes** only inside the throwaway folder (and `/dev/null`, `/dev/tty`, `/dev/fd`). A git write, a new checkout or
  a cleanup in a real repository or the live config folder fails, as it should.
- **No network** for the worker and its engine: no Telegram, no phone relay, no agent API, not even loopback. The
  console may use loopback only, on its own free port, so nothing clashes with the live console. Unix sockets only
  inside the throwaway folder.
- **Reads**: the throwaway folder, the build and its dependencies, node, the OS, git's toolchain, the real repositories
  and the live builder's checkouts folder. The person's secret folders and the live database are not readable.
- **No signals** to any process outside the fence's own.
- A throwaway HOME, XDG folders and TMPDIR, and a PATH of approved tools only (`scripts/isolated-env.mjs`): no agent
  CLI and no credentials. The live service is never stopped or touched; the script stops only the processes it
  started, by their process groups.

Accident-proofing for a build the owner chose to try, not a sandbox against hostile code.
