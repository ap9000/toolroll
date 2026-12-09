/**
 * Worker done receipts (Wave 2 — "Wake, don't poll"):
 * When a worker finishes a run (accepted success or terminal failure), Toolroll records one compact,
 * typed, machine-verified receipt (`outcome`, `files`, `checks`, `head`) in `action_ledger` and
 * calls `store.bumpWake()` so Lead wakes immediately via `WakeHub` instead of polling all roots.
 */
import { isSafeHandoffPath } from "./decision.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import type { Store } from "./store.js";

export const WORKER_DONE_ACTION = "worker done receipt";
const MAX_RECEIPT_FILES = 64;
const SHA_HEX = /^[0-9a-f]{7,64}$/i;

export type WorkerDoneCheckStatus = "passed" | "failed" | "not-run" | "pending";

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
