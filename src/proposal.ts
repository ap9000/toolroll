import { validateTaskText } from "./task-text.js";
import type { Filer } from "./approval-policy.js";
import { remoteWords } from "./remote-run.js";
import { keepAgentWords } from "./task-source.js";
export { validateTaskText } from "./task-text.js";
/**
 * The one door work enters through (Codex adoption review, finding 7).
 *
 * Before this module, each filing surface — CLI, console, intake — validated
 * what it happened to think of: createConsoleTask checked title and goal but
 * not disguised text, nothing checked a repo against the caller's ceiling,
 * and nothing stamped who filed what. The
 * review's ruling: one canonical service that every filer calls, with an
 * exact field allowlist, so a careless caller CANNOT spread a template or
 * model object into scope rows and smuggle approval metadata.
 *
 * The contract, in order:
 *   - every text field is validated here, identically for every caller:
 *     length bounds, control characters, and DISGUISED text (invisibles,
 *     bidi overrides) on the fields an approver reads;
 *   - the repo is canonicalized, and when the caller has a ceiling the
 *     canonical repo must be inside it — an absent ceiling is the CLI's
 *     honest "no ceiling", never a wildcard for surfaces that have one;
 *   - approval fields are hardcoded null by the store methods this calls;
 *     nothing a caller passes can reach them (exact allowlist, no spread);
 *   - the digest is computed HERE, never accepted from the caller;
 *   - provenance (filedVia) is stamped in the same transaction and is
 *     immutable — there is no API to change it, anywhere.
 *
 * Filing carries NO authority. Everything this module creates is unapproved
 * and stays inert until the operator's own ceremony says otherwise.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { canonicalProject } from "./project.js";
import type { Store } from "./store.js";
import type { UnattendedPermissionMode } from "./scope.js";
import type { QualityMode } from "./quality.js";
import type { TaskSizing } from "./phase-routing.js";
import { filingSizing, planningSignals, refineFiledSizing } from "./task-sizing.js";
import { hasExplicitPlanner, ownerMode } from "./owner-mode.js";
import { FolderUnavailable } from "./folder-gate.js";

/** Provenance tokens are part of the audit surface: lowercase, bounded,
 * nothing that could render as anything but itself. */
const FILED_VIA = /^[a-z][a-z0-9:-]{0,63}$/;

export type ProposalRefusal = {
  ok: false;
  /** Stable, machine-readable — joins the envelope like every reason. */
  reason:
    | "bad-title"
    | "bad-goal"
    | "bad-id"
    | "bad-name"
    | "bad-terms"
    | "bad-repo"
    | "outside-ceiling"
    | "bad-provenance"
    | "bad-acceptance"
    | "bad-plan-mode"
    | "acceptance-required"
    | "backlog-full"
    | "duplicate";
  message: string;
};

export type TaskProposalInput = {
  id?: string;
  title: string;
  repo?: string;
  goal?: string;
  outOfScope?: string | null;
  touches?: string[];
  /** v39: the signed acceptance rubric — unparsed, checked by
   * `store.createConsoleTask` the same way every other filing text is
   * checked here: identically for every caller of this one door. */
  acceptance?: unknown;
  /** Which door filed this: 'cli', 'console', 'intake', 'template:<name>'. */
  filedVia: string;
  /** v102: who filed it — the person, or the person a coordinator acts for (separation of duties reads it). */
  filedBy?: Filer;
  /** The scope text's author when it is an LLM's (ruling 2; §10 for a
   * scout's follow-up): mode coverage never seals it. */
  proposedVia?: "mate" | "coordinator" | "scout";
  /** What comes back (v34): 'report' files a scout task. Set once, at filing. */
  deliverable?: "branch" | "report";
  /** Planning policy at the filing door. `required` is an explicit
   * operator choice, `skip` is an explicit direct-to-scope choice, and
   * `auto` (the default) plans implementation work whose breadth suggests
   * repository discovery will materially improve the approved scope. */
  planning?: "auto" | "required" | "skip";
  /** Concrete per-task unattended permission choice. When absent, the
   * installation default is resolved as the scope is filed. */
  permissionMode?: UnattendedPermissionMode;
  /** Concrete per-task evidence depth. Absent inherits the installation
   * default when the scope is filed. */
  qualityMode?: QualityMode;
  /**
   * The caller's ceiling as canonical repo paths. undefined = the caller
   * genuinely has none (the CLI on the operator's own machine). A surface
   * that HAS a ceiling must pass it — an empty list refuses every repo,
   * which is the fail-closed reading of an empty ceiling (finding 4).
   */
  admittedRepos?: readonly string[];
  /** A per-task dollar cap in micro-USD, bound into the scope's digest (a
   * scheduled flow's standing order carries one, v115). */
  budgetMicrousd?: number | null;
  /** v2 routing: the task's size when the caller already knows it (a
   * person's choice). Absent, filing sizes it from the description at
   * once and the process's classifier refines it within five seconds. */
  sizing?: TaskSizing;
  /** Per-task CLI agent choices (`--builder` / `--reviewer`), validated before filing. */
  builderAgent?: { provider: string; model: string } | null;
  reviewerAgent?: { provider: string; model: string } | null;
  /** Opt-in planning mode (`single` default, or `committee` for hard plans: 2 independent drafters + 3rd synthesizer). */
  planMode?: "single" | "committee";
  /** Explicit person approval to allow paid API models during committee planning. */
  paidCommitteeApprovedBy?: string | null;
};

/** A bug fix: a repair word (fix, bug, regression, crash, broken) in the title or the goal, or a symptom in the title
 * (an error, a failure, an exception, an HTTP 5xx, something that doesn't or no longer works, a wrong or incorrect result).
 * Symptoms are read from the title only, so a feature goal that mentions an error state isn't taken for a repair. */
export function isBugFixFiling(title: string, goal?: string): boolean {
  const repair = /\b(?:fix(?:es|ed|ing)?|bug(?:s|fix|fixes)?|regressions?|crash(?:es|ed|ing)?|broken)\b/i;
  const symptom = /\b(?:errors?|fail(?:s|ed|ing|ures?)?|exceptions?|5(?:00|02|03|04)|5xx|wrong|incorrect(?:ly)?|no longer|does not|doesn['’]t)\b/iu;
  return repair.test(title) || symptom.test(title) || (goal !== undefined && repair.test(goal));
}

/** One deterministic planning policy for console, chat, MCP, and sync
 * filings. A planner needs a repository to inspect; report/scout work is
 * already the discovery phase and never recursively plans itself. With a
 * size (v2 routing), a small change is not planned and a large or risky
 * one is; a medium one keeps the description's signals. */
export function shouldPlanTask(
  input: TaskProposalInput,
  sizing?: TaskSizing,
  options?: { fastPlanDefault?: boolean },
): boolean {
  if (input.deliverable === "report" || input.planning === "skip") return false;
  // Remote coordinators only propose work. Keep their submissions quarantined
  // until an operator has restated the scope; automatic planning must not turn
  // an untrusted MCP filing into executable workflow state.
  if (input.proposedVia === "coordinator" || input.filedVia?.startsWith("mcp:") || input.filedVia === "grok") return false;
  if (input.repo === undefined || input.repo.trim() === "") return false;
  if (input.planning === "required") return true;
  if (options?.fastPlanDefault === true) return true;
  if (sizing !== undefined) {
    if (sizing.size === "small" && !sizing.risky) return false;
    if (sizing.size === "large" || sizing.risky) return true;
  }
  return planningSignals(input);
}

function refuse(reason: ProposalRefusal["reason"], message: string): ProposalRefusal {
  return { ok: false, reason, message };
}

function checkRepo(
  given: string | undefined,
  admitted: readonly string[] | undefined,
): { ok: true; repo: string | undefined } | ProposalRefusal {
  if (given === undefined || given === "") {
    // A ceiling names the ONLY repos this surface may file into. Filing
    // repo-less under a ceiling would bypass it wholesale (MCP spec v2,
    // Codex round 2 finding 2) — a bounded surface must say where.
    if (admitted !== undefined) {
      return refuse("outside-ceiling", "this surface must name a repository — it is limited to specific ones");
    }
    return { ok: true, repo: undefined };
  }
  // Best-effort canonicalization, the codebase's one convention: a real
  // directory resolves through symlinks; a path that does not exist yet
  // still normalizes, because filing must not depend on this machine
  // seeing every repo the plane knows about.
  let canonical: string;
  // A folder the console's gate holds back (folder-gate.ts) is unavailable: refused, never filed by its spelling.
  try { canonical = canonicalProject(given) ?? resolve(given); }
  catch (error) { if (error instanceof FolderUnavailable) return refuse("bad-repo", "that repository's folder didn't answer — it may be on a drive that's disconnected; try again in a moment"); throw error; }
  if (admitted !== undefined && !admitted.includes(canonical)) {
    return refuse("outside-ceiling", "that repository is outside what this surface was configured to show");
  }
  return { ok: true, repo: canonical };
}

export function fileTaskProposal(
  store: Store,
  input: TaskProposalInput,
  now: Date,
): { ok: true; id: string; planning: boolean; sizing: TaskSizing; replayed?: true } | ProposalRefusal {
  if (!FILED_VIA.test(input.filedVia)) {
    return refuse("bad-provenance", "filedVia is an audit token: lowercase letters, digits, dashes, colons");
  }
  const badText = validateTaskText(input);
  if (badText !== null) return badText;
  const committee = input.planMode === "committee";
  if (committee && input.planning === "skip") {
    return refuse("bad-plan-mode", "committee planning requires planning first — remove --just-code / planning: skip");
  }
  if (committee && input.deliverable === "report") {
    return refuse("bad-plan-mode", "committee planning applies to code builds, not research reports");
  }
  const repo = checkRepo(input.repo, input.admittedRepos);
  if (!repo.ok) return repo;
  const insert = () => store.transact(() => {
    const made = insertProposal(store, input, repo.repo, now);
    if (made.ok && remoteWords()) keepAgentWords(store, made.id, now);
    return made;
  });
  // Mac uses a stable task ID for a Canvas batch. Recheck admission on every attempt.
  // A duplicate ID without a receipt for this exact filing is still a conflict.
  if (input.filedVia !== "console" || input.filedBy?.kind !== "person" || input.filedBy.name === null || repo.repo === undefined
    || !/^canvas-[0-9a-f]{32}$/.test(input.id ?? "")) return insert();
  const { admittedRepos: _ceiling, ...terms } = input;
  const digest = createHash("sha256").update(JSON.stringify({ ...terms, repo: repo.repo })).digest("hex");
  const actor = input.filedBy.name;
  return store.transact(() => {
    let replayed = true;
    const result = store.replay({ idempotencyKey: `canvas-filing:${digest}`, actor, at: now }, "canvas-filing", () => {
      replayed = false;
      return insert();
    }, made => made.ok);
    if (!result.ok || !replayed) return result;
    if (result.id !== input.id || store.lookupRef(result.id)?.repo !== repo.repo) {
      return refuse("duplicate", "That filing no longer belongs to this project.");
    }
    return { ...result, replayed: true as const };
  });
}

function insertProposal(store: Store, input: TaskProposalInput, repo: string | undefined, now: Date): ReturnType<typeof fileTaskProposal> {
  const committee = input.planMode === "committee";
  // Sized at once from the description; filing never waits for a model.
  const sizing = input.sizing ?? filingSizing(store, input);
  const outOfScope = input.outOfScope ?? null;
  const touches = input.touches ?? [];

  // Exact allowlist — built field by field, never spread from the input.
  const made = store.createConsoleTask(
    {
      ...(input.id === undefined ? {} : { id: input.id }),
      title: input.title,
      ...(repo === undefined ? {} : { repo }),
      ...(input.goal === undefined ? {} : { goal: input.goal }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(input.qualityMode === undefined ? {} : { qualityMode: input.qualityMode }),
      ...(input.budgetMicrousd == null ? {} : { budgetMicrousd: input.budgetMicrousd }),
      outOfScope,
      touches,
      acceptance: input.acceptance,
      filedVia: input.filedVia,
      ...(input.filedBy === undefined ? {} : { filedBy: input.filedBy }),
      proposedVia: input.proposedVia ?? null,
      ...(input.deliverable === undefined ? {} : { deliverable: input.deliverable }),
      ...(input.builderAgent === undefined ? {} : { builderAgent: input.builderAgent }),
      ...(input.reviewerAgent === undefined ? {} : { reviewerAgent: input.reviewerAgent }),
      sizing,
    },
    now,
  );
  if (!made.ok) {
    return refuse(
      made.reason,
      made.reason === "backlog-full"
        ? "the backlog is full — finish or cancel something first"
        : made.reason === "duplicate"
          ? "a task with that id already exists"
          : made.reason === "acceptance-required"
            ? "a goal needs at least one signed acceptance criterion before it can be filed"
            : `the store refused the filing: ${made.reason}`,
    );
  }
  let planning = false;
  const placed = {
    ...input,
    ...(repo === undefined ? {} : { repo }),
    ...(committee ? { planning: "required" as const } : {}),
  };
  const fastPlanDefault = repo !== undefined && ownerMode(store, now) === "fast" && hasExplicitPlanner(store, repo);
  if (committee || shouldPlanTask(placed, sizing, { fastPlanDefault })) {
    const ref = store.lookupRef(made.id);
    if (ref !== null) {
      if (committee) {
        store.setTaskPlanMode(ref.id, "committee", now, {
          paidApproved: Boolean(input.paidCommitteeApprovedBy),
          approvedBy: input.paidCommitteeApprovedBy ?? null,
        });
      }
      planning = store.requestPlan(ref.id, now).ok;
    }
  }
  // The classifier (when this process has one) answers within five seconds
  // and re-files the still-unapproved scope with its size. Never for work
  // that builds nothing, or for an untrusted remote proposal.
  if (input.sizing === undefined && repo !== undefined && input.goal !== undefined && input.deliverable !== "report" &&
      input.proposedVia !== "coordinator" && !input.filedVia.startsWith("mcp:") && input.filedVia !== "grok") {
    void refineFiledSizing(store, made.id, placed, !fastPlanDefault && (input.planning === undefined || input.planning === "auto"));
  }
  return { ok: true, id: made.id, planning, sizing };
}
