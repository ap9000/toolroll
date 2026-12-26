# Orchestration rules

- This thread is for toolroll only. Non-repo work (IT, network, devices) goes in a separate session.
- Dispatch workers (Codex, agy) directly, one git worktree per worker. Don't nest a watcher agent between you and a worker.
- Never poll a running worker. Start it in the background, end the turn, and read its result file when it finishes. If no completion arrives, check its result file once, at its deadline.
- Before dispatch, run `node <trusted-checkout>/scripts/worker-preflight.mjs --root <assigned-folder> --branch <assigned-branch> --base <full-commit> --agent codex` from each Codex or Claude worktree (use `--agent claude` for Claude). This check catches mistakes and proves nothing about a hostile checkout. For other agents check sign-in, base, tree, dependencies, disk and test tools separately. Always check lane-specific commands and the worker's permissions. Report failures instead of dispatching.
- After each worker run, check stderr for denied or soft-denied tools. A headless agy run can exit 0 after a denial.
- Effort tiering: lookups and status on Haiku/Sonnet at low effort; routine builds on Sonnet or Codex; large reads or investigation on Gemini; Opus high only for planning, architecture, and final review.
- Have a different model review each worker's diff (e.g. `codex review --base main`).
- Before proposing a merge: `npm run gate:premerge` passes and `git status --porcelain` is empty.
- Compact the thread (`/compact`) once its context passes 700k tokens. Before compacting, write active state (open tasks, branches, pending decisions) to `.git/toolroll-handoff.md`.
