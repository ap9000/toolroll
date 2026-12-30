/** Shared verified readers for result screens and the compact CLI review. */
import { HARNESS_PROBLEMS_MAX } from "./contracts/harness-problem.js";
import type { Artifact } from "./store.js";
import { readDisplayArtifact, readVerifiedArtifact } from "./evidence.js";
import { estimateHandoffTokens, HANDOFF_CONCLUSION_MAX_TOKENS, HANDOFF_LIST_CAP, HANDOFF_REPORT_CAP, SELF_CHECK_TEST_CAP, hasDisguisedText, hasForbiddenControls, isSafeHandoffPath } from "./decision.js";
import { parseHandoffArtifact, readHandoffResult, type HandoffResult } from "./contracts/handoff.js";
import { selfCheckLine } from "./self-check-words.js";

const CAPTURE_EXIT = /\(exit ([0-9]{1,4})\)\s*$/;
export const SCREENSHOT_CAPTURE = /^agent-claimed screenshot at (.+) \(validated (?:png|jpeg)\)/;
const oneLineOf = (text: string, cap: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= cap ? flat : `${flat.slice(0, cap - 1)}…`;
};

/** What the run page shows of the terminal diff — verified bytes or a named problem, never silence. */
export type TerminalDiffView = {
  patch: { text: string; truncated: boolean; artifactId: number } | { problem: string } | null;
  stat:
    | {
        base: string;
        head: string;
        fileCount: number;
        additions: number;
        deletions: number;
        binaryCount: number;
        filesTruncated: boolean;
        files: { path: string; additions: number | null; deletions: number | null; renamedFrom?: string }[];
      }
    | { problem: string }
    | null;
};

/** A compact, typed view of the agent-authored handoff. Older v1
 * artifacts simply have no lists, while v2 can present the useful answer
 * before the raw diff and evidence below it. */
export type StructuredHandoffView = {
  conclusion: string;
  changes: string[];
  verification: string[];
  followUps: string[];
  /** The agent's report (one-workspace S5), read again by the same rule the parser keeps: one line each, nothing
   * disguised, at most five. An empty list is "not reported", never "none". */
  report: AgentReport;
  /** The builder's self-check on current main; null on handoffs written before it existed. */
  selfCheck: SelfCheckView | null;
};

/** What the agent says about its own work: agent-written display text, never a check, never a link. */
export type AgentReport = { decisions: string[]; assumptions: string[]; notDone: string[]; risks: string[] };

/** The builder's self-check (builder-self-check.ts): one machine-made line, quick-check status, and any agent notes. */
export type SelfCheckView = {
  line: string;
  failed: boolean;
  ran: boolean;
  tests: { command: string; result: "passed" | "failed" | "not-run" }[];
  notes: string[];
};

/**
 * Verified reader for a run's typed `HandoffResult` (Wave 2).
 * A missing, unverifiable, legacy-untyped, or invalid result is reported plainly — never guessed or fabricated.
 */
export type HandoffResultRead =
  | { ok: true; result: HandoffResult }
  | { ok: false; reason: "missing" | "unreadable" | "invalid"; problem: string };

export function parseHandoffResult(
  artifacts: Artifact[],
  root: string,
  displayText: (text: string) => string = text => text,
): HandoffResultRead {
  const artifact = [...artifacts].reverse().find(one => one.kind === "handoff");
  if (artifact === undefined) {
    return { ok: false, reason: "missing", problem: "No handoff result was saved for this run." };
  }
  const read = readVerifiedArtifact(root, artifact);
  if (!read.ok) {
    return { ok: false, reason: "unreadable", problem: `Saved handoff result could not be verified: ${read.problem}` };
  }
  const parsed = parseHandoffArtifact(read.content.toString("utf8"));
  if (!parsed.ok) {
    return {
      ok: false,
      reason: "invalid",
      problem: `Saved handoff artifact is invalid: ${parsed.issues.map(i => i.line).join("; ")}`,
    };
  }
  const rawResult = parsed.value.result;
  if (rawResult === undefined) {
    return { ok: false, reason: "missing", problem: "This run saved a legacy handoff without a typed HandoffResult." };
  }
  const checked = readHandoffResult(rawResult);
  if (!checked.ok) {
    return {
      ok: false,
      reason: "invalid",
      problem: `Saved HandoffResult is invalid: ${checked.issues.map(i => i.line).join("; ")}`,
    };
  }
  const r = checked.value;
  if (r.conclusion.trim() === "" || hasForbiddenControls(r.conclusion)) {
    return { ok: false, reason: "invalid", problem: "HandoffResult conclusion is empty or contains forbidden control characters." };
  }
  if (estimateHandoffTokens(r.conclusion) > HANDOFF_CONCLUSION_MAX_TOKENS) {
    return { ok: false, reason: "invalid", problem: `HandoffResult conclusion exceeds ${HANDOFF_CONCLUSION_MAX_TOKENS.toLocaleString("en-US")} tokens.` };
  }
  if (r.changes.some(c => !isSafeHandoffPath(c.path) || c.summary.trim() === "" || hasDisguisedText(c.summary))) {
    return { ok: false, reason: "invalid", problem: "HandoffResult contains an invalid change path or disguised summary text." };
  }
  if (r.verification.some(v => v.command.trim() === "" || hasDisguisedText(v.command) || (v.logRef !== "" && !isSafeHandoffPath(v.logRef)))) {
    return { ok: false, reason: "invalid", problem: "HandoffResult contains an invalid verification command or logRef path." };
  }
  if (r.artifacts.some(a => !isSafeHandoffPath(a))) {
    return { ok: false, reason: "invalid", problem: "HandoffResult artifacts must be relative store paths, never inline contents or traversal paths." };
  }
  for (const field of [r.decisions, r.assumptions, r.notDone, r.risks, r.followUps] as const) {
    if (field.some(item => item.trim() === "" || hasDisguisedText(item))) {
      return { ok: false, reason: "invalid", problem: "HandoffResult contains blank or disguised list entries." };
    }
  }
  if (r.findingReplies !== undefined) {
    for (const rep of r.findingReplies) {
      if ((rep.reason !== undefined && (rep.reason.trim() === "" || hasDisguisedText(rep.reason))) ||
          (rep.file !== undefined && !isSafeHandoffPath(rep.file))) {
        return { ok: false, reason: "invalid", problem: "HandoffResult contains an invalid findingReply entry." };
      }
    }
  }
  if (r.rootCause !== undefined && (r.rootCause.trim() === "" || hasDisguisedText(r.rootCause))) {
    return { ok: false, reason: "invalid", problem: "HandoffResult rootCause must be plain non-empty text." };
  }
  if (r.checkedSurfaces !== undefined && r.checkedSurfaces.some(item => item.trim() === "" || hasDisguisedText(item))) {
    return { ok: false, reason: "invalid", problem: "HandoffResult checkedSurfaces contains blank or disguised entries." };
  }
  if (r.head.branch.trim() === "" || hasDisguisedText(r.head.branch) || !/^[0-9a-f]{7,64}$/i.test(r.head.sha)) {
    return { ok: false, reason: "invalid", problem: "HandoffResult head must name a valid branch and commit SHA." };
  }
  const cleanLine = (text: string) => displayText(text).replace(/\s+/g, " ").trim();
  const result: HandoffResult = {
    outcome: r.outcome,
    conclusion: displayText(r.conclusion).trim(),
    changes: r.changes.map(c => ({ path: c.path, summary: cleanLine(c.summary) })),
    verification: r.verification.map(v => ({ command: cleanLine(v.command), status: v.status, logRef: v.logRef })),
    decisions: r.decisions.map(cleanLine),
    assumptions: r.assumptions.map(cleanLine),
    notDone: r.notDone.map(cleanLine),
    risks: r.risks.map(cleanLine),
    followUps: r.followUps.map(cleanLine),
    artifacts: [...r.artifacts],
    head: { branch: r.head.branch.trim(), sha: r.head.sha.trim() },
    ...(r.findingReplies === undefined ? {} : {
      findingReplies: r.findingReplies.map(rep => ({
        findingId: rep.findingId,
        reply: rep.reply,
        ...(rep.sha === undefined ? {} : { sha: rep.sha }),
        ...(rep.reason === undefined ? {} : { reason: cleanLine(rep.reason) }),
        ...(rep.file === undefined ? {} : { file: rep.file }),
      })),
    }),
    ...(r.rootCause === undefined ? {} : { rootCause: cleanLine(r.rootCause) }),
    ...(r.checkedSurfaces === undefined ? {} : { checkedSurfaces: r.checkedSurfaces.map(cleanLine) }),
    ...(r.selfCheck === undefined ? {} : {
      selfCheck: {
        ...r.selfCheck,
        ...(r.selfCheck.reason === null ? {} : { reason: cleanLine(r.selfCheck.reason) }),
        tests: r.selfCheck.tests.filter(one => !hasDisguisedText(one.command)).slice(0, SELF_CHECK_TEST_CAP).map(one => ({ command: cleanLine(one.command), result: one.result })),
        notes: r.selfCheck.notes.filter(one => one.trim() !== "" && !hasDisguisedText(one)).slice(0, HANDOFF_REPORT_CAP).map(cleanLine),
      },
    }),
    ...(r.harnessProblems === undefined || r.harnessProblems.length === 0 ? {} : {
      harnessProblems: r.harnessProblems.map(one => ({
        kind: one.kind,
        summary: cleanLine(one.summary),
        ...(one.target === undefined ? {} : { target: cleanLine(one.target) }),
        ...(one.detail === undefined ? {} : { detail: cleanLine(one.detail) }),
      })),
    }),
  };
  return { ok: true, result };
}

export function structuredHandoffView(artifacts: Artifact[], root: string, displayText: (text: string) => string = text => text): StructuredHandoffView | null {
  const artifact = [...artifacts].reverse().find(one => one.kind === "handoff");
  if (artifact === undefined) return null;
  const read = readVerifiedArtifact(root, artifact);
  if (!read.ok) return null;
  const parsed = parseHandoffArtifact(read.content.toString("utf8"));
  if (!parsed.ok) return null;
  const handoff = parsed.value;
  const conclusion = oneLineOf(displayText(handoff.conclusion), 600);
  if (conclusion === "" || hasForbiddenControls(conclusion)) return null;
  const list = (items: readonly string[] | undefined): string[] =>
    (items ?? [])
      .filter(one => one.trim() !== "" && !hasForbiddenControls(one))
      .slice(0, 8)
      .map(one => oneLineOf(one, 240));
  const changesRaw = handoff.changes ?? handoff.result?.changes.map(c => `${c.path}: ${c.summary}`);
  const verificationRaw = handoff.verification ?? handoff.result?.verification.map(v => `${v.command}: ${v.status}${v.logRef ? ` (${v.logRef})` : ""}`);
  const followUpsRaw = handoff.followUps ?? handoff.result?.followUps;
  // The saved artifact is the machine's own write, but a page shows these at the moment a person decides: the parser's
  // rule holds again here, whatever the bytes say.
  const reported = (items: readonly string[] | undefined, cap = HANDOFF_REPORT_CAP): string[] =>
    (items ?? [])
      .filter(one => one.trim() !== "" && !hasDisguisedText(one))
      .slice(0, cap)
      .map(one => oneLineOf(displayText(one), 240))
      .filter(one => one !== "" && !hasDisguisedText(one));
  const check = handoff.selfCheck ?? handoff.result?.selfCheck;
  const selfCheck: SelfCheckView | null = check === undefined ? null : {
    line: oneLineOf(displayText(selfCheckLine(check) ?? ""), 400),
    failed: check.checkStatus === "failed" || check.baseState === "conflict" || check.tests.some(one => one.result === "failed"),
    ran: check.ran,
    tests: check.tests.filter(one => !hasDisguisedText(one.command)).slice(0, SELF_CHECK_TEST_CAP).map(one => ({ command: oneLineOf(displayText(one.command), 240), result: one.result })),
    notes: reported(check.notes),
  };
  return {
    conclusion,
    changes: list(changesRaw),
    verification: list(verificationRaw),
    followUps: reported(followUpsRaw, HANDOFF_LIST_CAP),
    report: {
      decisions: reported(handoff.decisions ?? handoff.result?.decisions),
      assumptions: reported(handoff.assumptions ?? handoff.result?.assumptions),
      notDone: reported(handoff.notDone ?? handoff.result?.notDone),
      // What got in the agent's way is listed after its risks (builder.ts risksWithProblems), with room for both.
      risks: reported(handoff.risks ?? handoff.result?.risks, HANDOFF_REPORT_CAP + HARNESS_PROBLEMS_MAX),
    },
    selfCheck,
  };
}

/** A failed capture or unverifiable bytes keep their problem; absence returns null. */
export function terminalDiffView(artifacts: Artifact[], root: string): TerminalDiffView | null {
  const patchArtifact = artifacts.find(one => one.kind === "terminal-diff");
  const statArtifact = artifacts.find(one => one.kind === "diff-stat");
  if (patchArtifact === undefined && statArtifact === undefined) return null;

  const view: TerminalDiffView = { patch: null, stat: null };

  if (patchArtifact !== undefined) {
    const exit = CAPTURE_EXIT.exec(patchArtifact.capture);
    if (exit !== null && exit[1] !== "0") {
      view.patch = { problem: `capture failed — ${patchArtifact.capture}` };
    } else {
      const read = readDisplayArtifact(root, patchArtifact);
      view.patch = read.ok
        ? { text: read.content.toString("utf8"), truncated: patchArtifact.truncated, artifactId: patchArtifact.id }
        : { problem: `stored but unverifiable — ${read.problem}` };
    }
  }

  if (statArtifact !== undefined) {
    const exit = CAPTURE_EXIT.exec(statArtifact.capture);
    if (exit !== null && exit[1] !== "0") {
      view.stat = { problem: `capture failed — ${statArtifact.capture}` };
    } else {
      const read = readVerifiedArtifact(root, statArtifact);
      if (!read.ok) {
        view.stat = { problem: `stored but unverifiable — ${read.problem}` };
      } else {
        try {
          const parsed = JSON.parse(read.content.toString("utf8")) as Record<string, unknown> | null;
          // Every field this page renders is type-proved (arc 6, finding 7):
          // "an object with a base key" was accepting any shape at all.
          const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
          const wellFormed =
            parsed !== null &&
            typeof parsed === "object" &&
            typeof parsed["base"] === "string" &&
            typeof parsed["head"] === "string" &&
            count(parsed["fileCount"]) &&
            count(parsed["additions"]) &&
            count(parsed["deletions"]) &&
            count(parsed["binaryCount"]) &&
            typeof parsed["filesTruncated"] === "boolean" &&
            Array.isArray(parsed["files"]) &&
            (parsed["files"] as unknown[]).every(
              one =>
                one !== null &&
                typeof one === "object" &&
                typeof (one as Record<string, unknown>)["path"] === "string" &&
                (count((one as Record<string, unknown>)["additions"]) || (one as Record<string, unknown>)["additions"] === null) &&
                (count((one as Record<string, unknown>)["deletions"]) || (one as Record<string, unknown>)["deletions"] === null),
            );
          view.stat = wellFormed
            ? (parsed as unknown as TerminalDiffView["stat"])
            : { problem: "stat is not the shape this page knows" };
        } catch {
          view.stat = { problem: "stat did not parse as JSON" };
        }
      }
    }
  }

  return view;
}
