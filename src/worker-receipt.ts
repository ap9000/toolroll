/**
 * Worker done receipts (Wave 2 — "Wake, don't poll"):
 * When a worker finishes a run (accepted success or terminal failure), Toolroll atomically marks a
 * durable pending receipt intent (`WORKER_DONE_PENDING_ACTION`) inside the settlement transaction,
 * then builds and records one compact, typed, machine-verified receipt (`outcome`, `files`, `checks`,
 * `head`) in `action_ledger` and bumps `wake` so Lead wakes immediately via `WakeHub`.
 *
 * If receipt construction or storage fails, the pending intent stays durable alongside a diagnosable
 * `WORKER_DONE_FAILED_ACTION` entry, and the assignment sweep / follow pass reconstructs the receipt
 * from durable Toolroll records so no done receipt is ever silently lost.
 */
import { readVerificationReceipt } from "./contracts/verification-receipt.js";
import { isSafeHandoffPath } from "./decision.js";
import { readVerifiedArtifact, redactSecretLines, scanForSecrets } from "./evidence.js";
import { changedFilesOf } from "./result-completion.js";
import type { Store } from "./store.js";
import { isVerificationReceipt } from "./verification-evidence.js";

export const WORKER_DONE_ACTION = "worker done receipt";
const WORKER_DONE_PENDING_ACTION = "worker done receipt pending";
const WORKER_DONE_FAILED_ACTION = "worker done receipt error";
const MAX_RECEIPT_FILES = 64;
const SHA_HEX = /^[0-9a-f]{7,64}$/i;

type WorkerDoneCheckStatus = "passed" | "failed" | "not-run" | "pending";

export type WorkerDoneCheckSummary = {
  status: WorkerDoneCheckStatus;
  exitCode: number | null;
  command: string | null;
};

export type WorkerDoneReceipt = {
  version: 1;
  taskId: string;
  rootId: string;
  runId: number;
  repo: string;
  outcome: "succeeded" | "failed";
  files: string[];
  checks: WorkerDoneCheckSummary;
  head: string | null;
  at: string;
};

export type PendingWorkerDoneIntent = {
  version: 1;
  taskId: string;
  rootId: string;
  runId: number;
  repo: string;
  outcome: "succeeded" | "failed";
  at: string;
};

export type RecordWorkerDoneInput = {
  taskId: string;
  rootId?: string;
  runId: number;
  repo: string;
  outcome: "succeeded" | "failed";
  files: readonly string[];
  checks: WorkerDoneCheckSummary;
  head: string | null;
};

function cleanCommand(raw: string | null): string | null {
  if (raw === null) return null;
  const redacted = redactSecretLines(raw, scanForSecrets(raw));
  const clean = redacted.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
  return clean === "" ? null : clean;
}

function cleanDiagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSecretLines(raw, scanForSecrets(raw));
  const clean = redacted.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return clean === "" ? "receipt build failed" : clean;
}

function rootIdOfTask(store: Store, taskId: string, provided?: string): string {
  if (provided !== undefined && provided.trim() !== "") return provided.trim();
  const family = store.taskFamilyOf(taskId, null, true);
  return family !== null && family.problem === null ? family.root.id : taskId;
}

/**
 * Read the exact check command sealed into `runId`'s own verification receipt artifact (never the project's
 * mutable `liveVerifyCommand`, which may have changed after the run executed).
 */
function sealedCheckCommandForRun(store: Store, runId: number, evRoot: string): string | null {
  const receipts = store.artifactsFor(runId).filter(isVerificationReceipt);
  if (receipts.length !== 1) return null;
  const artifact = receipts[0]!;
  if (artifact.truncated || artifact.redacted || artifact.captureStatus === "failed") return null;
  const verified = readVerifiedArtifact(evRoot, artifact);
  if (!verified.ok) return null;
  let raw: unknown;
  try { raw = JSON.parse(verified.content.toString("utf8")); } catch { return null; }
  const checked = readVerificationReceipt(raw);
  if (!checked.ok || checked.value.run !== runId) return null;
  return cleanCommand(checked.value.command.command);
}

/** Strict parser for a pending worker done intent row. */
function parsePendingWorkerDoneIntent(raw: string): PendingWorkerDoneIntent | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r["version"] !== 1) return null;
  if (typeof r["taskId"] !== "string" || r["taskId"].trim() === "") return null;
  if (typeof r["rootId"] !== "string" || r["rootId"].trim() === "") return null;
  if (typeof r["runId"] !== "number" || !Number.isSafeInteger(r["runId"]) || r["runId"] < 1) return null;
  if (typeof r["repo"] !== "string" || r["repo"].trim() === "") return null;
  if (r["outcome"] !== "succeeded" && r["outcome"] !== "failed") return null;
  if (typeof r["at"] !== "string" || Number.isNaN(Date.parse(r["at"]))) return null;
  return {
    version: 1,
    taskId: r["taskId"].trim(),
    rootId: r["rootId"].trim(),
    runId: r["runId"],
    repo: r["repo"].trim(),
    outcome: r["outcome"],
    at: r["at"],
  };
}

/** Strict parser for a stored worker done receipt row; invalid or tampered rows return null (never guessed). */
export function parseWorkerDoneReceipt(raw: string): WorkerDoneReceipt | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r["version"] !== 1) return null;
  if (typeof r["taskId"] !== "string" || r["taskId"].trim() === "") return null;
  if (typeof r["rootId"] !== "string" || r["rootId"].trim() === "") return null;
  if (typeof r["runId"] !== "number" || !Number.isSafeInteger(r["runId"]) || r["runId"] < 1) return null;
  if (typeof r["repo"] !== "string" || r["repo"].trim() === "") return null;
  if (r["outcome"] !== "succeeded" && r["outcome"] !== "failed") return null;
  if (!Array.isArray(r["files"]) || r["files"].length > MAX_RECEIPT_FILES) return null;
  const files: string[] = [];
  for (const f of r["files"] as unknown[]) {
    if (typeof f !== "string" || !isSafeHandoffPath(f)) return null;
    files.push(f.trim());
  }
  const c = r["checks"];
  if (typeof c !== "object" || c === null || Array.isArray(c)) return null;
  const cr = c as Record<string, unknown>;
  if (cr["status"] !== "passed" && cr["status"] !== "failed" && cr["status"] !== "not-run" && cr["status"] !== "pending") return null;
  const exitCode = cr["exitCode"];
  if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) return null;
  const command = cr["command"];
  if (command !== null && typeof command !== "string") return null;
  const head = r["head"];
  if (head !== null && (typeof head !== "string" || !SHA_HEX.test(head))) return null;
  if (typeof r["at"] !== "string" || Number.isNaN(Date.parse(r["at"]))) return null;
  return {
    version: 1,
    taskId: r["taskId"].trim(),
    rootId: r["rootId"].trim(),
    runId: r["runId"],
    repo: r["repo"].trim(),
    outcome: r["outcome"],
    files,
    checks: { status: cr["status"], exitCode, command: cleanCommand(command) },
    head,
    at: r["at"],
  };
}

/**
 * Record a durable typed worker done receipt and immediately bump the wake sequence so Lead wakes
 * via WakeHub instead of polling.
 */
export function recordWorkerDoneReceipt(
  store: Store,
  input: RecordWorkerDoneInput,
  now: Date,
): { id: number; receipt: WorkerDoneReceipt } {
  const family = store.taskFamilyOf(input.taskId, null, true);
  const rootId = input.rootId ?? (family !== null && family.problem === null ? family.root.id : input.taskId);
  const files: string[] = [];
  const seen = new Set<string>();
  for (const f of input.files) {
    if (!isSafeHandoffPath(f)) continue;
    const clean = f.trim();
    if (seen.has(clean)) continue;
    seen.add(clean);
    files.push(clean);
    if (files.length >= MAX_RECEIPT_FILES) break;
  }
  const head = input.head !== null && SHA_HEX.test(input.head.trim()) ? input.head.trim() : null;
  const receipt: WorkerDoneReceipt = {
    version: 1,
    taskId: input.taskId,
    rootId,
    runId: input.runId,
    repo: input.repo,
    outcome: input.outcome,
    files,
    checks: {
      status: input.checks.status,
      exitCode: input.checks.exitCode,
      command: cleanCommand(input.checks.command),
    },
    head,
    at: now.toISOString(),
  };
  const id = store.transact(() => {
    const ledgerId = store.recordAction({
      at: receipt.at,
      actor: "worker",
      repo: receipt.repo,
      taskId: receipt.rootId,
      runId: receipt.runId,
      action: WORKER_DONE_ACTION,
      outcome: JSON.stringify(receipt),
      source: "work",
      detail: `${receipt.outcome} · ${receipt.files.length} file${receipt.files.length === 1 ? "" : "s"} · checks ${receipt.checks.status}`,
    });
    store.bumpWake();
    return ledgerId;
  });
  return { id, receipt };
}

/** Read typed worker done receipts recorded after `afterId` in `repos`, advancing past malformed rows without guessing. */
export function readWorkerDoneReceiptsAfter(
  store: Pick<Store, "handle">,
  afterId: number,
  repos: readonly string[],
  limit = 50,
): { maxId: number; receipts: { id: number; receipt: WorkerDoneReceipt }[] } {
  if (repos.length === 0) return { maxId: afterId, receipts: [] };
  const rows = store.handle.prepare(`SELECT id, outcome FROM action_ledger
    WHERE action = ? AND source = 'work' AND id > ? AND repo IN (SELECT value FROM json_each(?))
    ORDER BY id ASC LIMIT ?`)
    .all(WORKER_DONE_ACTION, afterId, JSON.stringify(repos), limit);
  let maxId = afterId;
  const receipts: { id: number; receipt: WorkerDoneReceipt }[] = [];
  for (const row of rows) {
    const id = Number(row["id"]);
    if (id > maxId) maxId = id;
    const parsed = parseWorkerDoneReceipt(String(row["outcome"]));
    if (parsed !== null) receipts.push({ id, receipt: parsed });
  }
  return { maxId, receipts };
}

/** Latest valid worker done receipt recorded for `runId`, or null when none exists. */
export function latestWorkerDoneReceiptForRun(
  store: Pick<Store, "handle">,
  runId: number,
): WorkerDoneReceipt | null {
  const row = store.handle.prepare(`SELECT outcome FROM action_ledger
    WHERE action = ? AND source = 'work' AND run_id = ?
    ORDER BY id DESC LIMIT 1`).get(WORKER_DONE_ACTION, runId);
  return row === undefined ? null : parseWorkerDoneReceipt(String(row["outcome"]));
}

/**
 * Mark a durable pending worker done receipt intent (called inside the run settlement transaction so
 * a crash or receipt build failure never silently loses a finished run's wake signal).
 */
export function markWorkerDonePending(
  store: Store,
  input: { taskId: string; rootId?: string; runId: number; repo: string; outcome: "succeeded" | "failed" },
  now: Date,
): PendingWorkerDoneIntent {
  const intent: PendingWorkerDoneIntent = {
    version: 1,
    taskId: input.taskId,
    rootId: rootIdOfTask(store, input.taskId, input.rootId),
    runId: input.runId,
    repo: input.repo,
    outcome: input.outcome,
    at: now.toISOString(),
  };
  store.transact(() => {
    store.recordAction({
      at: intent.at,
      actor: "worker",
      repo: intent.repo,
      taskId: intent.rootId,
      runId: intent.runId,
      action: WORKER_DONE_PENDING_ACTION,
      outcome: JSON.stringify(intent),
      source: "work",
      detail: `${intent.outcome} · receipt pending`,
    });
    store.bumpWake();
  });
  return intent;
}

/** Record a diagnosable failure when building or storing a worker done receipt (leaving its pending intent intact). */
export function recordWorkerDoneReceiptFailure(
  store: Store,
  input: { taskId: string; rootId?: string; runId: number; repo: string; outcome: "succeeded" | "failed" },
  error: unknown,
  now: Date,
): void {
  const detail = cleanDiagnostic(error);
  const rootId = rootIdOfTask(store, input.taskId, input.rootId);
  const last = store.handle.prepare(`SELECT detail FROM action_ledger
    WHERE action = ? AND source = 'work' AND run_id = ?
    ORDER BY id DESC LIMIT 1`).get(WORKER_DONE_FAILED_ACTION, input.runId);
  if (last !== undefined && String(last["detail"] ?? "") === detail) return;
  store.transact(() => {
    store.recordAction({
      at: now.toISOString(),
      actor: "worker",
      repo: input.repo,
      taskId: rootId,
      runId: input.runId,
      action: WORKER_DONE_FAILED_ACTION,
      outcome: input.outcome,
      source: "work",
      detail,
    });
    store.bumpWake();
  });
}

/** Build and durably record a run's typed worker done receipt from verified run records (idempotent per runId). */
export function buildAndRecordWorkerDoneReceipt(
  store: Store,
  input: { taskId: string; rootId?: string; runId: number; repo: string; outcome: "succeeded" | "failed"; evRoot: string },
  now: Date,
): WorkerDoneReceipt {
  const existing = latestWorkerDoneReceiptForRun(store, input.runId);
  if (existing !== null) return existing;
  const files = input.outcome === "succeeded" ? (changedFilesOf(store, input.runId, input.evRoot) ?? []) : [];
  const check = store.runCheckFor(input.runId);
  const status: WorkerDoneCheckStatus = check === null
    ? "not-run"
    : check.status === "passed"
      ? "passed"
      : check.status === "failed"
        ? "failed"
        : "pending";
  const command = sealedCheckCommandForRun(store, input.runId, input.evRoot);
  const head = store.getRun(input.runId)?.headRevision ?? null;
  return recordWorkerDoneReceipt(
    store,
    {
      taskId: input.taskId,
      ...(input.rootId === undefined ? {} : { rootId: input.rootId }),
      runId: input.runId,
      repo: input.repo,
      outcome: input.outcome,
      files,
      checks: { status, exitCode: check?.exitCode ?? null, command },
      head,
    },
    now,
  ).receipt;
}

/** Pending worker done intents in `repos` that still lack a stored typed `WORKER_DONE_ACTION` receipt. */
function pendingWorkerDoneIntents(
  store: Pick<Store, "handle">,
  repos: readonly string[],
  limit = 50,
): PendingWorkerDoneIntent[] {
  if (repos.length === 0) return [];
  const rows = store.handle.prepare(`SELECT p.id, p.run_id, p.outcome FROM action_ledger p INDEXED BY action_ledger_run
    WHERE p.action = ? AND p.source = 'work' AND p.run_id IS NOT NULL
      AND p.repo IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (
        SELECT 1 FROM action_ledger d
        WHERE d.action = ? AND d.source = 'work' AND d.run_id = p.run_id
      )
    ORDER BY p.id ASC LIMIT ?`)
    .all(WORKER_DONE_PENDING_ACTION, JSON.stringify(repos), WORKER_DONE_ACTION, limit);
  const byRun = new Map<number, PendingWorkerDoneIntent>();
  for (const row of rows) {
    const parsed = parsePendingWorkerDoneIntent(String(row["outcome"]));
    if (parsed !== null) byRun.set(parsed.runId, parsed);
  }
  return [...byRun.values()];
}

/** Whether `repos` have any unfailed pending worker done receipt waiting to be built (avoids wake hot-loops). */
export function hasFreshPendingWorkerDoneReceipts(
  store: Pick<Store, "handle">,
  repos: readonly string[],
): boolean {
  if (repos.length === 0) return false;
  const row = store.handle.prepare(`SELECT 1 AS hit FROM action_ledger p INDEXED BY action_ledger_run
    WHERE p.action = ? AND p.source = 'work' AND p.run_id IS NOT NULL
      AND p.repo IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (
        SELECT 1 FROM action_ledger d
        WHERE d.action = ? AND d.source = 'work' AND d.run_id = p.run_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM action_ledger e
        WHERE e.action = ? AND e.source = 'work' AND e.run_id = p.run_id
      )
    LIMIT 1`)
    .get(WORKER_DONE_PENDING_ACTION, JSON.stringify(repos), WORKER_DONE_ACTION, WORKER_DONE_FAILED_ACTION);
  return row !== undefined;
}

/**
 * Reconstruct any pending worker done receipts in `repos` from durable Toolroll records.
 * Called on both receipt wake passes and fallback assignment sweeps so failed receipt builds recover.
 */
export function reconstructPendingWorkerDoneReceipts(
  store: Store,
  evRoot: string,
  repos: readonly string[],
  now: Date,
): { reconstructed: number; failed: number } {
  const pending = pendingWorkerDoneIntents(store, repos);
  let reconstructed = 0;
  let failed = 0;
  for (const intent of pending) {
    try {
      buildAndRecordWorkerDoneReceipt(store, { ...intent, evRoot }, now);
      reconstructed += 1;
    } catch (error) {
      failed += 1;
      try { recordWorkerDoneReceiptFailure(store, intent, error, now); } catch { /* leave pending for next sweep */ }
    }
  }
  return { reconstructed, failed };
}
