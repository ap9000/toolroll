/**
 * Unified plain-words card projection: separates calm, human-first card face fields
 * from technical metadata folded under `Details`, across Approval, Question,
 * Permission, Ready/Review, and Attention/Error cards.
 *
 * Pure TypeScript with zero Node or schema dependencies so both server projections
 * and browser React views can share one vocabulary and never leak CLI flags, raw
 * worktree paths, hex plan digests, or internal plumbing onto default card faces.
 */
import type { ExecutionProfile } from "./scope.js";

type CardDetailRow = { label: string; value: string };

export type ApprovalCardInput = {
  project: string | null;
  title: string;
  modelLabel: string | null;
  goal: string;
  changes?: readonly string[];
  doneWhen?: readonly { statement: string; how?: string }[];
  profile?: ExecutionProfile | null;
  versionShort?: string | null;
  whyModel?: string | null;
  usualRows?: readonly CardDetailRow[];
  extraNotices?: readonly string[];
  rebuild?: boolean;
};

export type ApprovalCardPresentation = {
  face: {
    stateLabel: "Needs approval";
    project: string | null;
    title: string;
    modelLabel: string | null;
    goal: string;
    changes: string[];
    doneWhen: string[];
    scopeNotice: string | null;
    primaryActionLabel: string;
  };
  details: CardDetailRow[];
};

type QuestionOptionInput = {
  id: string;
  label: string;
  consequence: string;
  reversible: boolean;
  recommended: boolean;
};

export type QuestionCardInput = {
  project: string | null;
  question: string;
  context: string;
  options: readonly QuestionOptionInput[];
  overdue?: boolean;
};

export type QuestionCardPresentation = {
  face: {
    stateLabel: "Question";
    project: string | null;
    question: string;
    context: string;
    overdue: boolean;
    options: {
      id: string;
      label: string;
      consequence: string;
      recommended: boolean;
      irreversibleWarning: string | null;
    }[];
  };
  details: CardDetailRow[];
};

export type PermissionCardInput =
  | {
      kind: "network";
      project: string;
      hosts: readonly string[];
      why: string;
      beforeSummary?: string | null;
      afterSummary?: string | null;
      digestShort?: string | null;
    }
  | {
      kind: "worktree-setup";
      project: string;
      command: string;
      why?: string | null;
      digestShort?: string | null;
    }
  | {
      kind: "live-view";
      project: string;
      why: string;
      digestShort?: string | null;
    };

export type PermissionCardPresentation = {
  face: {
    stateLabel: "Needs approval";
    project: string;
    title: string;
    body: string;
    consequence: string;
    commandPreview: string | null;
    declineLabel: string;
    approveLabel: string;
  };
  details: CardDetailRow[];
};

export type ReadyCardInput = {
  project: string | null;
  title: string;
  modelLabel: string | null;
  summary: string;
  changes?: readonly string[];
  checksPassed: boolean | null;
  checksSummary?: string | null;
  fileCount?: number | null;
  additions?: number | null;
  deletions?: number | null;
  prNumber?: number | null;
  targetBranch?: string | null;
  buildNumber?: number | null;
  commitRange?: string | null;
  usageSummary?: string | null;
  runner?: string | null;
};

export type ReadyCardPresentation = {
  face: {
    stateLabel: "Ready to review";
    project: string | null;
    title: string;
    modelLabel: string | null;
    summary: string;
    changes: string[];
    factStrip: string;
    primaryActionLabel: string;
  };
  details: CardDetailRow[];
};

export type AttentionCardInput = {
  project: string | null;
  title: string;
  whatHappened: string;
  whatsSafe?: string | null;
  nextMoves?: readonly string[];
  agentSaid?: readonly string[] | null;
  worktreePath?: string | null;
  buildNumber?: number | null;
  exitCode?: number | null;
};

export type AttentionCardPresentation = {
  face: {
    stateLabel: "Needs attention";
    project: string | null;
    title: string;
    whatHappened: string;
    whatsSafe: string;
    nextMoves: string[];
  };
  details: CardDetailRow[];
};

export type BeforeAfterCandidate = {
  src: string;
  href: string;
  caption: string;
  commentPayload?: string;
};

export type PairedBeforeAfter<T extends BeforeAfterCandidate = BeforeAfterCandidate> = {
  key: string;
  label: string;
  before: T;
  after: T;
};

/** Plain-English permission summary for any execution profile — never raw CLI flags. */
export function plainPermissionSummary(profile: ExecutionProfile | null | undefined): string {
  if (profile === null || profile === undefined) return "Can run commands in this project copy";
  if (profile.provider === "claude") {
    if (profile.permissionArgv === "bypassPermissions") return "Full access: runs any command without asking";
    if (profile.permissionArgv === "auto") return "Can run commands in this project copy";
    return "Edits files only";
  }
  if (profile.provider === "gemini") {
    return profile.approvalArgv === "yolo" ? "Full access: every tool runs without asking" : "Edits files only";
  }
  if ("sandboxMode" in profile) {
    return profile.sandboxMode === "danger-full-access"
      ? "Full access: runs any command without asking, with its sandbox off"
      : "Can run commands in this project copy";
  }
  return "Can run commands in this project copy";
}

/** Whether a profile requests elevated/unprompted access worth calling out on the approval face. */
function isElevatedProfile(profile: ExecutionProfile | null | undefined): boolean {
  if (profile === null || profile === undefined) return false;
  if (profile.provider === "claude") return profile.permissionArgv === "bypassPermissions";
  if (profile.provider === "gemini") return profile.approvalArgv === "yolo";
  if ("sandboxMode" in profile) return profile.sandboxMode === "danger-full-access";
  return false;
}

const RAW_CLI_FLAG_PATTERNS: readonly [RegExp, string][] = [
  [/--dangerously-skip-permissions/gi, "commands without asking first"],
  [/--approval-mode\s+yolo/gi, "commands without asking first"],
  [/--approval-mode\s+auto_edit/gi, "edits files only"],
  [/\bworkspace-write(?:\s+sandbox)?\b/gi, "edits and commands in this project copy"],
  [/\bdanger-full-access\b/gi, "commands without asking first"],
  [/\b(?:legacy\s+)?acceptEdits\b/gi, "edits files only"],
  [/Anthropic['’]s sandbox runtime/gi, "the local sandbox"],
];

/** Strip internal CLI flags, raw worktree paths, reverse-DNS Mach IDs, and internal tokens from card-face copy. */
export function sanitizeCardCopy(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RAW_CLI_FLAG_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  // Remove raw worktree / home filesystem paths like /Users/someone/.../worktree or /tmp/...
  out = out.replace(/\s*\bin\s+(?:\/(?:Users|home|private|tmp|var)\/[^\s.,;)]+)/gi, " in its project copy");
  out = out.replace(/(?:\/(?:Users|home|private|tmp|var)\/[^\s.,;)]+)/g, "its project copy");
  // Remove reverse-DNS macOS service IDs (e.g. com.apple.trustd.agent)
  out = out.replace(/\bcom\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi, "a macOS system service");
  // Remove bare requirement IDs like "c1 (" or "[c1]"
  out = out.replace(/\b(c\d+)\s*\(([^)]+)\)/g, "$2");
  out = out.replace(/\[c\d+\]\s*/g, "");
  return out.replace(/\s+/g, " ").trim();
}

function profileDetailRows(profile: ExecutionProfile): CardDetailRow[] {
  const rows: CardDetailRow[] = [];
  const minutes = Math.round(profile.timeoutSeconds / 60);
  if ("idleTimeoutSeconds" in profile) {
    rows.push({ label: "Time limit", value: `${minutes} min (${Math.round(profile.idleTimeoutSeconds / 60)} min idle)` });
  } else {
    const kind = profile.timeoutKind === "idle" ? "without progress" : "per attempt";
    const turns = typeof profile.maxTurns === "number" ? `${profile.maxTurns} turns or ` : "";
    rows.push({ label: "Time limit", value: `${turns}${minutes} min ${kind}` });
  }
  const repairModel = profile.repairModel === "inherit" ? "same model" : profile.repairModel;
  const repairMin = Math.round(profile.repairTimeoutSeconds / 60);
  const repairTurns = "repairMaxTurns" in profile && typeof profile.repairMaxTurns === "number"
    ? `${profile.repairMaxTurns} turns, ` : "";
  rows.push({ label: "Fixes", value: `On ${repairModel} (${repairTurns}${repairMin} min)` });
  return rows;
}

/** Project an Approval card into its clean face and folded Details rows. */
export function presentApprovalCard(input: ApprovalCardInput): ApprovalCardPresentation {
  const profile = input.profile ?? null;
  const elevated = isElevatedProfile(profile);
  const scopeNotice = elevated
    ? plainPermissionSummary(profile)
    : (input.extraNotices && input.extraNotices.length > 0 ? sanitizeCardCopy(input.extraNotices[0]!) : null);
  const details: CardDetailRow[] = [];
  if (profile !== null) {
    details.push({ label: "Permissions", value: plainPermissionSummary(profile) });
    details.push(...profileDetailRows(profile));
  }
  if (input.whyModel) details.push({ label: "Why this model", value: sanitizeCardCopy(input.whyModel) });
  if (input.usualRows) {
    for (const row of input.usualRows) details.push({ label: row.label, value: row.value });
  }
  if (input.versionShort) details.push({ label: "Plan version", value: input.versionShort });
  return {
    face: {
      stateLabel: "Needs approval",
      project: input.project,
      title: input.title,
      modelLabel: input.modelLabel,
      goal: sanitizeCardCopy(input.goal),
      changes: (input.changes ?? []).slice(0, 5).map(sanitizeCardCopy),
      doneWhen: (input.doneWhen ?? []).map(item => sanitizeCardCopy(item.statement)),
      scopeNotice,
      primaryActionLabel: input.rebuild ? "Approve & retry" : "Approve & build",
    },
    details,
  };
}

/** Project a mid-run Question card with consistent "Can't be undone" guards. */
export function presentQuestionCard(input: QuestionCardInput): QuestionCardPresentation {
  return {
    face: {
      stateLabel: "Question",
      project: input.project,
      question: sanitizeCardCopy(input.question),
      context: sanitizeCardCopy(input.context),
      overdue: input.overdue === true,
      options: input.options.map(option => ({
        id: option.id,
        label: sanitizeCardCopy(option.label),
        consequence: sanitizeCardCopy(option.consequence),
        recommended: option.recommended,
        irreversibleWarning: option.reversible ? null : "Can't be undone",
      })),
    },
    details: [],
  };
}

/** Project a Permission request (network, worktree setup, live view) into plain English. */
export function presentPermissionCard(input: PermissionCardInput): PermissionCardPresentation {
  const details: CardDetailRow[] = [];
  if (input.digestShort) details.push({ label: "Request version", value: input.digestShort });

  if (input.kind === "network") {
    const hostList = input.hosts.length === 1 ? input.hosts[0]! : `${input.hosts.slice(0, 2).join(", ")}${input.hosts.length > 2 ? ` and ${input.hosts.length - 2} more` : ""}`;
    if (input.beforeSummary) details.push({ label: "Before", value: input.beforeSummary });
    if (input.afterSummary) details.push({ label: "After", value: input.afterSummary });
    return {
      face: {
        stateLabel: "Needs approval",
        project: input.project,
        title: `Allow ${hostList} for ${input.project}?`,
        body: sanitizeCardCopy(input.why),
        consequence: `Applies to future builds in ${input.project}. Local services stay blocked.`,
        commandPreview: null,
        declineLabel: "Not now",
        approveLabel: `Allow for ${input.project}`,
      },
      details,
    };
  }

  if (input.kind === "worktree-setup") {
    return {
      face: {
        stateLabel: "Needs approval",
        project: input.project,
        title: "Install packages before builds start?",
        body: sanitizeCardCopy(input.why ?? "Builds run offline, so dependencies need to install beforehand."),
        consequence: `Runs before new builds in ${input.project}.`,
        commandPreview: input.command,
        declineLabel: "Not now",
        approveLabel: "Approve setup",
      },
      details,
    };
  }

  return {
    face: {
      stateLabel: "Needs approval",
      project: input.project,
      title: `Allow live view in ${input.project}?`,
      body: sanitizeCardCopy(input.why),
      consequence: `Applies to ${input.project}.`,
      commandPreview: null,
      declineLabel: "Not now",
      approveLabel: `Allow for ${input.project}`,
    },
    details,
  };
}

/** Project a Ready / Review card leading with human impact and one concise fact strip. */
export function presentReadyCard(input: ReadyCardInput): ReadyCardPresentation {
  const parts: string[] = [];
  if (input.checksSummary) parts.push(sanitizeCardCopy(input.checksSummary));
  else if (input.checksPassed === true) parts.push("Checks passed");
  else if (input.checksPassed === false) parts.push("Checks failed");

  if (typeof input.fileCount === "number") {
    parts.push(`${input.fileCount} ${input.fileCount === 1 ? "file" : "files"}`);
  }
  if (typeof input.additions === "number" && typeof input.deletions === "number") {
    parts.push(`+${input.additions} −${input.deletions}`);
  }

  const primaryActionLabel = input.prNumber !== null && input.prNumber !== undefined
    ? `Merge PR #${input.prNumber}`
    : input.targetBranch !== null && input.targetBranch !== undefined && input.targetBranch !== ""
      ? `Merge to ${input.targetBranch}`
      : "Accept changes";

  const details: CardDetailRow[] = [];
  if (input.buildNumber != null) details.push({ label: "Build", value: `#${input.buildNumber}` });
  if (input.runner) details.push({ label: "Machine", value: input.runner });
  if (input.commitRange) details.push({ label: "Commits", value: input.commitRange });
  if (input.usageSummary) details.push({ label: "Usage", value: input.usageSummary });

  return {
    face: {
      stateLabel: "Ready to review",
      project: input.project,
      title: input.title,
      modelLabel: input.modelLabel,
      summary: sanitizeCardCopy(input.summary),
      changes: (input.changes ?? []).slice(0, 5).map(sanitizeCardCopy),
      factStrip: parts.join(" · "),
      primaryActionLabel,
    },
    details,
  };
}

/** Project an Attention / Error card with three calm lines and folded technical details. */
export function presentAttentionCard(input: AttentionCardInput): AttentionCardPresentation {
  const details: CardDetailRow[] = [];
  if (input.buildNumber != null) details.push({ label: "Build", value: `#${input.buildNumber}` });
  if (input.exitCode != null) details.push({ label: "Exit code", value: String(input.exitCode) });
  if (input.worktreePath) details.push({ label: "Project copy", value: input.worktreePath });
  if (input.agentSaid && input.agentSaid.length > 0) {
    details.push({ label: "Technical output", value: input.agentSaid.join("\n") });
  }
  return {
    face: {
      stateLabel: "Needs attention",
      project: input.project,
      title: input.title,
      whatHappened: sanitizeCardCopy(input.whatHappened),
      whatsSafe: sanitizeCardCopy(input.whatsSafe ?? "Your main branch wasn't changed. Work so far is saved."),
      nextMoves: [...(input.nextMoves ?? ["Retry", "Send guidance", "Cancel"])],
    },
    details,
  };
}

const BEFORE_PATTERN = /(?:^|[\s:(\-_/.])before(?:$|[\s:)\-_/.])/i;
const AFTER_PATTERN = /(?:^|[\s:(\-_/.])after(?:$|[\s:)\-_/.])/i;

function normalizePairKey(caption: string): string {
  return caption
    .replace(/\b(?:before|after)\b/gi, "")
    .replace(/\.(?:png|jpe?g|webp|gif)\b/gi, "")
    .replace(/[\s:()\-_/]+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Group screenshots that form before/after pairs (e.g. "Before: /checkout" + "After: /checkout",
 * or "checkout-before.png" + "checkout-after.png"), returning matched pairs and any remaining
 * standalone screenshots in their original order.
 */
export function pairBeforeAfterShots<T extends BeforeAfterCandidate>(
  shots: readonly T[],
): { pairs: PairedBeforeAfter<T>[]; rest: T[] } {
  if (shots.length < 2) return { pairs: [], rest: [...shots] };
  const befores = new Map<string, number[]>();
  const afters = new Map<string, number[]>();

  shots.forEach((shot, index) => {
    const isBefore = BEFORE_PATTERN.test(shot.caption) && !AFTER_PATTERN.test(shot.caption);
    const isAfter = AFTER_PATTERN.test(shot.caption) && !BEFORE_PATTERN.test(shot.caption);
    if (!isBefore && !isAfter) return;
    const key = normalizePairKey(shot.caption);
    const bucket = isBefore ? befores : afters;
    const list = bucket.get(key) ?? [];
    list.push(index);
    bucket.set(key, list);
  });

  const used = new Set<number>();
  const pairs: PairedBeforeAfter<T>[] = [];
  for (const [key, beforeIndices] of befores.entries()) {
    const afterIndices = afters.get(key);
    if (afterIndices === undefined || afterIndices.length === 0) continue;
    const count = Math.min(beforeIndices.length, afterIndices.length);
    for (let i = 0; i < count; i++) {
      const bi = beforeIndices[i]!;
      const ai = afterIndices[i]!;
      used.add(bi);
      used.add(ai);
      const before = shots[bi]!;
      const after = shots[ai]!;
      const label = key === "" ? "Before and after" : before.caption.replace(/\b(?:before|after)\b/gi, "").replace(/^[\s:\-–—]+|[\s:\-–—]+$/g, "").trim() || key;
      pairs.push({ key: `${key || "pair"}-${i}`, label, before, after });
    }
  }

  const rest = shots.filter((_, index) => !used.has(index));
  return { pairs, rest };
}
