/**
 * v190: query indexes (DB phase 1, P6). Index-only: no table, column or saved row changes, so the step is update-safe.
 *
 * Added, each measured on an owner-size copy (migration-v190-query-indexes.test.ts pins the plans):
 * - flow_trigger_event_task: the work projection asks, for every family, whether a standing order's firing filed its
 *   task (approval-authority.ts automationSql, `fe.task = …`). The table had only (trigger, key) and (trigger,
 *   accepted_at), so each family scanned every firing. Partial on `task IS NOT NULL`: most firings file no task.
 * - notification_delivery_unsettled: the Telegram pass reads one destination's unsettled receipts
 *   (chat-messages.ts TELEGRAM_UNSETTLED, `delivered_at IS NULL AND (receipt IS NULL OR receipt NOT LIKE 'skipped:%')`).
 *   Only the primary key (notification, destination) existed, so every pass scanned every receipt. The predicate is
 *   `delivered_at IS NULL` alone so every unsettled reader can use it, the skipped-receipt branch included.
 *
 * Dropped, each the exact duplicate of a UNIQUE constraint's own index (SQLite walks an index either way, so DESC adds
 * nothing):
 * - claim_by_task (task_ref, lease_generation DESC) = UNIQUE (task_ref, lease_generation). lead-status.ts no longer
 *   names it (its INDEXED BY hints went; the planner picks the UNIQUE index, pinned by the test).
 * - idx_direct_chat_ship_thread (thread_id, seq DESC) = UNIQUE (thread_id, seq).
 *
 * Considered and left out: release_authority (tip_task). That lookup runs only for a task that anchors or carries a
 * release (the first branch of releaseStandsSql answers every other task from release_authority_anchor and
 * release_carry's UNIQUE task_id), and the table holds a handful of rows.
 */
export const V190_STEPS = Object.freeze(["query-indexes"] as const);

/** [name, table, DDL] of each added index, as sqlite_master keeps it. */
export const V190_INDEXES: readonly (readonly [string, string, string])[] = Object.freeze([
  ["flow_trigger_event_task", "flow_trigger_event", "CREATE INDEX IF NOT EXISTS flow_trigger_event_task ON flow_trigger_event (task) WHERE task IS NOT NULL"],
  ["notification_delivery_unsettled", "notification_delivery", "CREATE INDEX IF NOT EXISTS notification_delivery_unsettled ON notification_delivery (destination, notification) WHERE delivered_at IS NULL"],
] as const);

/** v231: one run's history. Roadmap, For you and the command menu ask it for every card, and without it each question
 * reads the whole action ledger. */
export const V231_LEDGER_RUN_INDEX_DDL = "CREATE INDEX action_ledger_run ON action_ledger(run_id, action, id) WHERE run_id IS NOT NULL";

/**
 * v241: what one task's chat reads (task-conversation.ts CONVERSATION_SQL). Index-only, so the step is update-safe. A page
 * asks each table for one version's newest rows before a place, (time, id), and an index in that order gives them without
 * reading or sorting the rest.
 * - run_task_started, run_task_finished: when a task's runs began and ended.
 * - task_steer_task: a task's notes to its agent, delivered ones too. task_steer_pending holds only waiting ones.
 * - agent_question_task: what its agents asked while they kept working.
 * - plan_revision_task: its plans.
 * - decision_run: the questions a run stopped for, and their answers. `decision` names no task, so a task's are found by
 *   its runs and then sorted.
 * - diff_comment_run: the notes on one run's result. Only an ingested comment's source_key had an index.
 */
export const V241_STEPS = Object.freeze(["task-chat-indexes"] as const);
export const V241_DDL: readonly string[] = Object.freeze([
  "CREATE INDEX run_task_started ON run(task_ref, started_at, id)",
  "CREATE INDEX run_task_finished ON run(task_ref, finished_at, id)",
  "CREATE INDEX task_steer_task ON task_steer(task_ref, created_at, id)",
  "CREATE INDEX agent_question_task ON agent_question(task_ref, asked_at, id)",
  "CREATE INDEX plan_revision_task ON plan_revision(task_ref, created_at, id)",
  "CREATE INDEX decision_run ON decision(run)",
  "CREATE INDEX diff_comment_run ON diff_comment(run)",
]);

/** Indexes a v190 file no longer has. */
export const V190_DROPPED_INDEXES: readonly string[] = Object.freeze(["claim_by_task", "idx_direct_chat_ship_thread"]);

