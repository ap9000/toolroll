/**
 * Approved per-project review checks (`project_review_check`) and the `run_review_check` broker tool
 * (plan-v2 §2.3 & §3 item 4, Toolroll 0.9.165 part A Slice 4).
 *
 * Security invariants:
 * - Only approver-signed suites in `project_review_check` (`purpose = 'review-only'`) may run, revalidated
 *   against the DB and canonical SHA-256 digest on EVERY call (honoring mid-review revocation).
 * - `shell` suites take ZERO caller arguments (passing `targets` refuses and runs nothing).
 * - `files` suites run `{ binary, baseArgs }` via `execFile` (`shell: false`), rejecting shell binaries,
 *   requiring every target to pass `repoPath()`, no leading `-`, glob match, `maxFiles` cap, segment-by-segment
 *   `lstatSync` no-symlink walk, regular non-hardlinked file (`isFile() && nlink === 1`), and `realpathSync`
 *   confinement inside the detached review checkout.
 * - Executes ONLY through non-overridable `fencedReviewCheckRunner` (read-only checkout, private TMPDIR +
 *   isolated TOOLROLL_DB, offline, zero credentials/keychain/sign-ins/fastGh, refuses when OS fence unavailable).
 * - Broker alone writes `review_check_receipt` (completely separate from `verificationEvidence`), bounding
 *   calls (six shared or one per part for larger reviews), timeout (90 s), and redacted+fenced output (24 KiB). Unconfigured/revoked suites, timeouts,
 *   fence failures, or write-needing tests record `status: "inconclusive"`.
 */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { approvedCommandShell, SETUP_ENV_ALLOWLIST, SETUP_ENV_DENYLIST } from "./builder.js";
import { fence } from "./brief-fence.js";
import { boundStreamHeadTail, redactSecretLines, scanForSecrets } from "./evidence.js";
import { neverRan, run as execRun } from "./exec.js";
import { fencedReviewCheckRunner } from "./invoke.js";
import { leadTokenEnvNames } from "./names.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import { repoPath, type ReviewBrokerToolDef, type ReviewLimit } from "./review-broker.js";
import type { Store } from "./store.js";
import { hardenedGit } from "./teardown-git.js";

export const REVIEW_CHECK_MAX_CALLS = 6;
const REVIEW_CHECK_MAX_TIMEOUT_MS = 90_000;
const REVIEW_CHECK_MAX_OUTPUT_BYTES = 24 * 1024;
const REVIEW_CHECK_MAX_FILES = 20;

const COMMAND_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const CREDENTIAL_IN_CMD_RE = /([A-Za-z0-9_-]*(?:token|secret|password|passwd|apikey|api_key|authorization|bearer|credential)[A-Za-z0-9_-]*\s*[=:]\s*)(?![$"']?\$)\S+/i;
const URL_CREDS_RE = /\/\/[^\s/@]+:[^\s/@]+@/;

/** Shell / command-launcher binaries forbidden in `files` mode (`execFile` argv-only suites). */
const FORBIDDEN_FILES_BINARIES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "csh", "tcsh", "ksh", "ash", "mksh",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
  "eval", "env", "xargs", "sudo", "su", "doas", "osascript", "exec",
]);

type ReviewCheckKind = "shell" | "files";
type ReviewCheckSetupPolicy = "none" | "readonly-deps";
type ReviewCheckStatus = "passed" | "failed" | "inconclusive" | "refused";

export type ProjectReviewCheck = {
  id: number;
  repo: string;
  commandId: string;
  kind: ReviewCheckKind;
  command: string | null;
  binary: string | null;
  baseArgs: readonly string[];
  targetGlobs: readonly string[];
  maxFiles: number;
  setupPolicy: ReviewCheckSetupPolicy;
  timeoutMs: number;
  purpose: "review-only";
  digest: string;
  approvedBy: string;
  approvedAt: string;
};

export type ApproveReviewCheckInput = {
  repo: string;
  commandId: string;
  kind: ReviewCheckKind;
  command?: string | null;
  binary?: string | null;
  baseArgs?: readonly string[];
  targetGlobs?: readonly string[];
  maxFiles?: number;
  setupPolicy?: ReviewCheckSetupPolicy;
  timeoutMs?: number;
  approvedBy: string;
};

export type ApproveReviewCheckResult =
  | { ok: true; check: ProjectReviewCheck }
  | { ok: false; problem: string };

function reviewCheckDigest(spec: {
  repo: string;
  commandId: string;
  kind: ReviewCheckKind;
  command: string | null;
  binary: string | null;
  baseArgs: readonly string[];
  targetGlobs: readonly string[];
  maxFiles: number;
  setupPolicy: ReviewCheckSetupPolicy;
  timeoutMs: number;
  purpose: "review-only";
}): string {
  return createHash("sha256").update(JSON.stringify({
    version: 1,
    repo: spec.repo,
    commandId: spec.commandId,
    kind: spec.kind,
    command: spec.command,
    binary: spec.binary,
    baseArgs: spec.baseArgs,
    targetGlobs: spec.targetGlobs,
    maxFiles: spec.maxFiles,
    setupPolicy: spec.setupPolicy,
    timeoutMs: spec.timeoutMs,
    purpose: spec.purpose,
  })).digest("hex");
}

function hasControlChars(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
}

function validGlobPattern(pattern: string): boolean {
  if (pattern === "" || pattern.length > 200 || hasControlChars(pattern)) return false;
  if (pattern.startsWith("/") || pattern.startsWith("-")) return false;
  const parts = pattern.split("/");
  if (parts.some(p => p === "" || p === "." || p === ".." || p === ".git")) return false;
  return true;
}

/** Deterministic, ReDoS-safe glob matcher supporting `*`, `**`, and `?` over normalized POSIX repo paths. */
function matchGlob(pattern: string, path: string): boolean {
  const patSegs = pattern.split("/");
  const pathSegs = path.split("/");
  const memo = new Map<string, boolean>();
  const matchSegment = (p: string, s: string): boolean => {
    let pi = 0;
    let si = 0;
    let starPi = -1;
    let starSi = -1;
    while (si < s.length) {
      if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
        pi++;
        si++;
      } else if (pi < p.length && p[pi] === "*") {
        starPi = pi++;
        starSi = si;
      } else if (starPi !== -1) {
        pi = starPi + 1;
        si = ++starSi;
      } else {
        return false;
      }
    }
    while (pi < p.length && p[pi] === "*") pi++;
    return pi === p.length;
  };
  const walk = (pi: number, si: number): boolean => {
    const key = `${pi}:${si}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok: boolean;
    if (pi === patSegs.length && si === pathSegs.length) {
      ok = true;
    } else if (pi === patSegs.length) {
      ok = false;
    } else if (patSegs[pi] === "**") {
      ok = walk(pi + 1, si) || (si < pathSegs.length && walk(pi, si + 1));
    } else if (si === pathSegs.length) {
      ok = false;
    } else {
      ok = matchSegment(patSegs[pi]!, pathSegs[si]!) && walk(pi + 1, si + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return walk(0, 0);
}

function rowToReviewCheck(row: Record<string, unknown>): ProjectReviewCheck | null {
  try {
    const kind = row["kind"] === "shell" || row["kind"] === "files" ? row["kind"] : null;
    const setupPolicy = row["setup_policy"] === "none" || row["setup_policy"] === "readonly-deps" ? row["setup_policy"] : null;
    if (kind === null || setupPolicy === null || row["purpose"] !== "review-only") return null;
    const baseArgs = JSON.parse(String(row["base_args_json"] ?? "[]")) as unknown;
    const targetGlobs = JSON.parse(String(row["target_globs"] ?? "[]")) as unknown;
    if (!Array.isArray(baseArgs) || !baseArgs.every((v): v is string => typeof v === "string")) return null;
    if (!Array.isArray(targetGlobs) || !targetGlobs.every((v): v is string => typeof v === "string")) return null;
    const repo = String(row["repo"]);
    const commandId = String(row["command_id"]);
    const command = row["command"] === null ? null : String(row["command"]);
    const binary = row["binary"] === null ? null : String(row["binary"]);
    const maxFiles = Number(row["max_files"]);
    const timeoutMs = Number(row["timeout_ms"]);
    const storedDigest = String(row["digest"]);
    const expected = reviewCheckDigest({
      repo,
      commandId,
      kind,
      command,
      binary,
      baseArgs,
      targetGlobs,
      maxFiles,
      setupPolicy,
      timeoutMs,
      purpose: "review-only",
    });
    if (storedDigest !== expected) return null;
    return {
      id: Number(row["id"]),
      repo,
      commandId,
      kind,
      command,
      binary,
      baseArgs,
      targetGlobs,
      maxFiles,
      setupPolicy,
      timeoutMs,
      purpose: "review-only",
      digest: storedDigest,
      approvedBy: String(row["approved_by"]),
      approvedAt: String(row["approved_at"]),
    };
  } catch {
    return null;
  }
}

export function approveReviewCheck(store: Store, input: ApproveReviewCheckInput, now: Date): ApproveReviewCheckResult {
  const repo = input.repo.trim();
  const commandId = input.commandId.trim();
  const approvedBy = input.approvedBy.trim();
  if (!repo) return { ok: false, problem: "Project path is required." };
  if (!approvedBy) return { ok: false, problem: "Approver identity is required." };
  if (!COMMAND_ID_RE.test(commandId)) {
    return { ok: false, problem: "Command ID must be 1–64 lowercase letters, digits, dots, underscores, or hyphens." };
  }
  const setupPolicy: ReviewCheckSetupPolicy = input.setupPolicy ?? "none";
  if (setupPolicy !== "none" && setupPolicy !== "readonly-deps") {
    return { ok: false, problem: "Setup policy must be 'none' or 'readonly-deps'." };
  }
  const timeoutMs = input.timeoutMs ?? REVIEW_CHECK_MAX_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > REVIEW_CHECK_MAX_TIMEOUT_MS) {
    return { ok: false, problem: `Time limit must be between 1 and ${REVIEW_CHECK_MAX_TIMEOUT_MS / 1000} seconds.` };
  }

  let command: string | null = null;
  let binary: string | null = null;
  let baseArgs: string[] = [];
  let targetGlobs: string[] = [];
  let maxFiles = 0;

  if (input.kind === "shell") {
    const raw = (input.command ?? "").trim();
    if (raw === "" || raw.length > 2000 || /[\r\n\u0000]/.test(raw)) {
      return { ok: false, problem: "Shell command must be a single line of up to 2000 characters." };
    }
    if (CREDENTIAL_IN_CMD_RE.test(raw) || URL_CREDS_RE.test(raw)) {
      return { ok: false, problem: "Command appears to contain an inline credential; refuse to approve." };
    }
    command = raw;
  } else if (input.kind === "files") {
    const rawBin = (input.binary ?? "").trim();
    if (rawBin === "" || rawBin.length > 512 || hasControlChars(rawBin) || /\s/.test(rawBin) || rawBin.includes("..")) {
      return { ok: false, problem: "Files runner binary must be a single executable name or path without spaces or traversal." };
    }
    const binBase = basename(rawBin).toLowerCase();
    if (FORBIDDEN_FILES_BINARIES.has(binBase)) {
      return { ok: false, problem: `Shell/launcher binary '${binBase}' is forbidden in argv-only files suites.` };
    }
    const rawArgs = input.baseArgs ?? [];
    if (rawArgs.length > 32 || rawArgs.some(a => typeof a !== "string" || a.length > 512 || hasControlChars(a))) {
      return { ok: false, problem: "Base arguments must be at most 32 plain strings without control characters." };
    }
    const rawGlobs = (input.targetGlobs ?? []).map(g => g.trim()).filter(Boolean);
    if (rawGlobs.length === 0 || rawGlobs.length > 32 || rawGlobs.some(g => !validGlobPattern(g))) {
      return { ok: false, problem: "Files suites require 1–32 valid repo-relative target globs (no leading '/', '-', '..', or '.git')." };
    }
    const max = input.maxFiles ?? 10;
    if (!Number.isInteger(max) || max < 1 || max > REVIEW_CHECK_MAX_FILES) {
      return { ok: false, problem: `Max files must be an integer between 1 and ${REVIEW_CHECK_MAX_FILES}.` };
    }
    binary = rawBin;
    baseArgs = [...rawArgs];
    targetGlobs = rawGlobs;
    maxFiles = max;
  } else {
    return { ok: false, problem: "Review check kind must be 'shell' or 'files'." };
  }

  const digest = reviewCheckDigest({
    repo,
    commandId,
    kind: input.kind,
    command,
    binary,
    baseArgs,
    targetGlobs,
    maxFiles,
    setupPolicy,
    timeoutMs,
    purpose: "review-only",
  });
  const atIso = now.toISOString();
  const id = store.transact(() => {
    store.handle.prepare("UPDATE project_review_check SET revoked_by = ?, revoked_at = ? WHERE repo = ? AND command_id = ? AND revoked_at IS NULL")
      .run(approvedBy, atIso, repo, commandId);
    const inserted = store.handle.prepare(`INSERT INTO project_review_check (
      repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review-only', ?, ?, ?)`).run(
      repo, commandId, input.kind, command, binary, JSON.stringify(baseArgs), JSON.stringify(targetGlobs),
      maxFiles, setupPolicy, timeoutMs, digest, approvedBy, atIso,
    );
    store.recordAction({
      at: atIso,
      actor: approvedBy,
      repo,
      taskId: null,
      runId: null,
      action: "review check approved",
      outcome: "approved",
      source: "policy",
      detail: `${commandId} (${input.kind}): ${(command ?? [binary, ...baseArgs].join(" ")).slice(0, 160)}`,
    });
    return Number(inserted.lastInsertRowid);
  });

  return {
    ok: true,
    check: {
      id,
      repo,
      commandId,
      kind: input.kind,
      command,
      binary,
      baseArgs,
      targetGlobs,
      maxFiles,
      setupPolicy,
      timeoutMs,
      purpose: "review-only",
      digest,
      approvedBy,
      approvedAt: atIso,
    },
  };
}

export function revokeReviewCheck(store: Store, repo: string, commandId: string, revokedBy: string, now: Date): boolean {
  const atIso = now.toISOString();
  return store.transact(() => {
    const res = store.handle.prepare("UPDATE project_review_check SET revoked_by = ?, revoked_at = ? WHERE repo = ? AND command_id = ? AND revoked_at IS NULL")
      .run(revokedBy, atIso, repo, commandId);
    if (Number(res.changes) === 0) return false;
    store.recordAction({
      at: atIso,
      actor: revokedBy,
      repo,
      taskId: null,
      runId: null,
      action: "review check revoked",
      outcome: "removed",
      source: "policy",
      detail: commandId,
    });
    return true;
  });
}

/** Read and digest-verify a currently live approved review check. Fails closed (returns null) if revoked or tampered. */
export function liveReviewCheck(store: Store, repo: string, commandId: string): ProjectReviewCheck | null {
  try {
    const row = store.handle.prepare("SELECT * FROM project_review_check WHERE repo = ? AND command_id = ? AND revoked_at IS NULL LIMIT 1")
      .get(repo, commandId) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return rowToReviewCheck(row);
  } catch {
    return null;
  }
}

/**
 * Revalidate the exact approval row ID, project (`repo`), commandId, non-revoked status, and canonical SHA-256 digest
 * immediately before spawning (B5). Fails closed on revocation, replacement, project change, or DB tampering.
 */
export function reviewCheckStillApproved(
  store: Store,
  expected: Pick<ProjectReviewCheck, "id" | "repo" | "commandId" | "digest">,
): boolean {
  try {
    const row = store.handle.prepare(
      "SELECT * FROM project_review_check WHERE id = ? AND repo = ? AND command_id = ? AND revoked_at IS NULL LIMIT 1",
    ).get(expected.id, expected.repo, expected.commandId) as Record<string, unknown> | undefined;
    if (row === undefined) return false;
    const verified = rowToReviewCheck(row);
    return verified !== null
      && verified.id === expected.id
      && verified.repo === expected.repo
      && verified.commandId === expected.commandId
      && verified.digest === expected.digest;
  } catch {
    return false;
  }
}

export function listReviewChecks(store: Store, repo: string): ProjectReviewCheck[] {
  try {
    const rows = store.handle.prepare("SELECT * FROM project_review_check WHERE repo = ? AND revoked_at IS NULL ORDER BY command_id")
      .all(repo) as Record<string, unknown>[];
    return rows.map(rowToReviewCheck).filter((one): one is ProjectReviewCheck => one !== null);
  } catch {
    return [];
  }
}

export type ValidateTargetsResult =
  | { ok: true; paths: readonly string[] }
  | { ok: false; problem: string };

/**
 * Validate caller-supplied target paths for an argv-only `files` suite:
 * - non-empty array within `maxFiles`, no duplicates, no leading `-`, valid `repoPath()` (no `..`, abs, `.git`, NUL),
 * - matches at least one approved glob in `globs`,
 * - every path segment verified with `lstatSync` (no symlinks anywhere along the path),
 * - final target is a regular non-hardlinked file (`isFile() && nlink === 1`),
 * - `realpathSync` stays strictly inside canonical `checkout`.
 */
export function validateReviewCheckTargets(
  checkout: string,
  targets: unknown,
  globs: readonly string[],
  maxFiles: number,
): ValidateTargetsResult {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, problem: "Files review checks require at least one target file path." };
  }
  if (maxFiles < 1 || targets.length > maxFiles) {
    return { ok: false, problem: `Too many targets (${targets.length}); maximum is ${maxFiles}.` };
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(checkout);
  } catch {
    return { ok: false, problem: "Review checkout root could not be resolved." };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of targets) {
    if (typeof raw !== "string") return { ok: false, problem: "Every target must be a string path." };
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("-")) {
      return { ok: false, problem: `Target '${trimmed.slice(0, 60)}' is not allowed (leading '-' or empty).` };
    }
    const clean = repoPath(trimmed);
    if (clean === null) {
      return { ok: false, problem: `Target '${trimmed.slice(0, 60)}' is not a valid repo-relative path.` };
    }
    if (seen.has(clean)) {
      return { ok: false, problem: `Duplicate target '${clean}'.` };
    }
    if (!globs.some(glob => matchGlob(glob, clean))) {
      return { ok: false, problem: `Target '${clean}' does not match any approved glob for this check.` };
    }
    const parts = clean.split("/");
    let cur = rootReal;
    for (const part of parts) {
      cur = join(cur, part);
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        return { ok: false, problem: `Target '${clean}' does not exist in the review checkout.` };
      }
      if (st.isSymbolicLink()) {
        return { ok: false, problem: `Target '${clean}' traverses a symbolic link.` };
      }
    }
    let finalStat;
    let finalReal: string;
    try {
      finalStat = lstatSync(cur);
      finalReal = realpathSync(cur);
    } catch {
      return { ok: false, problem: `Target '${clean}' could not be verified.` };
    }
    if (!finalStat.isFile() || finalStat.nlink !== 1) {
      return { ok: false, problem: `Target '${clean}' must be a regular non-hardlinked file.` };
    }
    if (finalReal !== rootReal && !finalReal.startsWith(rootReal + sep)) {
      return { ok: false, problem: `Target '${clean}' escapes the review checkout.` };
    }
    seen.add(clean);
    out.push(clean);
  }
  return { ok: true, paths: out };
}

const READONLY_FS_ERROR_RE = /\b(EROFS|EACCES|EPERM|read-only file system|permission denied|operation not permitted)\b/i;

function insertReviewCheckReceipt(
  store: Store,
  input: {
    reviewerRunId: number;
    sourceRunId: number;
    head: string;
    commandId: string;
    approvalDigest: string;
    targets: readonly string[];
    status: ReviewCheckStatus;
    exitCode: number | null;
    timedOut: boolean;
    outputDigest: string | null;
    excerpt: string | null;
    at: string;
  },
): number {
  const res = store.handle.prepare(`INSERT INTO review_check_receipt (
    reviewer_run, source_run, head, command_id, approval_digest, targets_json, status, exit_code, timed_out, output_digest, excerpt, at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.reviewerRunId,
    input.sourceRunId,
    input.head,
    input.commandId,
    input.approvalDigest,
    JSON.stringify(input.targets),
    input.status,
    input.exitCode,
    input.timedOut ? 1 : 0,
    input.outputDigest,
    input.excerpt,
    input.at,
  );
  return Number(res.lastInsertRowid);
}

export type RunReviewCheckToolContext = {
  part?: { index: number; total: number };
  onLimit?: (kind: ReviewLimit) => void;
  store: Store;
  repo: string;
  checkout: string;
  poolRoot: string;
  head: string;
  reviewerRunId: number;
  sourceRunId: number;
  clock: () => Date;
  evidenceRoot?: string | null;
  available?: () => boolean;
  /** Optional test seam invoked after preparation awaits and immediately before spawn revalidation. */
  beforeSpawnRevalidate?: () => Promise<void> | void;
};

/**
 * Create the broker-hosted `run_review_check` MCP tool for one detached read-only reviewer pass.
 * Enforces the part’s share of the review cap, per-call live approval & digest revalidation, checkout HEAD binding, target confinement,
 * non-overridable OS-fenced execution (`fencedReviewCheckRunner`), redacted+fenced output (24 KiB), and
 * broker-authored `review_check_receipt` persistence (never touching `verificationEvidence`).
 */
export function createRunReviewCheckTool(ctx: RunReviewCheckToolContext): ReviewBrokerToolDef {
  // Fixed shares depend only on the saved partition. Adoption needs no mutable count from a previous broker.
  const { index, total } = ctx.part ?? { index: 0, total: 1 };
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 0 || index >= total) throw Error("Invalid review part");
  const reviewCap = Math.max(REVIEW_CHECK_MAX_CALLS, total);
  const partCap = Math.floor(reviewCap / total) + (index < reviewCap % total ? 1 : 0);
  const allowance = `${partCap} check ${partCap === 1 ? "call" : "calls"} for this part, ${reviewCap} for the whole review`;
  let calls = 0;
  const git = hardenedGit(execRun);
  return {
    name: "run_review_check",
    description: `Run one approver-signed review check suite against the detached read-only review checkout (offline, zero credentials, ${allowance}, max 90s). Returns a broker-authored receipt ID.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["commandId"],
      properties: {
        commandId: { type: "string", description: "Approved review check command ID (e.g. 'quick', 'unit')." },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Target repo-relative files (ONLY for 'files' suites; forbidden for 'shell' suites).",
        },
      },
    },
    call: async (args) => {
      const atIso = ctx.clock().toISOString();
      const rawId = typeof args["commandId"] === "string" ? args["commandId"].trim() : "";
      const rawTargets = args["targets"];
      const safeId = COMMAND_ID_RE.test(rawId) ? rawId : "(invalid)";

      const respond = (payload: Record<string, unknown>, isError = false) => ({
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        ...(isError ? { isError: true } : {}),
      });

      if (calls >= partCap) {
        ctx.onLimit?.("checks");
        const reason = `Review check limit reached. Toolroll allows ${allowance}.`;
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: safeId,
          approvalDigest: "",
          targets: [],
          status: "refused",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: atIso,
        });
        return respond({ receiptId, commandId: safeId, head: ctx.head, status: "refused", reason }, true);
      }
      calls++;

      if (!COMMAND_ID_RE.test(rawId)) {
        const reason = "Invalid commandId format.";
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: safeId,
          approvalDigest: "",
          targets: [],
          status: "refused",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: atIso,
        });
        return respond({ receiptId, commandId: safeId, head: ctx.head, status: "refused", reason }, true);
      }

      // Per-call revalidation of the approver-signed suite (honors revocation mid-review!).
      const suite = liveReviewCheck(ctx.store, ctx.repo, rawId);
      if (suite === null) {
        const reason = `No active approved review check '${rawId}' is configured for this project.`;
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: rawId,
          approvalDigest: "",
          targets: [],
          status: "inconclusive",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: atIso,
        });
        return respond({ receiptId, commandId: rawId, head: ctx.head, status: "inconclusive", reason });
      }

      // Verify checkout HEAD matches the bound candidate head right before executing.
      if (!COMMIT_SHA.test(ctx.head)) {
        const reason = "Candidate head revision is invalid; refusing to run review check.";
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: suite.commandId,
          approvalDigest: suite.digest,
          targets: [],
          status: "refused",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: atIso,
        });
        return respond({ receiptId, commandId: suite.commandId, head: ctx.head, status: "refused", reason }, true);
      }
      const headCheck = await git("git", ["-C", ctx.checkout, "rev-parse", "HEAD"], { timeoutMs: 15_000 });
      if (headCheck.code !== 0 || headCheck.stdout.trim() !== ctx.head) {
        const reason = "Detached review checkout HEAD no longer matches the candidate revision.";
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: suite.commandId,
          approvalDigest: suite.digest,
          targets: [],
          status: "refused",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: atIso,
        });
        return respond({ receiptId, commandId: suite.commandId, head: ctx.head, status: "refused", reason }, true);
      }

      // Revalidate exact approval row, digest, and project after async git check.
      if (!reviewCheckStillApproved(ctx.store, suite)) {
        const reason = `Approved review check '${suite.commandId}' was revoked or changed before execution.`;
        const receiptId = insertReviewCheckReceipt(ctx.store, {
          reviewerRunId: ctx.reviewerRunId,
          sourceRunId: ctx.sourceRunId,
          head: ctx.head,
          commandId: suite.commandId,
          approvalDigest: suite.digest,
          targets: [],
          status: "refused",
          exitCode: null,
          timedOut: false,
          outputDigest: null,
          excerpt: reason,
          at: ctx.clock().toISOString(),
        });
        return respond({ receiptId, commandId: suite.commandId, head: ctx.head, status: "refused", reason }, true);
      }

      let file: string;
      let execArgs: readonly string[];
      let validatedTargets: readonly string[] = [];

      if (suite.kind === "shell") {
        if (rawTargets !== undefined && (!Array.isArray(rawTargets) || rawTargets.length > 0)) {
          const reason = `Shell review check '${suite.commandId}' accepts zero caller targets.`;
          const receiptId = insertReviewCheckReceipt(ctx.store, {
            reviewerRunId: ctx.reviewerRunId,
            sourceRunId: ctx.sourceRunId,
            head: ctx.head,
            commandId: suite.commandId,
            approvalDigest: suite.digest,
            targets: [],
            status: "refused",
            exitCode: null,
            timedOut: false,
            outputDigest: null,
            excerpt: reason,
            at: atIso,
          });
          return respond({ receiptId, commandId: suite.commandId, head: ctx.head, status: "refused", reason }, true);
        }
        const shell = approvedCommandShell(suite.command!);
        file = shell.file;
        execArgs = shell.args;
      } else {
        const validated = validateReviewCheckTargets(ctx.checkout, rawTargets, suite.targetGlobs, suite.maxFiles);
        if (!validated.ok) {
          const receiptId = insertReviewCheckReceipt(ctx.store, {
            reviewerRunId: ctx.reviewerRunId,
            sourceRunId: ctx.sourceRunId,
            head: ctx.head,
            commandId: suite.commandId,
            approvalDigest: suite.digest,
            targets: [],
            status: "refused",
            exitCode: null,
            timedOut: false,
            outputDigest: null,
            excerpt: validated.problem,
            at: atIso,
          });
          return respond({ receiptId, commandId: suite.commandId, head: ctx.head, status: "refused", reason: validated.problem }, true);
        }
        validatedTargets = validated.paths;
        file = suite.binary!;
        execArgs = [...suite.baseArgs, ...validated.paths];
      }

      const timeoutMs = Math.min(suite.timeoutMs, REVIEW_CHECK_MAX_TIMEOUT_MS);
      const runner = fencedReviewCheckRunner({
        store: ctx.store,
        repo: ctx.repo,
        checkout: ctx.checkout,
        poolRoot: ctx.poolRoot,
        evidenceRoot: ctx.evidenceRoot ?? null,
        setupPolicy: suite.setupPolicy,
        ...(ctx.available === undefined ? {} : { available: ctx.available }),
        beforeSpawn: () => reviewCheckStillApproved(ctx.store, suite),
        ...(ctx.beforeSpawnRevalidate === undefined ? {} : { beforeSpawnRevalidate: ctx.beforeSpawnRevalidate }),
      });

      const res = await runner(file, execArgs, {
        cwd: ctx.checkout,
        timeoutMs,
        envAllowlist: SETUP_ENV_ALLOWLIST,
        omitEnv: [...SETUP_ENV_DENYLIST, ...ALL_CREDENTIAL_ENV, ...leadTokenEnvNames(process.env)],
      });

      const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
      const hits = scanForSecrets(combined);
      const redacted = hits.length > 0 ? redactSecretLines(combined, hits) : combined;
      const bounded = boundStreamHeadTail(redacted, REVIEW_CHECK_MAX_OUTPUT_BYTES);
      const outputDigest = createHash("sha256").update(Buffer.from(redacted, "utf8")).digest("hex");

      const approvalRevoked = /approval was revoked or changed before spawn/i.test(res.stderr);
      let status: ReviewCheckStatus;
      if (approvalRevoked) {
        status = "refused";
      } else if (res.timedOut) {
        status = "inconclusive";
      } else if (neverRan(res)) {
        status = "inconclusive";
      } else if (res.code === 0) {
        status = "passed";
      } else if (/Protection for Toolroll’s files is unavailable|OS fence unavailable|could not be prepared|couldn't be bound/i.test(res.stderr) || READONLY_FS_ERROR_RE.test(combined)) {
        status = "inconclusive";
      } else {
        status = "failed";
      }

      const receiptId = insertReviewCheckReceipt(ctx.store, {
        reviewerRunId: ctx.reviewerRunId,
        sourceRunId: ctx.sourceRunId,
        head: ctx.head,
        commandId: suite.commandId,
        approvalDigest: suite.digest,
        targets: validatedTargets,
        status,
        exitCode: approvalRevoked ? null : res.code,
        timedOut: res.timedOut,
        outputDigest,
        excerpt: bounded,
        at: ctx.clock().toISOString(),
      });

      if (approvalRevoked) {
        return respond({
          receiptId,
          commandId: suite.commandId,
          head: ctx.head,
          status: "refused",
          reason: bounded.trim() || `Approved review check '${suite.commandId}' was revoked or changed before spawn.`,
        }, true);
      }

      return respond({
        receiptId,
        commandId: suite.commandId,
        head: ctx.head,
        status,
        exitCode: res.code,
        timedOut: res.timedOut,
        outputDigest,
        excerpt: fence(bounded),
      });
    },
  };
}
