/**
 * The revamp kit's words and rules, shared by the server's HTML kit (src/server/kit.ts) and the React kit
 * (src/browser/ui/kit/), so both draw the same thing from the same facts. No DOM, no server state: the rules
 * are in DESIGN.md, the look in src/design/kit.css.
 *
 * The approval helpers here decide only what a page SHOWS (a password field, one click, or no button). The server
 * still proves every act at the moment it happens (scope.ts freshness, passwordless.ts, people-tokens.ts); a page
 * that shows one click for an act the server then refuses says so in place.
 */
import { HEADLINE_TONE, type Headline } from "../task-status.js";

// ---- status: five words, one tone each -------------------------------------------------------------------------

/** The four active status states plus idle (no glyph). */
export type StatusState = "working" | "needs" | "error" | "done" | "idle";

/** Map any task, flow, or agent tone/word onto the four active status states, or idle (no glyph). A result whose
 * project check passed (`verified`) shows Done even while it waits in Needs you for acceptance: the machine check stays
 * distinct from an ordinary ask, as it did before the four states. Only an error, or a row that says Needs you or Blocked
 * in words (a blocked task), outranks it. */
export function statusStateOf({ tone, verified, word }: { tone?: string | null; verified?: boolean; word?: string | null }): StatusState {
  if (tone === "failed" || tone === "danger" || tone === "problem" || word === "Failed" || word === "Error" || word === "Offline") return "error";
  if (word === "Needs you" || word === "Blocked") return "needs";
  if (verified) return "done";
  if (tone === "needs" || tone === "ask" || tone === "attention" || word === "Needs you" || word === "Blocked") return "needs";
  if (tone === "live" || tone === "working" || word === "Building" || word === "Checking" || word === "Reviewing" || word === "Planning" || word === "Running" || word === "Working") return "working";
  if (tone === "done" || tone === "success" || tone === "ready" || word === "Complete" || word === "Ready" || word === "Done" || word === "Finished") return "done";
  return "idle";
}

/** The five status words. */
export type StatusKey = "needs" | "running" | "queued" | "finished" | "failed";
/** A chip's tone: "" is neutral; "ask" names a specific ask inside a Needs-you group (ink words, ink dot). */
export type ChipTone = "" | "needs" | "ask" | "live" | "done" | "failed";

export const STATUS: Readonly<Record<StatusKey, { word: string; tone: ChipTone }>> = {
  needs: { word: "Needs you", tone: "needs" },
  running: { word: "Running", tone: "live" },
  queued: { word: "Queued", tone: "" },
  finished: { word: "Finished", tone: "done" },
  failed: { word: "Failed", tone: "failed" },
};

/** A task's headline (task-status.ts) as the kit's chip: its own word, in the tone of the status it belongs to. A
 * row that waits on a person never shows a failure tone; something that waits on someone else never carries the needs-you mark. */
export function chipOfHeadline(headline: Headline): { word: string; tone: ChipTone; status: StatusKey } {
  const status = statusOfHeadline(headline);
  return { word: headline === "Needs you" ? STATUS.needs.word : headline, tone: STATUS[status].tone, status };
}

/** Which of the five a headline is. */
export function statusOfHeadline(headline: Headline): StatusKey {
  switch (HEADLINE_TONE[headline]) {
    case "attention": case "ready": return "needs";
    case "live": return "running";
    case "success": return "finished";
    case "danger": return "failed";
    case "neutral": return "queued";
  }
}

/** Resource states (a computer that builds, not work): never the needs-you mark. */
export const RESOURCE: Readonly<Record<"idle" | "building" | "offline", { word: string; tone: ChipTone }>> = {
  idle: { word: "Idle", tone: "" },
  building: { word: "Building", tone: "live" },
  offline: { word: "Offline", tone: "failed" },
};

// ---- approval: what a page shows for an act ----------------------------------------------------------------------

/**
 * none = one click (answer, accept, retry, merge, remove a hold);
 * standard = a password unless Passwordless is on or a password was typed in the last hour here;
 * step-up = a password unless Passwordless is on;
 * way-in = anything that creates or widens a way in (invites, tokens, sign-in methods, widening access):
 *          always the password typed now.
 */
export type ApprovalKind = "none" | "standard" | "step-up" | "way-in";
export const APPROVAL_KINDS: readonly ApprovalKind[] = ["none", "standard", "step-up", "way-in"];

/** The facts a page has about this person and act, as the server read them for this page. */
export type ApprovalFacts = {
  /** Passwordless is on for this signed-in browser (html.ts passwordlessRendering). */
  passwordless: boolean;
  /** A recently typed password would stand in for this act now (scope.ts freshnessFor preview): the act is allowlisted and
   * the password was typed on this session within the window. Only a standard act honours it. */
  remembered: boolean;
  /** When the remembered password stops counting, as words ("10:47"), for the terms line. */
  rememberedUntil?: string | null;
  /** An automatic-approval rule covers this act: the page shows no button at all. Never for way-in. */
  automatic?: boolean;
};

/** What the page shows: a password field, one click, or no button (approved automatically). */
export type ApprovalAsk = "password" | "click" | "automatic";

export function approvalAsk(kind: ApprovalKind, facts: ApprovalFacts): ApprovalAsk {
  if (kind === "way-in") return "password";
  if (facts.automatic === true) return "automatic";
  if (kind === "none") return "click";
  if (facts.passwordless) return "click";
  if (kind === "standard" && facts.remembered) return "click";
  return "password";
}

/** How a click without a password is justified, for the record line after an approval. */
export function approvalHow(kind: ApprovalKind, facts: ApprovalFacts): "password" | "remembered" | "passwordless" | "none" | "automatic" {
  const ask = approvalAsk(kind, facts);
  if (ask === "password") return "password";
  if (ask === "automatic") return "automatic";
  if (kind === "none") return "none";
  return facts.passwordless ? "passwordless" : "remembered";
}

/** The terms line under an approval: which rule applies, in words. Empty for a one-click act. */
export function termsOf(kind: ApprovalKind, facts: ApprovalFacts): string {
  if (kind === "way-in") {
    if (facts.passwordless) return "Passwordless is on, but this creates a new way in, so it still asks for your password.";
    if (facts.remembered) return "A remembered password doesn’t count here: this creates a new way in.";
    return "This creates a new way in, so it always asks for your password.";
  }
  if (facts.automatic === true) return "Approved automatically by your rule.";
  if (kind === "none") return "";
  if (facts.passwordless) return "No password needed: Passwordless is on for your account.";
  if (kind === "standard" && facts.remembered) return facts.rememberedUntil ? `No password needed: remembered on this computer until ${facts.rememberedUntil}.` : "No password needed: remembered on this computer.";
  return "Asks for your password.";
}

// ---- time and counts --------------------------------------------------------------------------------------------

/** A duration in seconds as the timing rows say it: "38s", "6m 12s", "1h 25m". */
export function dur(seconds: number): string {
  const n = Math.max(0, Math.round(seconds));
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, "0")}s`;
  return `${Math.floor(n / 3600)}h ${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}m`;
}

/** "3 flows", "1 flow". */
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

// ---- timing rows ------------------------------------------------------------------------------------------------

/** A step's state on the timing axis. */
export type TimingState = "ok" | "run" | "q" | "bad" | "wait" | "waiting" | "history";
export const TIMING_WORDS: Readonly<Record<TimingState, string>> = { ok: "Done", run: "Now", q: "Queued", bad: "Failed", wait: "Needs you", waiting: "Waiting", history: "Stopped earlier; went on" };
export type TimingRow = { name: string; sub?: string; st: TimingState; start: number; dur: number };
/** Each row's bar as percentages of one shared axis; a queued row has no bar until it starts. */
export function timingBars(rows: readonly TimingRow[], scale?: number): Array<{ left: number; width: number } | null> {
  const sc = scale ?? Math.max(1, ...rows.map(row => row.start + (row.st === "q" ? 0 : row.dur))) * 1.02;
  return rows.map(row => row.st === "q" ? null : { left: (Math.max(0, row.start) / sc) * 100, width: (Math.max(row.dur, sc / 400) / sc) * 100 });
}

// ---- step rows ---------------------------------------------------------------------------------------------------

/** A step row's marker: done (an ink disc with a check), needs (waits on this person: an ink ring with a dot), live
 * (runs now: blue), wait (current, waiting on nothing this person does), stuck (stopped there: vermilion), skipped (a
 * dashed ring), todo (not reached: a grey ring). */
export type StepRowMark = "done" | "needs" | "live" | "wait" | "stuck" | "skipped" | "todo";
/** The words a screen reader hears for a step row's marker. */
export const STEP_ROW_WORDS: Readonly<Record<StepRowMark, string>> = {
  done: "done", needs: "waiting on you", live: "in progress", wait: "waiting", stuck: "stopped here", skipped: "skipped", todo: "not started",
};
/** The id of a step row's body, for its disclosure's aria-controls. */
export const stepRowBodyId = (key: string): string => `steprow-${key}`;

// ---- progress line -----------------------------------------------------------------------------------------------

/** One step on a progress line: done (a check), now (waits on you: ink), live (running: blue), failed, or to do. */
export type StepState = "done" | "now" | "live" | "failed" | "todo";
export type StepItem = { label: string; state: StepState; sub?: string };
/** The words a screen reader hears for a step's state. */
export const STEP_WORDS: Readonly<Record<StepState, string>> = { done: "done", now: "waiting on you", live: "in progress", failed: "failed", todo: "not started" };
/** How far the line is filled, 0–1: up to the current step (the first that isn't done), or all of it. */
export function stepsFill(steps: readonly StepItem[]): number {
  if (steps.length < 2) return steps.length === 1 && steps[0]!.state === "done" ? 1 : 0;
  const at = steps.findIndex(step => step.state !== "done");
  return at === -1 ? 1 : at / (steps.length - 1);
}

// ---- icons ------------------------------------------------------------------------------------------------------

import type { KitIcon } from "./kit-icons.js";
export type { KitIcon } from "./kit-icons.js";

// ---- settings frame ---------------------------------------------------------------------------------------------

/** The Settings groups, in order: [label, slug, href]. */
export const SETTINGS_GROUPS: ReadonlyArray<readonly [label: string, slug: string, href: string]> = [
  ["General", "general", "/settings/general"],
  ["Agents and models", "agents", "/settings/agents"],
  // Settings → Computers (settings plan F2): connect a builder, every computer that builds, register and retire.
  ["Computers", "computers", "/settings/computers"],
  ["Chat apps and alerts", "alerts", "/settings/alerts"],
  ["Approvals and safety", "approval", "/settings/approval"],
  ["Projects", "projects", "/settings/projects"],
  ["People and sign-in", "access", "/settings/access"],
  ["Spend", "spend", "/spend"],
  ["System", "system", "/settings/system"],
  // "Show advanced features" and every advanced page are General's Advanced section (settings plan F0).
];

/** Each group's icon on the Settings overview (wave D). */
export const SETTINGS_GROUP_ICONS: Readonly<Record<string, KitIcon>> = {
  general: "sun", agents: "cpu", computers: "server", alerts: "bell", approval: "shield", projects: "folder", access: "people", spend: "coin", system: "monitor",
};

/** How a Settings row says what waits on this person: "1 item needs you", "2 items need you". */
export const needsWords = (n: number): string => n === 1 ? "1 item needs you" : `${n} items need you`;

/** The not-found page's default words. */
export const NOT_FOUND = {
  title: (path: string): string => `There’s no page at ${path}.`,
  text: "It may have moved. Work has every task and what needs you.",
};
