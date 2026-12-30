/**
 * Zod-free shared types and constants for "Swipe to decide" (`GET /engine/decide/deck` and Companion `decide.deck`).
 *
 * Kept strictly free of Zod so browser bundles can import these types/constants without pulling Zod into the client.
 * Wire validation lives in `src/contracts/engine-api.ts` (`decideDeckSchema`).
 */

export const DECIDE_UNDO_WINDOW_MS = 4_000;

export const DECIDE_CARD_KINDS = [
  "plan",
  "result",
  "question",
  "finding",
  "release",
  "flow",
  "unblock",
  "roadmap",
  "roadmap-change",
  "batch",
  "gate-review",
  "step",
  "merge",
] as const;
type DecideCardKind = (typeof DECIDE_CARD_KINDS)[number];

export const DECIDE_CARD_SOURCES = ["needs-you", "roadmap"] as const;
type DecideCardSource = (typeof DECIDE_CARD_SOURCES)[number];

/** Why a card or choice cannot be decided by swipe alone (fail-closed policy). */
export const DECIDE_SWIPE_BLOCK_CODES = [
  "destructive",
  "paid",
  "security-finding",
  "already-answered",
  "unanswered-question",
  "auth-required",
  "viewer-only",
  "needs-review",
] as const;
export type DecideSwipeBlockCode = (typeof DECIDE_SWIPE_BLOCK_CODES)[number];

export const DECIDE_CHOICE_TONES = ["primary", "neutral", "danger"] as const;
export type DecideChoiceTone = (typeof DECIDE_CHOICE_TONES)[number];

export const DECIDE_AUTH_KINDS = ["none", "password", "passkey"] as const;
export type DecideAuthKind = (typeof DECIDE_AUTH_KINDS)[number];

export const DECIDE_PROMPT_KINDS = ["none", "note", "passkey", "card", "promote"] as const;
export type DecidePromptKind = (typeof DECIDE_PROMPT_KINDS)[number];

/** Existing act doors the deck delegates to — zero new server authority. */
export const DECIDE_ACT_KINDS = [
  "approve-plan",
  "replan",
  "accept-result",
  "send-back-result",
  "answer-decision",
  "unhold-task",
  "retry-task",
  "plan-again",
  "roadmap-move",
  "roadmap-archive",
  "roadmap-promote",
  "roadmap-reorder",
  "roadmap-batch",
  "gate-approve",
  "dismiss-harness-problem",
  "allow-step",
  "deny-step",
  "merge",
  "open",
] as const;
type DecideActKind = (typeof DECIDE_ACT_KINDS)[number];

export const DECIDE_CHIP_TONES = ["", "needs", "ask", "live", "done", "failed"] as const;
type DecideChipTone = (typeof DECIDE_CHIP_TONES)[number];

export type DecideChoice = {
  id: string;
  label: string;
  consequence: string | null;
  tone: DecideChoiceTone;
  destructive: boolean;
  swipeAllowed: boolean;
  blockCode: DecideSwipeBlockCode | null;
  reason: string | null;
  requiresAuth: DecideAuthKind;
  opensPrompt: DecidePromptKind;
  actKind: DecideActKind;
  endpoint: string | null;
  taskId: string | null;
  runId: number | null;
  decisionId: number | null;
  optionId: string | null;
  holdId: number | null;
  incidentId: number | null;
  roadmapItemId: string | null;
  roadmapVersion: number | null;
  targetColumnId: string | null;
  digest: string | null;
  batch: string | null;
  source: string | null;
  withAcceptance: boolean;
};

export type DecideCard = {
  evidence?: import("./contracts/engine-api.js").ResultEvidenceSummary;
  id: string;
  kind: DecideCardKind;
  source: DecideCardSource;
  title: string;
  summary: string | null;
  project: string | null;
  repo: string | null;
  age: string;
  at: string | null;
  href: string;
  chip: string;
  chipTone: DecideChipTone;
  facts: string[];
  caveats: string[];
  swipeAllowed: boolean;
  blockCode: DecideSwipeBlockCode | null;
  reason: string | null;
  requiresAuth: DecideAuthKind;
  mainChoice: DecideChoice | null;
  otherChoices: DecideChoice[];
  upChoice: DecideChoice | null;
  taskId: string | null;
  roadmapItemId: string | null;
  roadmapBoardId: string | null;
  roadmapVersion: number | null;
  isPaid: boolean;
  hasSecurityFinding: boolean;
  alreadyAnswered: boolean;
  hasUnansweredRequiredQuestion: boolean;
  /** Untrusted agent-reported text isolated in an attributed quote block (never title or summary). */
  agentQuote?: { attribution: string; text: string; count?: number } | null;
  /** This person has opened it since it asked, so it is off the badge. On a phone's cards only, as is all below. */
  seen?: boolean;
  /** The task its row is listed under, when a revision of it asks. */
  rootId?: string;
  /** On a ready merge: every version of the task as it stands, for Archive to check (companion/list-actions.ts). */
  familyStamp?: string;
  /** Which of its words an agent wrote. The rest are Toolroll's own. */
  quoted?: ("title" | "summary" | "risk")[];
  /** The agent behind the card, by its id ("claude"). */
  provider?: string;
  /** What could go wrong, in the plan's own words. A card without one shows its first caveat. */
  risk?: string;
  /** How big it is: "6 files, about 20 min" for a plan, "6 files, +84 −31" for a result. */
  size?: string;
  /** Who builds a plan and the most it may cost. Always shown whole. */
  terms?: string;
  /** What makes it ask for the passkey even on an unlocked phone: "protected project". */
  passkeyFor?: string;
  /** A `step` card's exact request. Absent when it is too long to read on a card. */
  request?: { id: number; digest: string; title: string; reason: string; detail: string; hidden: boolean; askedAt: string };
};

export type DecideDeckRead = {
  version: 1;
  generatedAt: string;
  project: string | null;
  projectName: string;
  totalCount: number;
  needsYouCount: number;
  roadmapInboxCount: number;
  canAct: boolean;
  undoWindowMs: number;
  room: string;
  /** True when more cards exist beyond the currently returned page. */
  hasMore?: boolean;
  /** Opaque cursor to fetch the next page of Needs-you cards (when present). */
  nextCursor?: string | null;
  cards: DecideCard[];
};
