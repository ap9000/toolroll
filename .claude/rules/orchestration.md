# Orchestration rules

- This thread is for toolroll only. Non-repo work (IT, network, devices) goes in a separate session.
- Dispatch workers (Codex, agy) directly, one git worktree per worker. Don't nest a watcher agent between you and a worker.
- Never poll a running worker. Start it in the background, end the turn, and read its result file when it finishes. If no completion arrives, check its result file once, at its deadline.
- Before fanning out, preflight each worker: required commands exist (`command -v xcodebuild …`), the worker's permission list allows them, the worktree base is current, and dependencies are installed. Don't dispatch a worker that fails; report it instead.
- After each worker run, check stderr for denied or soft-denied tools. A headless agy run can exit 0 after a denial.
- Effort tiering: lookups and status on Haiku/Sonnet at low effort; routine builds on Sonnet or Codex; large reads or investigation on Gemini; Opus high only for planning, architecture, and final review.
- Have a different model review each worker's diff (e.g. `codex review --base main`).
- Before proposing a merge: `npm run gate:premerge` passes and `git status --porcelain` is empty.
- Compact the thread (`/compact`) once its context passes 700k tokens. Before compacting, write active state (open tasks, branches, pending decisions) to `.git/toolroll-handoff.md`.
