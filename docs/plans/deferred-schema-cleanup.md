# Deferred Schema Cleanup (Post-0.9.151 Release)

## Why v205 and v206 Are Strictly Additive

The updater in `v0.9.151` (`src/toolroll-update.ts:changedHistory`) rehearses upgrades by opening a copy of the user's live database under the new release and refusing any migration that drops an existing table or column (`"would change saved history in ..."`). Because `v0.9.151` is already installed on users' machines, any release that upgrades directly from `v0.9.151` must keep every existing table and column intact.

Accordingly:
- **v205 (`src/engine-schema.ts`)** is strictly additive: it adds only `task_dispatch_state` (with its 3 partial indexes), `engine_dirty`, `engine_event`, and `housekeeping_cursor`.
- **v206 (`src/engine-triggers-schema.ts`)** is strictly additive: it adds only the `engine_dirty_*` coexistence triggers (including the `housekeeping_cursor('engine-dirty:overflow')` cap marker).
- **This release's rehearsal (`src/toolroll-update.ts:ALLOWED_RETIRED_DROPS`)** ships a reviewed allowlist of the retired dead tables and columns below so the **next** release (upgrading from this release, after users have moved past `v0.9.151`) can safely drop them while still refusing any undeclared table/column drop or row loss.

## Deferred Cleanup Inventory

All objects below are no longer read or written by live features (except `decision.contestant`, which `attachAnswers` keeps filtering on until the backfill runs):

### Retired Tables (conditional `DROP TABLE IF EXISTS`)
- `check_progress` (orphan table absent from clean v203 baseline; present only on upgraded older DBs)
- `eval_baseline_pin` (orphan table absent from clean v203 baseline; present only on upgraded older DBs)
- `eval_debt` (orphan table absent from clean v203 baseline; present only on upgraded older DBs)
- `execution_slot` (retired process-slot table; `projectRunning` no longer reads it)

### Retired Indexes (conditional `DROP INDEX IF EXISTS`)
- `execution_slot_live` (index on `execution_slot`)
- `decision_attention` (redundant duplicate of `UNIQUE INDEX one_open_decision_per_run`)

### Retired Columns (conditional `PRAGMA table_info` guard)
- `run.contestant`
- `run.attended_authorization`
- `runner.capacity_mode`
- `spend_defaults.race_per_agent_microusd`
- `spend_defaults.race_total_microusd`
- `spend_defaults.race_agents`
- `decision.contestant`, `decision.closed_reason`, `decision.session_turn`, `decision.delivered_turn`
  - **Contract note before dropping `decision.contestant`:** widen `decision.superseded_reason` `CHECK` to `IN ('scope-changed','cancelled','contestant')` and backfill `superseded_reason = COALESCE(superseded_reason, CASE WHEN contestant IS NOT NULL THEN 'contestant' ELSE NULL END)` in the same rebuild transaction so pre-v115 contestant answers remain excluded by `Store.attachAnswers`, and preserve `v192`'s `phoneViaShapeProblem` for pre-cleanup upgrades.

## Objects Intentionally Kept (Not in This Cleanup)
- `deploy_in_flight`: actively written by `scripts/deploy-browser.mjs` / `scripts/deploy-candidate.mjs` (moves with release authority in Slice 5b).
- `agent_board_open`: actively used by `src/agents-board.ts` and tested by `src/agent-board.test.ts`.
- `work_spawned_run`, `work_unfinished`, `run_live_open`: kept until Slice 4 retires their `INDEXED BY` consumers.
