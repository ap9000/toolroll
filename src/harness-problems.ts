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

import { createHash } from "node:crypto";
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

export type HarnessProblemAgentRole = "builder" | "reviewer" | "planner" | "repair" | "lead";

export type RecordHarnessProblemsInput = {
  problems: readonly HarnessProblem[];
  source: NotificationSource;
  agentRole: HarnessProblemAgentRole;
  taskId?: string | null;
  runId?: number | null;
  turnId?: number | null;
  now: Date;
};

export type RecordHarnessProblemsResult = {
  recorded: number;
  deduplicated: number;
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
  credential: "Check the credential or sign-in in Settings -> Integrations or Tools, refresh it if expired, then retry.",
  "missing-file": "Confirm the expected file exists in the repository or project setup, then retry.",
  "tool-failure": "Check the tool configuration and logs under Tools or Settings, verify it starts cleanly, then retry.",
  "sandbox-refusal": "Review the project's fence or grant settings if this access is intended, or adjust the task to stay inside the workspace.",
  other: "Inspect the run log and environment setup, fix the underlying harness issue, then retry if needed.",
};

/** Plain-English recovery hint for a harness problem kind. */
export function harnessProblemRecoveryHint(kind: HarnessProblemKind): string {
  return RECOVERY_HINTS[kind];
}

function scrubSecrets(text: string): string {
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
  const recoveryHint = harnessProblemRecoveryHint(kind);
  const lines = body.split("\n");
  const first = lines[0]?.trim() ?? "";
  const second = lines[1] ?? "";
  if (first.startsWith("Reported by ") && first.endsWith(":") && second.startsWith("> ")) {
    const attribution = first;
    const quotedText = stripUntrustedHarnessMarkup(second.slice(2));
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
  const identity = harnessProblemIdentityText(problem);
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
  return `${base}-${hashHex(`${prefix}:${base}:${Date.now()}`, 8)}`;
}

/**
 * Record agent-reported harness problems as idempotent Needs-you attention items (one open item
 * per distinct `(scope, kind, target|summary)`). Secrets in agent text are redacted before storage.
 * Bumps wake once if any new item was inserted.
 */
export function recordHarnessProblems(store: Store, input: RecordHarnessProblemsInput): RecordHarnessProblemsResult {
  const cleaned = sanitizeHarnessProblems(input.problems);
  if (cleaned.length === 0) return { recorded: 0, deduplicated: 0, keys: [], hints: [] };

  const scope = scopeKeyFor(store, input.source);
  const taskId = input.taskId !== undefined && input.taskId !== null && input.taskId !== "" ? input.taskId : scope.taskId;
  const runId = input.runId ?? ("run" in input.source ? input.source.run : null);
  const turnId = input.turnId ?? null;
  const link = taskId !== null ? `/t/${encodeURIComponent(taskId)}` : "/system";
  const stamp = input.now.toISOString();

  return store.transact(() => {
    let recorded = 0;
    let deduplicated = 0;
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
      const prefix = harnessProblemPrefix(scope.scopeKey, problem);
      const hint = harnessProblemRecoveryHint(problem.kind);
      const subject = harnessProblemTitle(problem.kind);
      const attribution = formatAgentQuoteAttribution(input.agentRole, runId, turnId, taskId);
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
          pushClass: "attention",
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

    if (recorded > 0) store.bumpWake();
    return { recorded, deduplicated, keys, hints };
  });
}

/** Open (unresolved) harness-problem Needs-you notifications, newest first. */
export function openHarnessProblems(
  store: Store,
  options: { project?: string | null; taskRef?: number; limit?: number } = {},
): OpenHarnessProblem[] {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const clauses = ["kind = ?", "resolved_at IS NULL"];
  const params: (string | number)[] = [HARNESS_PROBLEM_KIND];
  if (options.taskRef !== undefined) {
    clauses.push("task_ref = ?");
    params.push(options.taskRef);
  } else if (options.project !== undefined && options.project !== null) {
    clauses.push("project = ?");
    params.push(options.project);
  }
  params.push(limit);
  const rows = store.handle.prepare(
    `SELECT id, dedupe_key, subject, body, link, project, task_ref, task_id, source_run, created_at
     FROM notification
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  ).all(...params);
  return rows.map(row => {
    const dedupeKey = String(row["dedupe_key"]);
    const rawBody = String(row["body"]);
    const parsed = parseNotificationBody(rawBody, dedupeKey);
    return {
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
      project: row["project"] == null ? null : String(row["project"]),
      taskRef: row["task_ref"] == null ? null : Number(row["task_ref"]),
      taskId: row["task_id"] == null ? null : String(row["task_id"]),
      sourceRun: row["source_run"] == null ? null : Number(row["source_run"]),
      createdAt: String(row["created_at"]),
    };
  });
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
