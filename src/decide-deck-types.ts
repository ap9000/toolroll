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
