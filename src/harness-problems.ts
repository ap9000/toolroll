/**
 * Harness problem reporting (rm-157): turns agent-reported harness failures (credential errors,
 * missing files the agent was told exist, silent tool failures, unworkable sandbox refusals)
 * into ONE idempotent Needs-you attention notification per distinct problem.
 *
 * Uses the same episode-keyed notification machinery as dispatch stall alerts (`src/dispatch-skip.ts`
 * and `store.enqueueEpisode`): while an open item exists for `(scope, kind, target|summary)`, repeats
 * from retries or sibling agents collapse into it; once resolved, a recurrence opens a fresh item.
 *
 * Reports are strictly non-blocking: ingesting them never fails or alters the run outcome.
 */

import { TOOL_NAMES } from "./contracts/tool-names.js";
import { currentActor } from "./actor.js";
import { ACCESS } from "./oauth-names.js";
import { KEY_REFUSED, SIGN_IN_NEXT } from "./tool-connection.js";
import { createHash, randomUUID } from "node:crypto";
import {
  HARNESS_PROBLEM_KINDS,
  harnessProblemIdentityText,
  sanitizeHarnessProblems,
  stripUntrustedHarnessMarkup,
  type HarnessProblem,
  type HarnessProblemKind,
} from "./contracts/harness-problem.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import type { NotificationSource, Store } from "./store.js";

export const HARNESS_PROBLEM_KIND = "harness-problem" as const;

/** Max distinct harness-problem notification rows one run may create across all payloads. */
export const HARNESS_PROBLEMS_MAX_PER_RUN = 5;
/** Max distinct open (unresolved) harness-problem items per project/scope; further reports fold into an existing open item's count. */
export const HARNESS_PROBLEMS_MAX_OPEN_PER_SCOPE = 5;
/** Max distinct harness-problem rows created per project/scope within `HARNESS_PROBLEMS_WINDOW_MS`. */
export const HARNESS_PROBLEMS_MAX_PER_SCOPE_WINDOW = 10;
/** Rolling flood-prevention window (1 hour) for per-project/scope ingestion caps. */
export const HARNESS_PROBLEMS_WINDOW_MS = 60 * 60 * 1000;
/** Retention window after a run ends (or after creation when unattached to a run) before open reports auto-resolve (24 hours). */
export const HARNESS_PROBLEM_RETENTION_MS = 24 * 60 * 60 * 1000;

export type DismissHarnessProblemResult =
  | { ok: true; resolved: number; id: number; dedupeKey: string }
  | { ok: false; status: 400 | 403 | 404; message: string };

export type HarnessProblemAgentRole = "builder" | "reviewer" | "planner" | "repair" | "lead";

export type RecordHarnessProblemsInput = {
  problems: readonly HarnessProblem[];
  source: NotificationSource;
  agentRole: HarnessProblemAgentRole;
  taskId?: string | null;
  runId?: number | null;
  turnId?: number | null;
  /** Whether these alert the owner, when the caller knows: false when the same ending already sends one, true when nothing
   * else says what stopped the work. By default only a credential does, or a report with no run. */
  alert?: boolean;
  now: Date;
};

export type RecordHarnessProblemsResult = {
  recorded: number;
  deduplicated: number;
  folded: number;
  suppressed: number;
  keys: string[];
  hints: string[];
};

export type OpenHarnessProblem = {
  id: number;
  dedupeKey: string;
  kind: HarnessProblemKind;
  agentRole: HarnessProblemAgentRole | null;
  /** Toolroll-written title: never contains agent-authored text. */
  subject: string;
  /** Full plain-text notification body (attributed quote + Toolroll recovery hint). */
  body: string;
  /** Toolroll-written attribution line, e.g. "Reported by builder in run #42:". */
  attribution: string;
  /** Sanitized, markup-stripped, secret-redacted agent text ONLY. */
  quotedText: string;
  /** Toolroll-written recovery hint (never agent-authored text). */
  recoveryHint: string;
  /** Number of reports folded into this open item (>= 1). */
  reportCount: number;
  tool: string | null;
  link: string | null;
  project: string | null;
  taskRef: number | null;
  taskId: string | null;
  sourceRun: number | null;
  createdAt: string;
};

const KIND_SET: ReadonlySet<string> = new Set(HARNESS_PROBLEM_KINDS);

const KIND_TITLE_NOUNS: Readonly<Record<HarnessProblemKind, string>> = {
  credential: "a credential",
  "missing-file": "a missing file",
  "tool-failure": "a tool failure",
  "sandbox-refusal": "a sandbox refusal",
  other: "a harness issue",
};

/** Toolroll-written title for a harness problem Needs-you item; never includes agent-authored text. */
export function harnessProblemTitle(kind: HarnessProblemKind): string {
  return `An agent reported a problem with ${KIND_TITLE_NOUNS[kind]}`;
}

const RECOVERY_HINTS: Readonly<Record<HarnessProblemKind, string>> = {
  credential: "Check the sign-in in Settings → Integrations.",
  "missing-file": "Restore the missing file or program.",
  "tool-failure": "Test the tool in Settings → Tools.",
  "sandbox-refusal": "Review the project’s permissions in Settings.",
  other: "Open the report to see what failed.",
};

/** Plain-English recovery hint for a harness problem kind. */
export function harnessProblemRecoveryHint(kind: HarnessProblemKind): string {
  return RECOVERY_HINTS[kind];
}

// A provider or local program can own these failures even when the Lead made the call.
const externalTools = new Set(["search_web", "read_web_page", "read_github", "shared_browser"]);
function ownTool(problem: Pick<HarnessProblem, "kind" | "target">, role: HarnessProblemAgentRole | null): string | null {
  if (problem.kind !== "tool-failure" || !problem.target) return null;
  const prefix = /^(toolroll|lead)[.:]/.exec(problem.target);
  if (!prefix && role !== "lead") return null;
  const name = problem.target.slice(prefix?.[0].length ?? 0);
  if (!Object.hasOwn(TOOL_NAMES, name) || externalTools.has(name)) return null;
  const source = TOOL_NAMES[name as keyof typeof TOOL_NAMES];
  if (prefix?.[1] !== "toolroll" && source === "gateway") return null;
  return name;
}

const DIAGNOSTIC_HINT = "Recorded in Settings under Tool diagnostics.";

function reportAdvice(kind: HarnessProblemKind, target: string | undefined, role: HarnessProblemAgentRole | null): string {
  if (role === "lead" && target && kind !== "credential" && /^toolroll(?:$|[.:/\s])/i.test(target) && !externalTools.has(target.replace(/^toolroll[.:]/i, ""))) {
    return "Ask the person who manages Toolroll to check this error.";
  }
  return harnessProblemRecoveryHint(kind);
}

// The quote is free text. Trust the target marker only when the stored identity also matches.
function reportedTarget(key: string, quote: string): string | null {
  const target = quote.split(" · Target: ");
  if (target.length !== 2) return null;
  const name = target[1]!.split(" · Detail: ")[0]!;
  const prefix = harnessProblemPrefix(key.split(":")[1]!, { kind: kindFromDedupeKey(key), target: name, summary: "" });
  return key.startsWith(prefix + ":") ? name : null;
}

function reportedTool(key: string, quote: string, role: HarnessProblemAgentRole | null): string | null {
  const target = reportedTarget(key, quote);
  // Earlier reports lost the double underscores in the MCP namespace to Markdown.
  return target ? ownTool({ kind: kindFromDedupeKey(key), target: target.replace(/^mcptoolroll/, "toolroll.") }, role) : null;
}

function turnOwner(store: Store, attribution: string): string | null {
  const turn = /^Reported by Lead in turn #(\d+)\b/.exec(attribution)?.[1];
  if (!turn) return null;
  const row = store.handle.prepare("SELECT approver FROM mate_turn WHERE id = ?").get(Number(turn));
  return row ? String(row["approver"]) : null;
}

/** Whether a report is the owner's to act on now: a sign-in, or one no run stands behind. A run that meets anything else
 * either works around it, and says so in its result, or fails, and that failure is its own alert. */
function needsOwner(kind: HarnessProblemKind, sourceRun: number | null): boolean {
  return kind === "credential" || sourceRun === null;
}

export function scrubSecrets(text: string): string {
  const hits = scanForSecrets(text);
  return hits.length > 0 ? redactSecretLines(text, hits) : text;
}

function clip(text: string, max: number): string {
  const clean = stripUntrustedHarnessMarkup(text);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function kindFromDedupeKey(dedupeKey: string): HarnessProblemKind {
  // Format: harness-problem:<scopeKey>:<kind>:<fp>:<suffix>
  const parts = dedupeKey.split(":");
  const raw = parts[2] ?? "";
  return KIND_SET.has(raw) ? (raw as HarnessProblemKind) : "other";
}

function roleFromAttribution(attribution: string): HarnessProblemAgentRole | null {
  const match = /^Reported by (builder|reviewer|planner|repair|Lead)\b/.exec(attribution);
  if (match === null) return null;
  const word = match[1]!;
  return word === "Lead" ? "lead" : (word as HarnessProblemAgentRole);
}

/** Toolroll-written attribution header for an agent-reported harness problem quote. */
export function formatAgentQuoteAttribution(
  agentRole: HarnessProblemAgentRole,
  runId: number | null,
  turnId: number | null,
  taskId: string | null,
): string {
  const roleWord = agentRole === "lead" ? "Lead" : agentRole;
  const taskSuffix = taskId !== null && taskId !== "" ? ` (task ${taskId})` : "";
  if (runId !== null && Number.isSafeInteger(runId) && runId > 0) {
    return `Reported by ${roleWord} in run #${runId}${taskSuffix}:`;
  }
  if (turnId !== null && Number.isSafeInteger(turnId) && turnId > 0) {
    return `Reported by ${roleWord} in turn #${turnId}${taskSuffix}:`;
  }
  if (taskId !== null && taskId !== "") {
    return `Reported by ${roleWord} in task ${taskId}:`;
  }
  return `Reported by ${roleWord}:`;
}

function formatNotificationBody(parts: {
  attribution: string;
  quotedText: string;
  recoveryHint: string;
  reportCount: number;
}): string {
  return [
    parts.attribution,
    `> ${parts.quotedText}`,
    ...(parts.reportCount > 1 ? [`Reports folded: ${parts.reportCount}`] : []),
    `Recovery: ${parts.recoveryHint}`,
  ].join("\n");
}

function parseNotificationBody(
  body: string,
  dedupeKey: string,
): { kind: HarnessProblemKind; agentRole: HarnessProblemAgentRole | null; attribution: string; quotedText: string; recoveryHint: string; reportCount: number } {
  const kind = kindFromDedupeKey(dedupeKey);
  let recoveryHint = harnessProblemRecoveryHint(kind);
  const lines = body.split("\n");
  const first = lines[0]?.trim() ?? "";
  const second = lines[1] ?? "";
  if (first.startsWith("Reported by ") && first.endsWith(":") && second.startsWith("> ")) {
    const attribution = first;
    const quotedText = stripUntrustedHarnessMarkup(second.slice(2));
    if (reportedTool(dedupeKey, quotedText, roleFromAttribution(attribution))) recoveryHint = DIAGNOSTIC_HINT;
    else if (lines.includes(`Recovery: ${SIGN_IN_NEXT}.`)) recoveryHint = `${SIGN_IN_NEXT}.`;
    else recoveryHint = reportAdvice(kind, reportedTarget(dedupeKey, quotedText) ?? undefined, roleFromAttribution(attribution));
    let reportCount = 1;
    for (const line of lines.slice(2)) {
      const countMatch = /^Reports folded:\s*(\d+)$/.exec(line.trim());
      if (countMatch !== null) {
        const parsed = Number(countMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed > 1) reportCount = parsed;
      }
    }
    return { kind, agentRole: roleFromAttribution(attribution), attribution, quotedText, recoveryHint, reportCount };
  }
  // Safe fallback for any pre-B1 row: never expose raw unattributed body as Toolroll copy.
  const quotedText = clip(scrubSecrets(body), 500);
  return { kind, agentRole: null, attribution: "Reported by an agent:", quotedText, recoveryHint, reportCount: 1 };
}

function scopeKeyFor(store: Store, source: NotificationSource): { scopeKey: string; taskId: string | null; project: string | null } {
  if ("run" in source) {
    const run = store.getRun(source.run);
    if (run !== null) {
      const ref = store.refForId(run.taskRef);
      const project = ref?.repo ?? null;
      const taskId = ref?.externalId ?? null;
      if (project !== null && project !== "") {
        return { scopeKey: `project-${hashHex(project, 12)}`, taskId, project };
      }
      return { scopeKey: `task-${run.taskRef}`, taskId, project: null };
    }
    return { scopeKey: `run-${source.run}`, taskId: null, project: null };
  }
  if ("taskRef" in source) {
    const ref = store.refForId(source.taskRef);
    const project = ref?.repo ?? null;
    const taskId = ref?.externalId ?? null;
    if (project !== null && project !== "") {
      return { scopeKey: `project-${hashHex(project, 12)}`, taskId, project };
    }
    return { scopeKey: `task-${source.taskRef}`, taskId, project: null };
  }
  if ("project" in source) {
    return { scopeKey: `project-${hashHex(source.project, 12)}`, taskId: null, project: source.project };
  }
  return { scopeKey: "installation", taskId: null, project: null };
}

function hashHex(input: string, length: number): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, length);
}

/**
 * Stable episode prefix for one distinct harness problem in a scope.
 * Uses 16 hex chars (never 32+) so Lead view redaction does not scrub it as a `[digest]`.
 */
export function harnessProblemPrefix(scopeKey: string, problem: Pick<HarnessProblem, "kind" | "target" | "summary">): string {
  const text = harnessProblemIdentityText(problem);
  const identity = problem.kind === "tool-failure" && !problem.target ? "summary:" + text : text;
  const fp = hashHex(`${problem.kind}\0${identity}`, 16);
  return `${HARNESS_PROBLEM_KIND}:${scopeKey}:${problem.kind}:${fp}`;
}

/** Pick a fresh episode suffix that never collides with a previously resolved row under the same prefix. */
function nextEpisodeSuffix(store: Store, prefix: string, base: string): string {
  const head = `${prefix}:`;
  const candidate = `${head}${base}`;
  if (store.handle.prepare("SELECT 1 FROM notification WHERE dedupe_key = ? LIMIT 1").get(candidate) === undefined) {
    return base;
  }
  for (let n = 2; n <= 1_000; n += 1) {
    const next = `${base}-${n}`;
    if (store.handle.prepare("SELECT 1 FROM notification WHERE dedupe_key = ? LIMIT 1").get(`${head}${next}`) === undefined) {
      return next;
    }
  }
  return `${base}-${randomUUID()}`;
}

/** Increment the folded report count on an existing open harness-problem notification row. */
function foldIntoOpenNotification(
  store: Store,
  row: { id: number; dedupeKey: string; body: string },
  reported: { stamp: string; runId: number | null },
): void {
  const parsed = parseNotificationBody(row.body, row.dedupeKey);
  const updatedBody = formatNotificationBody({
    attribution: parsed.attribution,
    quotedText: parsed.quotedText,
    recoveryHint: parsed.recoveryHint,
    reportCount: parsed.reportCount + 1,
  });
  // A repeat report is fresh evidence the problem is ongoing: move its time (and run, when known) forward so the
  // reporting turn's own auto-resolve doesn't clear it on finishing.
  const runId = reported.runId !== null && Number.isSafeInteger(reported.runId) && reported.runId > 0 ? reported.runId : null;
  store.handle
    .prepare("UPDATE notification SET body = ?, created_at = ?, source_run = COALESCE(?, source_run) WHERE id = ? AND kind = ? AND resolved_at IS NULL")
    .run(updatedBody, reported.stamp, runId, row.id, HARNESS_PROBLEM_KIND);
}

function episodePrefixOf(dedupeKey: string): string {
  // Format: harness-problem:<scopeKey>:<kind>:<fp>:<suffix>
  const parts = dedupeKey.split(":");
  return parts.length >= 4 ? parts.slice(0, 4).join(":") : dedupeKey;
}

/**
 * Record agent-reported harness problems as idempotent, flood-bounded Needs-you attention items:
 * - Exact open duplicates fold into the existing item's report count.
 * - Cumulative store-enforced quotas bound distinct rows per run (`HARNESS_PROBLEMS_MAX_PER_RUN`),
 *   open items per project/scope (`HARNESS_PROBLEMS_MAX_OPEN_PER_SCOPE`), and total rows per
 *   project/scope per rolling window (`HARNESS_PROBLEMS_MAX_PER_SCOPE_WINDOW` per hour).
 * - Excess reports fold into an existing open item's count (preferring the same kind in scope),
 *   or are suppressed if the window quota is exhausted with no open item to fold into.
 * Secrets in agent text are redacted and markup is stripped before storage.
 */
export function recordHarnessProblems(store: Store, input: RecordHarnessProblemsInput): RecordHarnessProblemsResult {
  const cleaned = sanitizeHarnessProblems(input.problems);
  if (cleaned.length === 0) return { recorded: 0, deduplicated: 0, folded: 0, suppressed: 0, keys: [], hints: [] };

  const scope = scopeKeyFor(store, input.source);
  const taskId = input.taskId !== undefined && input.taskId !== null && input.taskId !== "" ? input.taskId : scope.taskId;
  const runId = input.runId ?? ("run" in input.source ? input.source.run : null);
  const turnId = input.turnId ?? null;
  const link = taskId !== null ? `/t/${encodeURIComponent(taskId)}` : "/system";
  const stamp = input.now.toISOString();
  const attribution = formatAgentQuoteAttribution(input.agentRole, runId, turnId, taskId);
  const owner = turnOwner(store, attribution) ?? currentActor()?.account ?? null;
  const personalScope = owner === null ? scope.scopeKey : `${scope.scopeKey}-${hashHex(owner, 12)}`;
  const windowStart = new Date(input.now.getTime() - HARNESS_PROBLEMS_WINDOW_MS).toISOString();

  return store.transact(() => {
    let recorded = 0;
    let deduplicated = 0;
    let folded = 0;
    let suppressed = 0;
    const keys: string[] = [];
    const hints: string[] = [];

    for (const rawProblem of cleaned) {
      const summary = clip(scrubSecrets(rawProblem.summary), 240);
      const target = rawProblem.target === undefined ? undefined : clip(scrubSecrets(rawProblem.target), 200);
      const detail = rawProblem.detail === undefined ? undefined : clip(scrubSecrets(rawProblem.detail), 500);
      if (summary === "") continue;

      const problem: HarnessProblem = {
        kind: rawProblem.kind,
        summary,
        ...(target !== undefined && target !== "" ? { target } : {}),
        ...(detail !== undefined && detail !== "" ? { detail } : {}),
      };
      const internal = ownTool(problem, input.agentRole);
      const scopeKey = internal ? personalScope + "-diagnostic" : personalScope;
      const scopeHead = `${HARNESS_PROBLEM_KIND}:${scopeKey}:`;
      const prefix = harnessProblemPrefix(scopeKey, problem);
      const prefixHead = `${prefix}:`;
      const service = !internal && scope.project && problem.target && (problem.kind === "credential" || problem.kind === "tool-failure")
        && store.handle.prepare(`SELECT CASE WHEN json_valid(last_test_json) THEN
             json_extract(last_test_json, '$.connection') = 'sign-in' OR json_extract(last_test_json, '$.problem') = ? END AS refused
           FROM project_tool WHERE repo = ? AND name = ? AND state = 'active' AND json_valid(spec_json)
             AND json_extract(spec_json, '$.transport') = 'http' AND json_extract(spec_json, '$.bearer') = ? LIMIT 1`)
          .get(KEY_REFUSED, scope.project, problem.target.replace(/^mcp:/, ""), ACCESS);
      const signIn = service && (problem.kind === "credential" || service["refused"] === 1);
      const hint = internal ? DIAGNOSTIC_HINT : signIn ? `${SIGN_IN_NEXT}.` : reportAdvice(problem.kind, problem.target, input.agentRole);

      // Reports for the owner and quiet ones have their own quotas and fold only among their own, so a quiet one can't
      // absorb or crowd out an alert. The push class keeps them apart: the same problem reported for the owner raises a
      // quiet row to an alert, and nothing lowers one.
      const forOwner = !internal && (input.alert ?? needsOwner(problem.kind, runId));
      const sameClass = forOwner ? "push_class IS NOT NULL" : "push_class IS NULL";

      // 1. Exact open episode match: deduplicate and fold into existing open item's reportCount.
      const existingExact = store.handle.prepare(
        `SELECT id, dedupe_key, body FROM notification
         WHERE kind = ? AND resolved_at IS NULL AND dedupe_key >= ? AND dedupe_key < ?
         ORDER BY dedupe_key DESC LIMIT 1`,
      ).get(HARNESS_PROBLEM_KIND, prefixHead, prefix + ";") as { id: number; dedupe_key: string; body: string } | undefined;
      if (existingExact !== undefined) {
        foldIntoOpenNotification(store, {
          id: Number(existingExact.id),
          dedupeKey: String(existingExact.dedupe_key),
          body: String(existingExact.body),
        }, { stamp, runId });
        if (internal) store.handle.prepare("UPDATE notification SET push_class = NULL WHERE id = ? AND push_class IS NOT NULL").run(existingExact.id);
        if (forOwner) store.handle.prepare("UPDATE notification SET push_class = 'attention', recipient = COALESCE(recipient, ?) WHERE id = ? AND push_class IS NULL").run(owner, existingExact.id);
        deduplicated += 1;
        keys.push(prefix);
        hints.push(hint);
        continue;
      }

      // 2. Store-enforced flood quotas across payloads: per-run, per-scope open, and per-scope rolling window.
      const runCapped = runId !== null && Number.isSafeInteger(runId) && runId > 0
        && Number(
          (store.handle.prepare(
            `SELECT COUNT(*) AS n FROM notification WHERE kind = ? AND ${sameClass} AND source_run = ?`,
          ).get(HARNESS_PROBLEM_KIND, runId) as { n: number } | undefined)?.n ?? 0,
        ) >= HARNESS_PROBLEMS_MAX_PER_RUN;

      const openScopeCount = Number(
        (store.handle.prepare(
          `SELECT COUNT(*) AS n FROM notification WHERE kind = ? AND ${sameClass} AND resolved_at IS NULL AND substr(dedupe_key, 1, ?) = ?`,
        ).get(HARNESS_PROBLEM_KIND, scopeHead.length, scopeHead) as { n: number } | undefined)?.n ?? 0,
      );
      const scopeOpenCapped = openScopeCount >= HARNESS_PROBLEMS_MAX_OPEN_PER_SCOPE;

      const windowScopeCount = Number(
        (store.handle.prepare(
          `SELECT COUNT(*) AS n FROM notification WHERE kind = ? AND ${sameClass} AND substr(dedupe_key, 1, ?) = ? AND created_at >= ?`,
        ).get(HARNESS_PROBLEM_KIND, scopeHead.length, scopeHead, windowStart) as { n: number } | undefined)?.n ?? 0,
      );
      const scopeWindowCapped = windowScopeCount >= HARNESS_PROBLEMS_MAX_PER_SCOPE_WINDOW;

      const kindHead = `${scopeHead}${problem.kind}:`;
      if (runCapped || scopeOpenCapped || scopeWindowCapped) {
        const foldTarget = store.handle.prepare(
          `SELECT id, dedupe_key, body FROM notification
           WHERE kind = ? AND ${sameClass} AND resolved_at IS NULL AND substr(dedupe_key, 1, ?) = ?
           ORDER BY CASE WHEN substr(dedupe_key, 1, ?) = ? THEN 0 ELSE 1 END, created_at DESC, id DESC
           LIMIT 1`,
        ).get(HARNESS_PROBLEM_KIND, scopeHead.length, scopeHead, kindHead.length, kindHead) as { id: number; dedupe_key: string; body: string } | undefined;
        if (foldTarget !== undefined) {
          const targetKey = String(foldTarget.dedupe_key);
          foldIntoOpenNotification(store, {
            id: Number(foldTarget.id),
            dedupeKey: targetKey,
            body: String(foldTarget.body),
          }, { stamp, runId });
          folded += 1;
          keys.push(episodePrefixOf(targetKey));
          hints.push(hint);
        } else {
          suppressed += 1;
          hints.push(hint);
        }
        continue;
      }

      // 3. Under all quotas: insert a fresh episode notification.
      const subject = harnessProblemTitle(problem.kind);
      const quoteParts = [
        summary,
        ...(problem.target === undefined ? [] : [`Target: ${problem.target}`]),
        ...(problem.detail === undefined ? [] : [`Detail: ${problem.detail}`]),
      ];
      const quotedText = quoteParts.join(" · ");
      const body = formatNotificationBody({
        attribution,
        quotedText,
        recoveryHint: hint,
        reportCount: 1,
      });
      const suffix = nextEpisodeSuffix(store, prefix, stamp);
      const inserted = store.enqueueEpisode(
        prefix,
        {
          source: input.source,
          kind: HARNESS_PROBLEM_KIND,
          ...(owner ? { recipient: owner } : {}),
          ...(forOwner ? { pushClass: "attention" as const } : {}),
          link,
          subject,
          body,
        },
        suffix,
        input.now,
      );
      if (inserted) recorded += 1;
      else deduplicated += 1;
      keys.push(prefix);
      hints.push(hint);
    }

    if (recorded > 0 || folded > 0) store.bumpWake();
    return { recorded, deduplicated, folded, suppressed, keys, hints };
  });
}

/** Whether a notification row has passed its post-run (or post-creation) retention window. */
function isExpiredRow(
  row: { createdAt: string; sourceRun: number | null; runExists: boolean; runFinishedAt: string | null },
  now: Date,
  retentionMs: number,
): boolean {
  let refIso: string | null = null;
  if (row.sourceRun !== null) {
    if (row.runExists && row.runFinishedAt === null) return false; // Run is still active.
    refIso = row.runFinishedAt ?? row.createdAt;
  } else {
    refIso = row.createdAt;
  }
  const refMs = Date.parse(refIso);
  return Number.isFinite(refMs) && refMs + retentionMs <= now.getTime();
}

/** Open (unresolved) harness-problem Needs-you notifications, newest first. When `now` is given, hides expired rows without writing. */
export function openHarnessProblems(
  store: Store,
  options: { project?: string | null; taskRef?: number; limit?: number; now?: Date; retentionMs?: number; needsOwner?: boolean; account?: string; diagnostics?: boolean; visible?: (project: string | null) => boolean } = {},
): OpenHarnessProblem[] {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const retentionMs = options.retentionMs ?? HARNESS_PROBLEM_RETENTION_MS;
  const clauses = ["n.kind = ?", "n.resolved_at IS NULL", "n.id < ?"];
  if (options.diagnostics) clauses.push("n.dedupe_key GLOB 'harness-problem:*:tool-failure:*'");
  if (options.needsOwner) clauses.push("n.push_class IS NOT NULL");
  const params: (string | number)[] = [];
  if (options.account) {
    clauses.push("(n.recipient IS NULL OR n.recipient = ?)");
    params.push(options.account);
  }
  if (options.taskRef !== undefined) {
    clauses.push("n.task_ref = ?");
    params.push(options.taskRef);
  } else if (options.project !== undefined && options.project !== null) {
    clauses.push("n.project = ?");
    params.push(options.project);
  }
  const page = store.handle.prepare(
    `SELECT n.id, n.dedupe_key, n.subject, n.body, n.link, n.project, n.task_ref, n.task_id, n.source_run, n.created_at,
            r.id AS run_exists, r.finished_at AS run_finished_at
     FROM notification n
     LEFT JOIN run r ON r.id = n.source_run
     WHERE ${clauses.join(" AND ")}
     ORDER BY n.id DESC LIMIT 50`,
  );
  function* rows() {
    let cursor = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const batch = page.all(HARNESS_PROBLEM_KIND, cursor, ...params);
      for (const row of batch) {
        cursor = Number(row["id"]);
        yield row;
      }
      if (batch.length < 50) return;
    }
  }
  const out: OpenHarnessProblem[] = [];
  for (const row of rows()) {
    const project = row["project"] == null ? null : String(row["project"]);
    if (options.visible && !options.visible(project)) continue;
    const createdAt = String(row["created_at"]);
    const sourceRun = row["source_run"] == null ? null : Number(row["source_run"]);
    if (options.now !== undefined && isExpiredRow({
      createdAt,
      sourceRun,
      runExists: row["run_exists"] != null,
      runFinishedAt: row["run_finished_at"] == null ? null : String(row["run_finished_at"]),
    }, options.now, retentionMs)) {
      continue;
    }
    const dedupeKey = String(row["dedupe_key"]);
    const rawBody = String(row["body"]);
    const parsed = parseNotificationBody(rawBody, dedupeKey);
    const tool = reportedTool(dedupeKey, parsed.quotedText, parsed.agentRole);
    if ((options.needsOwner && tool) || (options.diagnostics && !tool)) continue;
    if (options.account) {
      const owner = turnOwner(store, parsed.attribution) ?? store.notificationActor(Number(row["id"]))?.account;
      if (owner && owner !== options.account) continue;
    }
    out.push({
      tool,
      id: Number(row["id"]),
      dedupeKey,
      kind: parsed.kind,
      agentRole: parsed.agentRole,
      subject: harnessProblemTitle(parsed.kind),
      body: rawBody,
      attribution: parsed.attribution,
      quotedText: parsed.quotedText,
      recoveryHint: parsed.recoveryHint,
      reportCount: parsed.reportCount,
      link: row["link"] == null ? null : String(row["link"]),
      project,
      taskRef: row["task_ref"] == null ? null : Number(row["task_ref"]),
      taskId: row["task_id"] == null ? null : String(row["task_id"]),
      sourceRun,
      createdAt,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function toolDiagnostics(store: Store, account: string, visible: (project: string | null) => boolean, repo: string | null, now: Date) {
  if (store.accountOf(account)?.role !== "approver" || (repo !== null && (!visible(repo) || !store.accountCanAccess(account, repo)))) return [];
  return openHarnessProblems(store, { project: repo, account, now, diagnostics: true, limit: 10,
    visible: path => visible(path) && store.accountCanAccess(account, path) }).map(row => ({ id: row.id, tool: row.tool!, error: row.quotedText, source: row.attribution, count: row.reportCount }));
}

// Old reports only retained the fingerprint and the attributed quote. Keep both and their count.
export function quietOwnToolAlerts(store: Store): void {
  let after = "harness-problem:";
  const page = store.handle.prepare(`SELECT id, dedupe_key, body FROM notification
    WHERE dedupe_key > ? AND dedupe_key < 'harness-problem;' AND kind = 'harness-problem'
      AND push_class IS NOT NULL AND resolved_at IS NULL ORDER BY dedupe_key LIMIT 100`);
  for (;;) {
    const rows = page.all(after);
    for (const row of rows) {
      after = String(row["dedupe_key"]);
      const parsed = parseNotificationBody(String(row["body"]), after);
      if (reportedTool(after, parsed.quotedText, parsed.agentRole)) {
        store.handle.prepare("UPDATE notification SET push_class = NULL WHERE id = ? AND dedupe_key = ? AND resolved_at IS NULL").run(Number(row["id"]), after);
      }
    }
    if (rows.length < 100) break;
  }
}

/** Resolve open harness-problem notifications by exact dedupeKey or episode prefix. */
export function resolveHarnessProblem(store: Store, dedupeKeyOrPrefix: string, now: Date): number {
  return store.transact(() => {
    const exact = Number(
      store.handle.prepare(
        "UPDATE notification SET resolved_at = ? WHERE kind = ? AND dedupe_key = ? AND resolved_at IS NULL",
      ).run(now.toISOString(), HARNESS_PROBLEM_KIND, dedupeKeyOrPrefix).changes,
    );
    const byPrefix = exact > 0 ? 0 : store.resolveEpisodes(dedupeKeyOrPrefix, now);
    const total = exact + byPrefix;
    if (total > 0) store.bumpWake();
    return total;
  });
}

/**
 * Dismiss/resolve one harness-problem notification by id in a single transaction:
 * re-reads the stored notification row, verifies approver standing and project/unscoped admission
 * from Toolroll's own records, and resolves through `resolveHarnessProblem`.
 */
export function dismissHarnessProblem(
  store: Store,
  input: {
    id: number;
    actor: string;
    approver: boolean;
    canAccessProject: (repo: string) => boolean;
    allowUnscoped: boolean;
    now: Date;
  },
): DismissHarnessProblemResult {
  if (!input.approver) {
    return { ok: false, status: 403, message: "Only an approver can dismiss a harness problem." };
  }
  if (!Number.isSafeInteger(input.id) || input.id <= 0) {
    return { ok: false, status: 400, message: "Invalid harness problem id." };
  }
  return store.transact(() => {
    const row = store.handle.prepare(
      "SELECT id, dedupe_key, project, resolved_at FROM notification WHERE id = ? AND kind = ?",
    ).get(input.id, HARNESS_PROBLEM_KIND) as { id: number; dedupe_key: string; project: string | null; resolved_at: string | null } | undefined;
    if (row === undefined) {
      return { ok: false, status: 404, message: "That harness problem was not found." };
    }
    const notice = store.notificationById(input.id);
    if (!notice || (notice.recipient && notice.recipient !== input.actor)) return { ok: false, status: 404, message: "That harness problem was not found." };
    const report = parseNotificationBody(notice.body, notice.dedupeKey);
    const owner = turnOwner(store, report.attribution) ?? store.notificationActor(input.id)?.account;
    if ((owner && owner !== input.actor) || reportedTool(notice.dedupeKey, report.quotedText, report.agentRole)) return { ok: false, status: 404, message: "That harness problem was not found." };
    const project = row.project == null ? null : String(row.project);
    const allowed = project === null ? input.allowUnscoped : input.canAccessProject(project);
    if (!allowed) {
      return { ok: false, status: 404, message: "That harness problem was not found." };
    }
    const dedupeKey = String(row.dedupe_key);
    if (row.resolved_at != null) {
      return { ok: true, resolved: 0, id: input.id, dedupeKey };
    }
    const resolved = resolveHarnessProblem(store, dedupeKey, input.now);
    return { ok: true, resolved, id: input.id, dedupeKey };
  });
}

/**
 * Auto-resolve open harness problems reported by the SAME `agentRole` on the same project/scope when a later
 * operation by that role completes cleanly. Never resolves reports emitted by `currentRunId`, reports created
 * at/after `currentStartedAt`, or kinds listed in `excludeKinds`.
 */
export function autoResolveHarnessProblemsOnSuccess(
  store: Store,
  input: {
    project: string | null;
    agentRole: HarnessProblemAgentRole;
    actor?: string;
    currentRunId?: number | null;
    currentStartedAt?: Date | null;
    excludeKinds?: ReadonlySet<HarnessProblemKind>;
    now: Date;
  },
): number {
  return store.transact(() => {
    const actor = input.actor ?? currentActor()?.account ?? null;
    const page = store.handle.prepare(`SELECT id, dedupe_key, body, source_run, created_at, recipient FROM notification
      WHERE dedupe_key > ? AND dedupe_key < 'harness-problem;' AND kind = ? AND resolved_at IS NULL
        AND project IS ? AND (recipient IS NULL OR recipient = ?) ORDER BY dedupe_key LIMIT 50`);
    function* openRows() {
      let cursor = "harness-problem:";
      for (;;) {
        const batch = page.all(cursor, HARNESS_PROBLEM_KIND, input.project, actor);
        for (const row of batch) {
          cursor = String(row["dedupe_key"]);
          yield row as { id: number; dedupe_key: string; body: string; source_run: number | null; created_at: string; recipient: string | null };
        }
        if (batch.length < 50) return;
      }
    }
    const startedMs = input.currentStartedAt?.getTime() ?? null;
    let total = 0;
    for (const row of openRows()) {
      const sourceRun = row.source_run == null ? null : Number(row.source_run);
      if (input.currentRunId != null && sourceRun === input.currentRunId) continue;
      if (startedMs !== null) {
        const createdMs = Date.parse(String(row.created_at));
        if (Number.isFinite(createdMs) && createdMs >= startedMs) continue;
      }
      const dedupeKey = String(row.dedupe_key);
      const parsed = parseNotificationBody(String(row.body), dedupeKey);
      if (parsed.agentRole !== input.agentRole) continue;
      const owner = row.recipient ?? turnOwner(store, parsed.attribution) ?? store.notificationActor(Number(row.id))?.account;
      if (owner && owner !== actor) continue;
      if (input.excludeKinds?.has(parsed.kind)) continue;
      total += resolveHarnessProblem(store, dedupeKey, input.now);
    }
    return total;
  });
}

/**
 * Auto-resolve open harness problems whose run ended more than `retentionMs` ago (or whose creation time
 * is older than `retentionMs` when not tied to a run) so reports can never stay permanently stuck.
 */
export function expireStaleHarnessProblems(
  store: Store,
  now: Date,
  retentionMs: number = HARNESS_PROBLEM_RETENTION_MS,
): number {
  return store.transact(() => {
    const rows = store.handle.prepare(
      `SELECT n.dedupe_key, n.created_at, n.source_run, r.id AS run_exists, r.finished_at AS run_finished_at
       FROM notification n
       LEFT JOIN run r ON r.id = n.source_run
       WHERE n.kind = ? AND n.resolved_at IS NULL`,
    ).all(HARNESS_PROBLEM_KIND) as { dedupe_key: string; created_at: string; source_run: number | null; run_exists: number | null; run_finished_at: string | null }[];

    let total = 0;
    for (const row of rows) {
      if (!isExpiredRow({
        createdAt: String(row.created_at),
        sourceRun: row.source_run == null ? null : Number(row.source_run),
        runExists: row.run_exists != null,
        runFinishedAt: row.run_finished_at == null ? null : String(row.run_finished_at),
      }, now, retentionMs)) {
        continue;
      }
      total += resolveHarnessProblem(store, String(row.dedupe_key), now);
    }
    return total;
  });
}
