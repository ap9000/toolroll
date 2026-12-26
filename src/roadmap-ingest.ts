/**
 * Durable reviewBeat capture of automatic review follow-ups and verified HandoffResult
 * followUps/notDone into Roadmap Inbox (plan §4 & §7 Slice 1B).
 *
 * Security & operational invariants:
 * - Bounded window (7 days) and bounded batch (<=25 per beat), yielding between items via
 *   `setImmediate` and honoring `shouldStop` so the worker event loop never freezes.
 * - `build_review`: 1 aggregated Inbox card per review (`schema = followup@1`, `origin_auto_review = 1`,
 *   `created_via = 'auto-review'`, `content_provenance = 'agent'`). Guarded against recursion via
 *   `isReviewFollowUpFamily` (which checks both `automatic-review` and `roadmap:auto-review`).
 * - `HandoffResult`: read STRICTLY through `structuredHandoffView` (SHA-256 verified artifact reader,
 *   never raw unverified files), capped at <=5 items per run, failing closed with a visible `failed`
 *   receipt on corruption or tamper.
 * - Every ingested string is redacted via `redactSecretLines` and stripped of forbidden control/disguised
 *   characters before persistence.
 * - Caps (`429`) and failures are recorded in `roadmap_ingest_receipt` and surfaced visibly via
 *   `readRecentIngestNotice`.
 */
import { isReviewFollowUpFamily } from "./build-review.js";
import type { BuildFinding, BuildFindings } from "./contracts/review-findings.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import { structuredHandoffView } from "./result-evidence-readers.js";
import { createRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import {
  parseRoadmapItemId,
  ROADMAP_GLOBAL_BOARD_ID,
  type RoadmapIngestNotice,
  type RoadmapPriority,
} from "./roadmap-types.js";
import { briefly, CONTROL_WRITER_WAIT_MS, isDatabaseBusy, type Store } from "./store.js";
import { hasDisguisedText, hasForbiddenControls } from "./decision.js";

const INGEST_WINDOW_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAX_BATCH = 25;
const MAX_HANDOFF_ITEMS_PER_RUN = 5;

const CONTROL_STRIP_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const DISGUISED_STRIP_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export type RoadmapIngestOptions = {
  repos: readonly string[];
  evidenceRoot: string;
  now: Date;
  maxBatch?: number;
  shouldStop?: () => boolean;
};

export type RoadmapIngestResult = {
  reviewCaptured: number;
  handoffCaptured: number;
  skipped: number;
  capped: number;
  errors: number;
};

function yieldTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/** Sanitize and secret-redact an untrusted string from review/handoff output so ingest never leaks or rejects secrets. */
function sanitizeIngestText(raw: string, multiline: boolean, maxChars: number): string {
  let clean = raw.replace(CONTROL_STRIP_RE, "").replace(DISGUISED_STRIP_RE, "");
  if (!multiline) clean = clean.replace(/\s+/g, " ");
  const hits = scanForSecrets(clean);
  if (hits.length > 0) clean = redactSecretLines(clean, hits);
  if (scanForSecrets(clean).length > 0) {
    clean = clean
      .split("\n")
      .map(line => (scanForSecrets(line).length > 0 ? "[redacted]" : line))
      .join("\n");
  }
  if (hasForbiddenControls(clean) || hasDisguisedText(clean)) {
    clean = clean.replace(/[^\x20-\x7e\n\t]/g, " ");
  }
  clean = clean.trim();
  if (clean.length > maxChars) clean = `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  return clean;
}

function defaultActorPerson(store: Store): string {
  const row = store.handle.prepare("SELECT name FROM approver WHERE revoked_at IS NULL AND role = 'approver' ORDER BY added_at ASC LIMIT 1").get() as { name?: string } | undefined;
  return row?.name ?? "system";
}

function boardForRepo(store: Store, repo: string): string {
  const row = store.handle.prepare("SELECT id FROM roadmap_board WHERE repo = ? LIMIT 1").get(repo) as { id?: string } | undefined;
  return row?.id ?? ROADMAP_GLOBAL_BOARD_ID;
}

function recordReceipt(
  store: Store,
  sourceKind: "build_review" | "handoff",
  sourceRunId: number,
  status: "captured" | "empty" | "skipped" | "capped" | "failed",
  counts: Record<string, number>,
  note: string | null,
  now: Date,
): void {
  briefly(store, () => store.handle.prepare(
    `INSERT INTO roadmap_ingest_receipt (source_kind, source_run_id, status, counts_json, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_kind, source_run_id) DO UPDATE SET
       status = excluded.status,
       counts_json = excluded.counts_json,
       note = excluded.note,
       created_at = excluded.created_at`,
  ).run(sourceKind, String(sourceRunId), status, JSON.stringify(counts), note === null ? null : sanitizeIngestText(note, false, 240), now.toISOString()), CONTROL_WRITER_WAIT_MS);
}

function linkFollowUpItem(store: Store, itemId: string, taskId: string, actorPerson: string, actorAgent: string, now: Date): void {
  const idNum = parseRoadmapItemId(itemId);
  if (idNum === null) return;
  if (store.getTask(taskId) === null) return;
  briefly(store, () => store.handle.prepare(
    `INSERT OR IGNORE INTO roadmap_item_task (item_id, task_id, relation, actor_person, actor_agent, created_at)
     VALUES (?, ?, 'follow-up', ?, ?, ?)`,
  ).run(idNum, taskId, actorPerson, actorAgent, now.toISOString()), CONTROL_WRITER_WAIT_MS);
}

function parseReviewFindings(raw: string | null): BuildFinding[] {
  if (raw === null || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as Partial<BuildFindings>;
    if (!Array.isArray(parsed.findings)) return [];
    return parsed.findings.filter(
      (f): f is BuildFinding =>
        f !== null && typeof f === "object"
        && typeof f.severity === "string"
        && typeof f.file === "string"
        && typeof f.scenario === "string",
    );
  } catch {
    return [];
  }
}

function formatReviewCardBody(taskId: string, runId: number, findings: readonly BuildFinding[]): string {
  const lines: string[] = [
    `Automatic review of \`${taskId}\` (run #${runId}) left ${findings.length} follow-up finding(s):`,
    "",
  ];
  for (const f of findings.slice(0, 30)) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    const scenario = sanitizeIngestText(f.scenario, false, 260);
    lines.push(`- **${f.severity}** \`${sanitizeIngestText(loc, false, 120)}\`: ${scenario}`);
  }
  if (findings.length > 30) {
    lines.push(`- _…and ${findings.length - 30} more finding(s) on run #${runId}._`);
  }
  return sanitizeIngestText(lines.join("\n"), true, 7500);
}

/**
 * Scan recent (7d) settled `build_review` rows and verified `HandoffResult` artifacts lacking a
 * `roadmap_ingest_receipt`, creating bounded Inbox follow-up cards with yielding between items.
 */
export async function captureRoadmapFollowUps(
  store: Store,
  options: RoadmapIngestOptions,
): Promise<RoadmapIngestResult> {
  const result: RoadmapIngestResult = { reviewCaptured: 0, handoffCaptured: 0, skipped: 0, capped: 0, errors: 0 };
  if (options.repos.length === 0) return result;
  if (options.shouldStop?.()) return result;

  const maxBatch = Math.max(1, Math.min(options.maxBatch ?? DEFAULT_MAX_BATCH, 50));
  const cutoffIso = new Date(options.now.getTime() - INGEST_WINDOW_MS).toISOString();
  const repoList = [...new Set(options.repos)];
  const repoPlaceholders = repoList.map(() => "?").join(", ");
  let processed = 0;

  // ---- Part A: Settled build_review rows (1 aggregated Inbox card per review) ---------------------------------------
  const reviewRows = store.handle.prepare(
    `SELECT br.run, br.task_id, br.repo, br.findings_json, br.sent_back_as, br.finished_at
     FROM build_review br
     LEFT JOIN roadmap_ingest_receipt rec
       ON rec.source_kind = 'build_review' AND rec.source_run_id = CAST(br.run AS TEXT)
     WHERE br.state = 'reviewed'
       AND br.finished_at IS NOT NULL
       AND br.finished_at >= ?
       AND br.repo IN (${repoPlaceholders})
       AND rec.source_run_id IS NULL
     ORDER BY br.finished_at ASC, br.run ASC
     LIMIT ?`,
  ).all(cutoffIso, ...repoList, maxBatch) as {
    run: number;
    task_id: string;
    repo: string;
    findings_json: string | null;
    sent_back_as: string | null;
    finished_at: string;
  }[];

  const actorPerson = reviewRows.length > 0 ? defaultActorPerson(store) : null;

  for (const row of reviewRows) {
    if (processed >= maxBatch || options.shouldStop?.()) break;
    processed += 1;
    try {
      const taskId = String(row.task_id);
      const runId = Number(row.run);
      const repo = String(row.repo);

      // Recursion guard: auto-review follow-up families never spawn grandchild cards.
      if (isReviewFollowUpFamily(store, taskId)) {
        recordReceipt(store, "build_review", runId, "skipped", { created: 0 }, "recursion-guard: task originated from automatic review", options.now);
        result.skipped += 1;
        await yieldTurn();
        continue;
      }

      const allFindings = parseReviewFindings(row.findings_json);
      // Include MEDIUM/LOW findings, plus HIGH findings only when the review did not auto-send-back.
      const actionable = row.sent_back_as === null
        ? allFindings
        : allFindings.filter(f => f.severity !== "HIGH");

      if (actionable.length === 0) {
        recordReceipt(store, "build_review", runId, "empty", { created: 0 }, null, options.now);
        await yieldTurn();
        continue;
      }

      const taskRow = store.getTask(taskId);
      const taskLabel = sanitizeIngestText(taskRow?.title ?? taskId, false, 110);
      const title = sanitizeIngestText(`Review follow-ups (${actionable.length}): ${taskLabel}`, false, 190);
      const body = formatReviewCardBody(taskId, runId, actionable);
      const priority: RoadmapPriority = actionable.some(f => f.severity === "HIGH" || f.severity === "MEDIUM") ? 2 : 1;
      const person = actorPerson ?? defaultActorPerson(store);
      const ctx: RoadmapWriteContext = {
        actor: { person, agent: "auto-review" },
        createdVia: "auto-review",
        provenance: "agent",
        repos: [repo],
        includeUnscoped: false,
        role: "approver",
        now: options.now,
        originAutoReview: true,
      };

      const created = briefly(store, () => createRoadmapItem(store, ctx, {
        boardId: boardForRepo(store, repo),
        repo,
        schemaId: "followup@1",
        title,
        body,
        priority,
        labels: ["source=auto-review"],
        fields: { source_task: taskId },
        dedupeKey: `auto-review:${runId}`,
        sourceRef: `run:${runId}`,
      }), CONTROL_WRITER_WAIT_MS);

      if (!created.ok) {
        if (created.status === 429) {
          recordReceipt(store, "build_review", runId, "capped", { created: 0, findings: actionable.length }, created.message, options.now);
          result.capped += 1;
        } else {
          recordReceipt(store, "build_review", runId, "failed", { created: 0, findings: actionable.length }, created.message, options.now);
          result.errors += 1;
        }
      } else {
        if (created.itemId !== null) {
          linkFollowUpItem(store, created.itemId, taskId, person, "auto-review", options.now);
        }
        recordReceipt(store, "build_review", runId, "captured", { created: created.replayed ? 0 : 1, findings: actionable.length }, null, options.now);
        if (!created.replayed) result.reviewCaptured += 1;
      }
    } catch (error) {
      if (isDatabaseBusy(error)) throw error;
      recordReceipt(store, "build_review", Number(row.run), "failed", { created: 0 }, error instanceof Error ? error.message : String(error), options.now);
      result.errors += 1;
    }
    await yieldTurn();
  }

  // ---- Part B: Verified HandoffResult followUps & notDone (<=5 per run, fail-closed reader) -------------------------
  const remaining = maxBatch - processed;
  if (remaining <= 0 || options.shouldStop?.()) return result;

  const handoffRuns = store.handle.prepare(
    `SELECT DISTINCT r.id AS run_id, tr.external_id AS task_id, tr.repo AS repo, r.finished_at
     FROM run r
     JOIN task_ref tr ON tr.id = r.task_ref AND tr.backend = 'built-in'
     JOIN artifact a ON a.run = r.id AND a.kind = 'handoff'
     LEFT JOIN roadmap_ingest_receipt rec
       ON rec.source_kind = 'handoff' AND rec.source_run_id = CAST(r.id AS TEXT)
     WHERE r.role = 'builder'
       AND r.finished_at IS NOT NULL
       AND r.finished_at >= ?
       AND r.outcome IN ('built', 'no-change', 'reported')
       AND tr.repo IN (${repoPlaceholders})
       AND rec.source_run_id IS NULL
     ORDER BY r.finished_at ASC, r.id ASC
     LIMIT ?`,
  ).all(cutoffIso, ...repoList, remaining) as {
    run_id: number;
    task_id: string;
    repo: string;
    finished_at: string;
  }[];

  const handoffPerson = handoffRuns.length > 0 ? (actorPerson ?? defaultActorPerson(store)) : null;

  for (const row of handoffRuns) {
    if (processed >= maxBatch || options.shouldStop?.()) break;
    processed += 1;
    const runId = Number(row.run_id);
    const taskId = String(row.task_id);
    const repo = String(row.repo);
    try {
      if (isReviewFollowUpFamily(store, taskId)) {
        recordReceipt(store, "handoff", runId, "skipped", { created: 0 }, "recursion-guard: task originated from automatic review", options.now);
        result.skipped += 1;
        await yieldTurn();
        continue;
      }

      const artifacts = store.artifactsFor(runId);
      const verified = structuredHandoffView(artifacts, options.evidenceRoot);
      if (verified === null) {
        // Fail closed: artifact existed in DB but failed SHA-256 verification or schema parsing.
        recordReceipt(store, "handoff", runId, "failed", { created: 0 }, `Verified handoff artifact for run #${runId} could not be read or failed integrity check.`, options.now);
        result.errors += 1;
        await yieldTurn();
        continue;
      }

      const rawCandidates: { text: string; kind: "follow-up" | "not-done" }[] = [
        ...verified.followUps.map(text => ({ text, kind: "follow-up" as const })),
        ...verified.report.notDone.map(text => ({ text, kind: "not-done" as const })),
      ];
      const seen = new Set<string>();
      const unique: { text: string; kind: "follow-up" | "not-done" }[] = [];
      for (const c of rawCandidates) {
        const clean = sanitizeIngestText(c.text, false, 180);
        if (clean === "") continue;
        const norm = clean.toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        unique.push({ text: clean, kind: c.kind });
      }

      if (unique.length === 0) {
        recordReceipt(store, "handoff", runId, "empty", { created: 0 }, null, options.now);
        await yieldTurn();
        continue;
      }

      const cappedToFive = unique.slice(0, MAX_HANDOFF_ITEMS_PER_RUN);
      const truncated = Math.max(0, unique.length - cappedToFive.length);
      const person = handoffPerson ?? defaultActorPerson(store);
      const targetBoard = boardForRepo(store, repo);
      const ctx: RoadmapWriteContext = {
        actor: { person, agent: "auto-handoff" },
        createdVia: "auto-handoff",
        provenance: "agent",
        repos: [repo],
        includeUnscoped: false,
        role: "approver",
        now: options.now,
      };

      let createdCount = 0;
      let hitCapMessage: string | null = null;
      let errMessage: string | null = null;

      for (let i = 0; i < cappedToFive.length; i += 1) {
        const entry = cappedToFive[i]!;
        const body = sanitizeIngestText(
          `Captured from ${entry.kind === "not-done" ? "unfinished work" : "follow-up"} in task \`${taskId}\` (run #${runId}):\n\n${entry.text}`,
          true,
          2000,
        );
        const created = briefly(store, () => createRoadmapItem(store, ctx, {
          boardId: targetBoard,
          repo,
          schemaId: "followup@1",
          title: entry.text,
          body,
          priority: entry.kind === "not-done" ? 2 : 1,
          labels: ["source=handoff", `kind=${entry.kind}`],
          fields: { source_task: taskId },
          dedupeKey: `auto-handoff:${runId}:${i + 1}`,
          sourceRef: `run:${runId}`,
        }), CONTROL_WRITER_WAIT_MS);
        if (!created.ok) {
          if (created.status === 429) {
            hitCapMessage = created.message;
            result.capped += 1;
            break;
          }
          errMessage = created.message;
          result.errors += 1;
          break;
        }
        if (created.itemId !== null) {
          linkFollowUpItem(store, created.itemId, taskId, person, "auto-handoff", options.now);
        }
        if (!created.replayed) {
          createdCount += 1;
          result.handoffCaptured += 1;
        }
      }

      if (hitCapMessage !== null) {
        recordReceipt(store, "handoff", runId, "capped", { created: createdCount, truncated }, hitCapMessage, options.now);
      } else if (errMessage !== null) {
        recordReceipt(store, "handoff", runId, "failed", { created: createdCount, truncated }, errMessage, options.now);
      } else {
        const note = truncated > 0 ? `Captured ${MAX_HANDOFF_ITEMS_PER_RUN} of ${unique.length} handoff follow-ups for run #${runId} (per-run cap ${MAX_HANDOFF_ITEMS_PER_RUN}).` : null;
        recordReceipt(store, "handoff", runId, "captured", { created: createdCount, truncated }, note, options.now);
      }
    } catch (error) {
      if (isDatabaseBusy(error)) throw error;
      recordReceipt(store, "handoff", runId, "failed", { created: 0 }, error instanceof Error ? error.message : String(error), options.now);
      result.errors += 1;
    }
    await yieldTurn();
  }

  return result;
}

/**
 * Summarize recent (7d) auto-ingest caps or failures from `roadmap_ingest_receipt` so the UI surfaces
 * them visibly instead of hiding dropped follow-ups. Scopes receipts to `repos` when bounded. Returns `null` when clean.
 */
export function readRecentIngestNotice(store: Store, now: Date, repos?: readonly string[] | null): RoadmapIngestNotice | null {
  if (repos !== undefined && repos !== null && repos.length === 0) return null;
  const cutoffIso = new Date(now.getTime() - INGEST_WINDOW_MS).toISOString();
  let repoClause = "1 = 1";
  const repoParams: string[] = [];
  if (repos !== undefined && repos !== null) {
    const ph = repos.map(() => "?").join(", ");
    repoClause = `r.rec_repo IN (${ph})`;
    repoParams.push(...repos);
  }
  const rows = store.handle.prepare(
    `SELECT r.status, r.note, r.created_at
     FROM (
       SELECT rec.status, rec.note, rec.created_at,
              CASE
                WHEN rec.source_kind = 'build_review' THEN (SELECT br.repo FROM build_review br WHERE CAST(br.run AS TEXT) = rec.source_run_id)
                WHEN rec.source_kind = 'handoff' THEN (SELECT tr.repo FROM run rn JOIN task_ref tr ON tr.id = rn.task_ref AND tr.backend = 'built-in' WHERE CAST(rn.id AS TEXT) = rec.source_run_id)
                ELSE NULL
              END AS rec_repo
       FROM roadmap_ingest_receipt rec
       WHERE rec.status IN ('capped', 'failed') AND rec.created_at >= ?
     ) r
     WHERE ${repoClause}
     ORDER BY r.created_at DESC LIMIT 25`,
  ).all(cutoffIso, ...repoParams) as { status: string; note: string | null; created_at: string }[];
  if (rows.length === 0) return null;
  let cappedCount = 0;
  let failedCount = 0;
  for (const r of rows) {
    if (r.status === "capped") cappedCount += 1;
    else if (r.status === "failed") failedCount += 1;
  }
  const latest = rows[0]!;
  return {
    cappedCount,
    failedCount,
    latestNote: latest.note,
  };
}
