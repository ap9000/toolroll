# Toolroll update experience

One update model for every surface (CLI, web console, Mac app, iPhone, terminal app). Written by Neon on 2026-12-07 from the owner's ask: update immediately or wait until the machine is idle, never draining work, the same words everywhere. Section B is the gap analysis of the `quick-update-v3` branch at aa7fd209; section C is the build plan the update tasks follow.

## A) The Update Experience

One update model, one state machine, and one vocabulary across every surface—backed by a single server status/action contract (`/engine/update` + SSE + Companion RPC).

### 1. Choices When an Update Is Available

Updating never drains or pauses admission. Because 0.9.146 restarts fast (~20–60 s) and detached run hosts keep running agents alive across the swap, there is no "pause and drain" path—only choosing **when** to take the brief service restart:

- **Update now** *(default)* — Downloads and verifies in the background while new work continues, then briefly restarts the service (expected `~<N>s`, median of recent restarts, 45–60 s default). Running builds, planners, and reviewers carry over in their own processes; nothing is stopped or lost. *(If downgrading or rolling back to a pre-adoption release, explicitly warn: "Running agents will stop at a safe point with work kept and resume after restart.")*
- **Update when idle** — Downloads and verifies now, does **not** pause new work, and switches the moment 0 agents are running. While waiting, the person can escalate to **Update now** or **Cancel update** at any time.
- **Schedule for HH:MM** *(default `03:00`)* — Waits until that local time without pausing work, then runs the same carry-over switch. Cancellable or escalatable to **Update now** until switch.

**Why "Update now" is the default:** On a busy install, "Update when idle" without pausing admission can wait hours as queued tasks keep claiming. Since switching under live work now costs ~30–60 s and zero lost work, immediate carry-over is the safe, low-friction default, while **Update when idle** remains one click/flag away when the person prefers zero mid-run switch.

**What automation / the lead may do on its own:**
- **Daily check (on by default):** Read-only check against npm + GitHub release notes; surfaces the **Available** state and sends an attention alert for security releases. Never downloads or swaps binaries unasked.
- **Lead chat:** May read update status/release notes and present a confirmation card (**Update now** / **Update when idle**), never execute a runtime swap directly.
- **`auto-approve-green`:** Governs *publishing* a project's release PR/tag once CI and release checks are green (release-auto.ts). It does **not** auto-install Toolroll updates on the machine. Installing a runtime update always requires an instance operator's explicit act: one click in Fast/Passwordless mode on a solo Mac, password in Secure mode, or Face ID/passkey on iPhone.

---

### 2. States and Canonical Wording

Visual grammar (light-first **Signal**): **ink** for all action buttons (primary solid ink, secondary paper outline), **neutral paper/hairline** for routine notices, **live blue** dot/chip for active progress, **green** for done, **vermilion** for failed/rolled back, and **amber only as a thin needs-you outline** on states requiring operator action (`needs-attention` and security releases). *(Note: DESIGN.md currently uses ink outlines instead of amber; align whichever token the owner prefers across all surfaces.)*

| State | Primary line (every surface) | Secondary line | Actions |
| --- | --- | --- | --- |
| **Available** | `Toolroll <ver> is available` *(or `Toolroll <ver> is available · security fix` with amber outline)* | `Brief restart (~<N>s). <M> running agents will continue.` *(or `Brief restart (~<N>s).` when M=0)* | **Update now** (ink), **Update when idle** (outline), **Schedule…**, **What's new**, **Dismiss** *(banner only)* |
| **Scheduled** | `Update to <ver> scheduled for <HH:MM>` | `Work continues normally. Running agents will continue at switch.` | **Update now**, **Cancel update** |
| **Downloading / verifying** | `Downloading and verifying <ver>…` | `Work continues normally. Expected restart: ~<N>s.` | **Cancel update** |
| **Waiting for idle** | `Waiting for idle to update to <ver>` | `Waiting on <M> running agents (<id1>, <id2>…). New work is not paused.` *(If blocked by a lingering finished run, name run `#<r>` and recovery action.)* | **Update now**, **Cancel update** |
| **Restarting** *(backup, rehearse, switch, restart, health)* | `Restarting to <ver> — <M> agents will continue` *(or `Restarting to <ver>` when M=0)* | `Expected restart: ~<N>s. Reconnecting automatically.` | *(none — past switch)* |
| **Done** | `Updated to <ver>` | `<M> agents continued.` *(omit if M=0)* | **What's new** *(changelog/release link)*, **Dismiss** *(banner/card)*, **Roll back to <prev>** *(Settings/CLI)* |
| **Failed (before switch)** | `Update to <ver> did not start` | `<plain reason>. Still on <prev>; running work was untouched.` | **Try again** |
| **Failed + rolled back** | `Update to <ver> failed — restored <prev>` | `<plain reason>. <M> agents continued on <prev>. Data from the attempt was saved to <file>.` | **Try again**, **Details** |
| **Needs attention** *(amber outline)* | `Update to <ver> needs attention` | `<plain reason>. Run toolroll update --resume (backup kept at <file>).` | **Resume** / **Details** |
| **Cancelled** | `Update to <ver> cancelled` | `Still on <prev>. Nothing changed.` | **Update now** *(or collapses back to Available)* |

---

### 3. Surface-by-Surface Placement and Controls

Every surface renders from the same status payload (`state`, `from`, `to`, `security`, `when`, `at`, `expectedRestartSeconds`, `carryingOver`, `waitingOn[]`, `steps[]`, `error`, `keptAside`, `notesUrl`, `rollbackTo`, `cancellable`, `canEscalateNow`).

- **CLI (`toolroll update`, `toolroll status`)**
  - `toolroll update` previews `<from> → <to>`, chosen mode, `~<N>s` restart, and `<M>` carrying-over agents; `--yes` executes.
  - Flags: `--now` *(default)*, `--when-idle`, `--at HH:MM`, `--version X`, `--allow-downgrade`, `--rollback [--yes]`, `--status [--json]`, `--cancel`, `--resume`. No `--quick`, no drain.
  - `toolroll update --status` prints the exact canonical primary + secondary line, plus waiting-on task IDs (in `waiting-for-idle`), step progress, release-notes URL (when done), and next command (`--cancel` / `--resume` / `--rollback`).
  - `toolroll status` shows a one-line update summary for Available, Waiting for idle, Restarting, Rolled back, or Needs attention—pointing managed/npm installs to `toolroll update --yes` (never `npm install -g`).

- **Web Console (`Settings → Updates`, `Settings → System`, Global Banner)**
  - **Global banner** (top of main sheet, operator-only):
    - *Available:* single-line bar with **Update now**, **Update when idle**, **What's new**, and **Dismiss** (amber outline only for security releases). Starts directly in Fast mode; prompts step-up inline in Secure mode.
    - *Active / Waiting / Restarting:* persistent, non-dismissible strip across **all** pages (tasks, chat, settings). Polls `/engine/update` and silently reconnects SSE/workspace when the new version comes up—replacing the dead `"Toolroll restarted · Reconnect"` banner during updates.
    - *Failed / Rolled back / Needs attention:* persistent strip linking to `Settings → Updates` (amber outline on `needs-attention`).
  - **`Settings → Updates`:** Full control panel: Version facts, **Check now**, daily check toggle, mode selector (**Update now** default, **Update when idle**, **Schedule** with `HH:MM` input), live 5-step progress list, mid-wait **Update now** and **Cancel update**, working **Roll back to <prev>**, and dismissible **What's new** card.
  - **`Settings → System`:** Summary row linking directly to `/settings/updates`; removes the stale `npm install -g` copy on managed/npm installs.

- **Mac App (`mac/`)**
  - **Top banner** (in `MainWorkbenchView`, alongside `AgentRequestsBannerView`): renders the same compact bar for Available (**Update now**, **Update when idle**, **What's new**, dismiss), Waiting for idle (**Update now**, **Cancel**), Restarting (`Restarting — <M> agents will continue · Reconnecting…`), and Failed/Needs-attention.
  - **`WorkspaceMenu` & `MenuBarExtra`:** Status row (`Toolroll <ver> · <next> available` or live phase) + **Check for Updates…**, **Update now**, **Update when idle**.
  - **Settings / Setup sheet:** Dedicated **Updates** pane mirroring `Settings → Updates` (with clear separation when running as a bundled `.app` vs connecting to an npm/managed daemon).
  - **Reconnect:** During `restarting`, suppresses the generic disconnected state and auto-reconnects via `localReconnectTask` + SSE once the new console answers.

- **iPhone Companion (`ios/`)**
  - **Notifications:** APNs push to paired instance operators for security releases (attention), optionally new releases (quiet), and failed/rolled-back or needs-attention outcomes—deep-linking directly into the Update sheet.
  - **Update sheet** (from notification tap or `Settings → Paired Mac`): shows `<from> → <to>`, release notes highlights, `<M> running agents will continue`, `~<N>s` restart, and **Update now** (ink) / **Update when idle** (outline) / **Cancel** (when active).
  - **Approval:** Mutating RPCs (`update.start.v1`, `update.cancel.v1`, `update.rollback.v1`) require **Face ID / passkey** via the existing Noise E2EE + `passkey-gate` flow.
  - **Restart continuity:** During the restart window, replaces the alarming `"Offline / Last updated"` banner with `Restarting <Mac> to <ver> — <M> agents will continue` (and updates the Live Activity if active), refreshing automatically on reconnect.

- **Terminal App (`tui/`)**
  - **Status line (`draw_status`):** Compact right-aligned indicator for Available (`Update <ver> available · Ctrl-P`), Waiting for idle (`Waiting for idle (<M>) → <ver>`), Restarting (`Restarting → <ver> (<M> continue)`), or Needs attention.
  - **Command palette (`Update Toolroll…`):** Opens a compact modal with **Update now**, **Update when idle**, **Schedule 03:00**, **Cancel update**, **Roll back to <prev>**, and **Check now**—showing the same carry-over count and `~<N>s` estimate via `toolroll-api`.
  - **Reconnect:** Reuses `run.rs`'s 1 s SSE retry loop while suppressing `Session ended` errors during a known update restart and refreshing cleanly once `/engine/hello` returns the new version.

---

## B) Gap Analysis of `quick-update-v3` Against (A)

### 1. Built and Sound
- **Detached run-host primitive & start-gate custody:** run-host.ts, run-host.ts, process-custody.ts, `src/cli.ts:225`. Private `0700/0600` + `O_NOFOLLOW` file I/O, idempotent seq-numbered `events.jsonl`, atomic `exit.json`, PID + start-time + spec-digest + protocol `v: 1` validation (run-host.ts, run-host.ts).
- **No-drain / no-pause core + strict `when` contract:** contracts/update-journal.ts, toolroll-update-cli.ts, toolroll-update.ts. `--quick` is removed and zero admission triggers are installed.
- **Processless claim/stop settlement, SQLite busy retry, and crash-recovery cap (`MAX_CRASH_RECOVERIES = 2`):** store.ts, store.ts, update-gate.ts.
- **Startup adoption before slow scans + activation gate + non-adoptable runtime capability check & runtime pruning guard:** operate.ts, operate.ts, `scripts/postbuild.mjs:33`, toolroll-update.ts, toolroll-update.ts, builder.ts, planner.ts, build-review.ts.

### 2. What Is Wrong (Blocking Bugs in `repo/`)
1. **Production blocker — `stopServices` aborts every live update:** toolroll-update.ts calls `servicePids()` → `descendantsOf(pid)` (toolroll-update.ts, toolroll-update.ts) via `pgrep -P` *before* stopping the worker. Because `detached: true` (`src/run-host.ts:703`) leaves `PPID == workerPid` until the worker exits, `j.service.pids` captures every live `run-host` and agent PID. `stopServices()` then waits 60 s for those intentionally alive hosts to exit and fails with `"The background service is still running ... Nothing was replaced."` Masked because `scripts/app-e2e.mjs:4258` mocks `servicePids` to `[activeWorker.pid]`.
2. **Linux blocker — systemd kills detached run hosts:** laptop-service.ts and daemon.ts omit `KillMode=process`, so `systemctl --user stop` (`src/toolroll-update.ts:1542`) kills every process in the cgroup, including live run hosts.
3. **Web console rollback button is completely broken:** settings-pages-view.tsx POSTs `{ version: view.rollbackTo }` without `when` to `/settings/updates`; server/settings.ts rejects it for missing `when` and again because `!newerThan(version, current)`.
4. **Multi-repo adoption race & false-positive health check:** `src/operate.ts:7271` overwrites a single `worker-adoption.json` per repo loop, so `workerAdoptedIfApplicable` (toolroll-update.ts) passes after the first repo and `j.carried` (toolroll-update.ts) drops other repos' counts. Also `stopStartedAt` is stamped *before* `stopServices` (`src/toolroll-update.ts:849`), allowing the old worker's last heartbeat to pass `heartbeat_at >= stopStartedAt` (`src/toolroll-update.ts:1473`). app-e2e.mjs bypasses `workerAdoptedIfApplicable` entirely.
5. **Rollback drops runs that finished behind the activation gate:** `src/invoke.ts:345` deletes `run-<id>.json` immediately on `exited` while `activation: true`. If health check then fails and toolroll-update.ts restores the pre-update DB, that run is still open in the restored DB, but its host pointer is gone so the old worker cannot close it out from `exit.json`. `restore()` (toolroll-update.ts) also clears `handoff` before restart and never health-checks/confirms re-adoption on the restored runtime.
6. **Incomplete run-host handoff coverage & leaks:**
   - Projects with a tool broker silently disable `useRunHost` (`src/invoke.ts:849`), so their builds still die on update.
   - Codex/Pi session copy-back and temp-dir cleanup break on handoff: invoke.ts never populates `codexSessions`, `piRenewal`, `piSessions`, or adds `codexHome`/`piHome` to `ownedPaths`, while invoke.ts skips `keep()`/`cleanup()` on handoff; run-host.ts never implements `codexSessions`/`piSessions` copy-back.
7. **`--when-idle` hangs on processless claims & misreports phase:** toolroll-update.ts writes phase `"verifying"` instead of `"waiting-for-idle"`, only queries `run WHERE outcome IS NULL` (ignoring live chat turns/coding/terminals), and runs *before* `settleProcesslessUpdateClaims` (`src/toolroll-update.ts:860`) so an unstarted run stalls `--when-idle` forever.
8. **Stale/contradictory Web Console state:**
   - toolroll-update.ts returns the *previous* completed update's `j.carried` count instead of currently live agents when a new update becomes available, displaying stale counts in settings-pages-view.tsx and `src/browser/views/settings-pages-view.tsx:2794`.
   - server/settings.ts reads in-memory `lastChecks.known("release")` instead of falling back to `cachedRelease()` (serve.ts), so the banner announces a new version while `/settings/updates` says `"Not checked for a newer release yet."` and hides the Update form until manual "Check now".
   - Global banner (`src/serve.ts:2066`) and security notifications (`src/releases.ts:137`) still route to `/settings/system#updates`, where settings-home-view.tsx tells users to run `npm install -g toolroll@latest` and restart.
   - server/settings.ts hardcodes `at: "03:00"` (no time picker), says `"Updating to <ver>."` for `when-idle`, and `updateStepsFragment` (`src/server/settings.ts:5358`) prints `startedAt` as `"scheduled for HH:MM"` even when `when` is `now` or `when-idle`.
9. **Stale branch & scope drift:** 7 commits behind `main` (0.9.145/0.9.146 merged); pins schema `v200` and `SCHEMA_DIGEST` in central-recovery-stage.ts and run-host-schema.ts (needs rebase/re-numbering); edits 13 files outside the approved `Files` allowlist in quick-update-v3-task.txt.

### 3. What Is Missing Against (A)
- **Unified update API + SSE:** No `/engine/update` read/write contract or SSE `update.changed` event (contracts/engine-api.ts); only form routes + ad-hoc `/settings/updates?format=status` (server/settings.ts).
- **Distinct `waiting-for-idle` phase + `waitingOn[]` + mid-wait escalation to `now`:** Absent from contracts/update-journal.ts and toolroll-update.ts.
- **Web Console global status & cross-page auto-reconnect:** browser/app.tsx has no active-update banner and no auto-reconnect outside `/settings/updates`.
- **Mac app:** No update banner, menu/menu-bar items, settings pane, or restart-aware reconnect—only static `"Update Toolroll..."` error strings (`mac/Sources/ToolrollApp/AutomationsView.swift:81`, `mac/Sources/ToolrollApp/AgentRequestsBannerView.swift:76`, `mac/Sources/ToolrollApp/WorkbenchStore.swift:5188`).
- **iPhone companion:** No Companion update RPCs, no passkey-gated update sheet, no update-aware reconnect or Live Activity state (`ios/ToolrollCompanion/AppState.swift:327`, SettingsView.swift, SystemSurfaces.swift).
- **Terminal app (TUI):** No status-bar update indicator, no palette action/modal, no restart-aware reconnect wording (chrome.rs, `tui/crates/toolroll-tui/src/run.rs:229`).
- **CLI completeness:** `toolroll status` (operate.ts) still prints `npm install -g` (`src/install-method.ts:14`) and omits active/restarting/rolled-back states; `toolroll update --status` (toolroll-update-cli.ts) lacks `--json` and `waitingOn` details.
- **Lead tool:** No read tool or confirmation card for Toolroll's own updates in lead-tools.ts.

### 4. Security review
The engine task carries a separate security review of its fence and run-host changes (kept with the task, not in this document).

---

## C) Build Plan

Split into **4 Toolroll tasks**: Task 1 (engine + security + contract + CLI) lands first; Tasks 2, 3, and 4 build all four UI surfaces in parallel against Task 1's shared contract.

### Disposition of Existing `quick-update-v3` Criteria
- **c1 (core architecture, manual-review):** **Change** → Task 1. Keep manual-review gate; add explicit security review of `agent-fence.ts`, `KillMode=process`, and real `descendantsOf` exclusion.
- **c2-no-pause:** **Keep** → Task 1.
- **c3-never-stuck:** **Change** → Task 1. Also require processless claims not to stall `--when-idle`.
- **c4-adopt:** **Change** → Task 1. Add multi-repo adoption aggregation, Codex/Pi session copy-back, safe-point fallback for tool-broker runs, and removal of `inheritFullEnv` / plaintext secret leaks.
- **c5-status:** **Split & Change** → Task 1 owns CLI `--status [--json]` and `/engine/update` contract; Tasks 2–4 own per-surface UI, screenshots, and reconnect.
- **c6-update-journey:** **Change** → Task 1 (engine + CLI + `/engine/update`) & Task 2 (console cross-page reconnect). Forbid mocking `servicePids` and `workerAdoptedIfApplicable`; assert real process-tree handoff, `< 2 min` stop-to-healthy, surviving builds with 0 strikes, and identical state across CLI and `/engine/update`.
- **c7-rollback:** **Change** → Task 1. Require deferring `removeRunHostRecord` until post-commit so runs finishing behind the activation gate close out on rollback, and health-check the restored runtime.
- **c8-no-drain:** **Change** → Task 1. Add distinct `waiting-for-idle` phase to `RUNTIME_PHASES`, keep `when` validator strictly `now | when-idle | at`, and support mid-wait escalation to `now`.

---

### Task 1: `quick-update-engine` — Live-Adoption Update Engine, Fence Hardening, Contract & CLI
**Goal:** Rebase `quick-update-v3` onto `main` (0.9.146+), fix every engine/rollback/handoff/fence defect found in gap analysis, expose one canonical `/engine/update` JSON + SSE contract (covering Available, Scheduled, Downloading/verifying, Waiting for idle, Restarting, Done, Failed/rolled back, Needs attention, Cancelled), and bring `toolroll update` and `toolroll status` to the Section A experience.

**Acceptance criteria:**
1. **Rebase & approved scope:** Rebased cleanly on `main` (schema migration renumbered and `central-recovery-stage.ts` digest updated); every edited file—including `src/agent-fence.ts`—is in the task's approved file list and passes manual security review.
2. **Real process-tree handoff (macOS & Linux):** `servicePids` excludes live `run-host` PIDs and their descendant subtrees when `handoff: true` so `stopServices` never waits on or kills surviving agents; Linux systemd unit templates include `KillMode=process`.
3. **No pause & real `waiting-for-idle`:** Requesting an update installs zero admission triggers (`c2-no-pause`). `--when-idle` transitions to distinct phase `waiting-for-idle`, settles processless claims first, lists waiting-on task IDs, never pauses admission, switches the instant all live work reaches 0, and supports mid-wait escalation to `now` or `--cancel`. `when` strictly validates `now | when-idle | at`; `--quick` stays removed.
4. **Multi-repo adoption, full provider support & crash cap:** Startup adoption aggregates all managed repos before writing adoption readiness; `workerAdoptedIfApplicable` checks heartbeats strictly after `stopServices` completes; Codex/Pi session copy-back and temp cleanup succeed across handoff; tool-broker runs either survive in a host or hand back cleanly at a safe point with 0 strikes; crashed hosts requeue with worktree kept and fail plainly after 2 crash recoveries (`c3`, `c4`).
5. **Lossless rollback:** `removeRunHostRecord` is deferred until commit (`activation === false`) so a run finishing behind the activation gate closes out cleanly from `exit.json` if health check fails and rolls back; `restore()` verifies the restored runtime is healthy and re-adopted; non-adoptable downgrades/rollbacks stop live hosts safely and preserve runtimes used by live hosts (`c7`).
6. **Fence & secret boundary (details in the task's security review):** `agent-fence.ts` validates `run-hosts/` with strict `0700`/non-symlink/uid checks (matching `ensureRunnerProcessFolder`) and pre-fences `staged-upgrades/`, `toolroll-update.json`, `toolroll-update.last.json`, and `worker-adoption.json` by name; `invoke.ts` drops `inheritFullEnv: true` and redacts all credential env vars from `spec.json`. All unsandboxed `agent-fence.slow.test.ts` tests pass.
7. **Canonical API & CLI:** `GET /engine/update`, `POST /engine/update` (`now | when-idle | at` + custom `HH:MM`, plus escalate-to-now), `POST /engine/update/cancel`, `POST /engine/update/rollback`, `POST /engine/update/check`, and SSE `update.changed` are schema-tested in `engine-api.test.ts`. `carryingOver` always reflects live open agents when idle/available and carried count only for an active/just-completed update. `toolroll update --status [--json]` and `toolroll status` emit Section A wording and never recommend `npm install -g` on managed/npm installs.
8. **Scripted live-adoption journey (`--journeys scripted`):** Updates a scratch install while two fake builds run—using **unmocked** `descendantsOf` exclusion and real `workerAdoptedIfApplicable`—and asserts: zero admission triggers during download; stop-to-healthy `< 2 min` (timings printed); both builds keep the same OS PIDs and finish `done` with 0 strikes; CLI `--status --json` and `GET /engine/update` report identical states throughout; a companion rollback sub-case fails health check while one build finishes behind the gate and asserts the restored version closes out both builds with 0 strikes.

---

### Task 2: `update-web-console` — Cohesive Web Console Banner, Settings & Cross-Page Reconnect
**Goal:** Wire the entire web console (global banner across all routes, `Settings → Updates`, `Settings → System`, and Lead read/proposal card) to `/engine/update` + SSE using Section A's exact wording, Signal visual rules, working rollback, custom schedule time, and automatic reconnect on every page.

**Acceptance criteria:**
1. **Immediate update discovery:** `/settings/updates` falls back to `cachedRelease()` so an update shown in the global banner is immediately actionable without clicking "Check now"; `/settings/system` links directly to `/settings/updates` and drops stale `npm install -g` instructions on npm/managed installs.
2. **Global banner for all states:** Operator-only top banner renders Available (`Update now`, `Update when idle`, `What's new`, dismiss), Waiting for idle (`Update now`, `Cancel`), Downloading/verifying (`Cancel`), Restarting (`Restarting to <ver> — <M> agents will continue`), Failed/Rolled back, and Needs attention (amber needs-you outline only on `needs-attention` and security releases; ink for all acts).
3. **`Settings → Updates` completeness:** Default choice is **Update now**; includes **Update when idle** and **Schedule** with a validated `HH:MM` picker (default `03:00`); **Roll back to <prev>** posts to `/engine/update/rollback` and completes cleanly; one-click in Fast/Passwordless mode, password prompt in Secure mode; `What's new` shows changelog + link + dismiss.
4. **Cross-page auto-reconnect:** Opening a task page or `/settings/updates` during an update shows live progress and reconnects automatically after restart without a manual reload or dead `"Toolroll restarted · Reconnect"` screen.
5. **Scripted e2e + screenshots:** Playwright journey updates a scratch install while fake builds run with two tabs open (`/settings/updates` and an active task page), verifies both tabs match CLI `--status --json` across Available → Waiting for idle → Restarting → Done, verifies automatic reconnect on both tabs, verifies rollback from the UI button, and captures light-mode Signal screenshots of each state.

---

### Task 3: `update-mac-and-tui` — Mac App & Terminal App (TUI) Update Experience
**Goal:** Regenerate Swift and Rust client models for `/engine/update` and surface the identical Section A update controls, status wording, and restart-aware reconnect across both the Mac desktop app (`mac/`) and Rust terminal app (`tui/`).

**Acceptance criteria:**
1. **Shared client contract:** `scripts/gen-client-models.mjs` updates Swift (`ToolrollCore`) and Rust (`toolroll-api`) models for `/engine/update` endpoints and SSE `update.changed`; contract digest tests pass.
2. **Mac app UI & reconnect:** `MainWorkbenchView` displays the compact update banner (same wording/actions as Web) for Available, Waiting for idle, Restarting, and Failed/Needs-attention; `WorkspaceMenu`, `MenuBarExtra`, and the Settings sheet expose status, **Check for Updates…**, **Update now**, **Update when idle**, **Cancel**, and **Roll back** (hiding npm runtime controls when connected to a `.app`-bundled desktop runtime). During `restarting`, `WorkbenchStore` suppresses generic disconnect warnings and reconnects automatically via SSE/`localReconnectTask`.
3. **TUI UI & reconnect:** `draw_status` displays the compact canonical update indicator; the Command Palette includes `Update Toolroll…` opening a modal with **Update now**, **Update when idle**, **Schedule 03:00**, **Cancel update**, **Roll back**, and **Check now** with live carry-over count and `~<N>s` estimate. `run.rs` suppresses `Session ended` errors during an active update restart and re-syncs cleanly when `/engine/hello` reports the new version.
4. **Cross-surface parity test:** Contract/integration tests drive both the Swift client and Rust `toolroll-api` + TUI state machine against a live scratch update (Available, Waiting for idle, Restarting with 2 running agents, Done, Rolled back) and assert rendered state strings and carry-over counts match `toolroll update --status --json`.

---

### Task 4: `update-iphone-companion` — iPhone Notifications, Passkey Approval & Restart Continuity
**Goal:** Add Noise E2EE Companion RPCs for reading and acting on Toolroll updates behind Face ID/passkey verification, deliver actionable push notifications, and present the Section A update sheet and restart-aware reconnect state on iPhone (`ios/`).

**Acceptance criteria:**
1. **Companion RPCs & passkey gate:** Mac daemon exposes `update.status.v1`, `update.start.v1`, `update.cancel.v1`, and `update.rollback.v1` to standing instance-operator paired devices only; every mutating RPC requires a fresh `passkey-gate` assertion (Face ID/passkey), never a silent session grant; security/gate tests reject non-operators, revoked devices, and missing/replayed passkeys.
2. **Push notifications:** Security releases and failed/rolled-back or needs-attention updates send APNs alerts to paired operators deep-linking directly to the Update sheet (fixing the legacy `/settings/system#updates` link in `releases.ts`).
3. **iOS Update sheet & Settings:** Tapping a notification or opening `Settings → Paired Mac` shows the Update sheet with Section A wording (`<from> → <to>`, highlights, `<M> agents will continue`, `~<N>s` restart), **Update now** (ink primary), **Update when idle** (outline), **Cancel update**, and **Roll back**, each confirming with passkey.
4. **Restart continuity:** While the paired Mac is in `restarting`, `AppState` and `SystemSurfaces` replace the `"Offline / Last updated"` banner with `Restarting <Mac> to <ver> — <M> agents will continue` (and update the Live Activity if active), suppress false disconnect alerts for the restart window, and refresh state automatically on reconnect.
5. **Verification:** Companion RPC + passkey attack tests pass in Vitest; iOS unit/snapshot tests cover all update states (Available, Security release with amber outline, Waiting for idle, Restarting, Done, Rolled back) matching the `/engine/update` schema.
