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
  if (tone === "live" || tone === "working" || word === "Building" || word === "Planning" || word === "Running" || word === "Working") return "working";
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

/** One shape of a 24×24 stroke icon: its element and attributes (data, so each side draws it with its own escaping). */
export type IconShape = readonly ["path", { readonly d: string }] | readonly ["circle", { readonly cx: number; readonly cy: number; readonly r: number }] | readonly ["rect", { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx: number }];
const path = (d: string): IconShape => ["path", { d }];
const circle = (cx: number, cy: number, r: number): IconShape => ["circle", { cx, cy, r }];
/** The icons the kit draws (lucide shapes + filled-circle status glyphs). */
export const KIT_ICONS = {
  "status-working": [circle(12, 12, 10), circle(7.5, 12, 1.5), circle(12, 12, 1.5), circle(16.5, 12, 1.5)],
  "status-needs": [
    circle(12, 12, 10),
    path("M15.4 11V7.6a.9.9 0 0 0-1.8 0v2.4 M13.6 10V6.8a.9.9 0 0 0-1.8 0V10 M11.8 10V7.4a.9.9 0 0 0-1.8 0v4.2 M10 12.2 8.7 10.9a.9.9 0 0 0-1.3 1.3l2 3.2a3.5 3.5 0 0 0 2.9 1.6h.8a3.2 3.2 0 0 0 3.2-3.2V9.2a.9.9 0 0 0-1.8 0"),
  ],
  "status-error": [circle(12, 12, 10), path("M12 6.8 6.8 16h10.4L12 6.8z"), path("M12 10.2v2.4 M12 14.3h.01")],
  "status-done": [circle(12, 12, 10), path("m8 12.3 2.7 2.7 5.3-5.6")],
  "alert-circle": [circle(12, 12, 10), path("M12 7v6 M12 17h.01")],
  "check-circle": [circle(12, 12, 10), path("m7 12 3 3 7-7")],
  "x-circle": [circle(12, 12, 10), path("m8 8 8 8 M16 8l-8 8")],
  "minus-circle": [circle(12, 12, 10), path("M8 12h8")],
  "pause-circle": [circle(12, 12, 10), path("M9 9v6 M15 9v6")],
  "loader-circle": [circle(12, 12, 10)],
  clock: [circle(12, 12, 10), path("M12 6v6l4 2")],
  chat: [path("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")],
  // The app shell's destinations (the rail and the phone menu) and its New task pen.
  home: [path("m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22V12h6v10")],
  tasks: [path("m3 17 2 2 4-4"), path("m3 7 2 2 4-4M13 6h8M13 12h8M13 18h8")],
  flows: [["rect", { x: 3, y: 3, width: 8, height: 8, rx: 2 }], path("M7 11v4a2 2 0 0 0 2 2h4"), ["rect", { x: 13, y: 13, width: 8, height: 8, rx: 2 }]],
  agents: [path("M12 8V4H8"), ["rect", { x: 4, y: 8, width: 16, height: 12, rx: 2 }], path("M2 14h2M20 14h2M15 13v2M9 13v2")],
  projects: [path("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")],
  settings: [path("M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4")],
  pen: [path("M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z")],
  arrow: [path("M5 12h14"), path("m12 5 7 7-7 7")],
  sort: [path("m21 16-4 4-4-4M17 20V4"), path("m3 8 4-4 4 4M7 4v16")],
  plus: [path("M12 5v14M5 12h14")],
  send: [path("M12 19V5"), path("m5 12 7-7 7 7")],
  stop: [["rect", { x: 6, y: 6, width: 12, height: 12, rx: 2 }]],
  x: [path("M18 6 6 18"), path("m6 6 12 12")],
  back: [path("m15 18-6-6 6-6")],
  menu: [path("M4 6h16M4 12h16M4 18h16")],
  search: [circle(11, 11, 7), path("m20 20-3.5-3.5")],
  chevron: [path("m6 9 6 6 6-6")],
  check: [path("M20 6 9 17l-5-5")],
  alert: [circle(12, 12, 9), path("M12 8v4M12 16h.01")],
  more: [circle(5, 12, 1), circle(12, 12, 1), circle(19, 12, 1)],
  file: [path("M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5")],
  // Wave C (flows): the canvas's zoom bar and the flow page's tools.
  minus: [path("M5 12h14")],
  fit: [path("M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7")],
  bolt: [path("M13 2 4 14h7l-1 8 9-12h-7z")],
  code: [path("m16 18 6-6-6-6"), path("m8 6-6 6 6 6")],
  // The Settings groups' icons (wave D; SETTINGS_GROUP_ICONS).
  sun: [circle(12, 12, 4), path("M12 2v2M12 20v2"), path("m4.93 4.93 1.41 1.41"), path("m17.66 17.66 1.41 1.41M2 12h2M20 12h2"), path("m6.34 17.66-1.41 1.41"), path("m19.07 4.93-1.41 1.41")],
  cpu: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 }], ["rect", { x: 9, y: 9, width: 6, height: 6, rx: 1 }], path("M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2")],
  bell: [path("M10.27 21a2 2 0 0 0 3.46 0"), path("M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33")],
  shield: [path("M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z")],
  folder: [path("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")],
  people: [path("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"), circle(9, 7, 4), path("M22 21v-2a4 4 0 0 0-3-3.87"), path("M16 3.13a4 4 0 0 1 0 7.75")],
  coin: [circle(12, 12, 10), path("M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8M12 18V6")],
  monitor: [["rect", { x: 2, y: 3, width: 20, height: 14, rx: 2 }], path("M8 21h8M12 17v4")],
  keyboard: [["rect", { x: 2, y: 5, width: 20, height: 14, rx: 2 }], path("M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16.5h8")],
  list: [path("M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01")],
  board: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], path("M9 3v18M15 3v18")],
  panel: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], path("M15 3v18")],
  server: [["rect", { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ["rect", { x: 2, y: 14, width: 20, height: 8, rx: 2 }], path("M6 6h.01M6 18h.01")],
} as const satisfies Record<string, readonly IconShape[]>;
export type KitIcon = keyof typeof KIT_ICONS;

/** Presentation attributes inside the symbol inherit the instance's ink through the use shadow tree. */
export function symbolShapes(name: KitIcon) {
  const fillable = name === "alert-circle" || name === "check-circle" || name === "x-circle"
    || name === "status-working" || name === "status-needs" || name === "status-error" || name === "status-done";
  return KIT_ICONS[name].map(([tag, attrs], index) => {
    if (fillable && index > 0) {
      if (tag === "circle") return [tag, { ...attrs, fill: "var(--k-i-cutout, currentColor)", stroke: "none" }] as const;
      return [tag, { ...attrs, fill: "none",
        stroke: "var(--k-i-cutout, currentColor)", "stroke-width": "var(--k-i-weight, 2.2)" }] as const;
    }
    return [tag, attrs] as const;
  });
}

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
