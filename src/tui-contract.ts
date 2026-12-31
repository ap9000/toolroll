/**
 * What the terminal UI (src/tui, bundled into dist/tui.js) reads and asks for, and nothing more. The CLI side
 * (tui-source.ts) implements it with in-process reads of this installation's database and with every write sent
 * through `runOperate` as the local owner (local-owner.ts runAsLocalOwner), so the screen holds no authority of its
 * own: a write the local owner may not make is refused there, and the screen shows the refusal's words.
 *
 * Types only, with no imports: both the CLI build (tsc) and the terminal UI bundle (esbuild) read this file.
 */

/** One task in the list, as the board says it. */
export type TuiRow = {
  readonly id: string;
  readonly title: string;
  /** The board's one status word (Needs you, Running, Ready, …). */
  readonly status: string;
  readonly detail: string;
  readonly needsYou: boolean;
  /** The attempt running now, if any: what Stop names. */
  readonly liveRunId: number | null;
  readonly repo: string | null;
  /** Home's group (home-groups.ts homeGroupOf): waits on you, working, done, or none (cancelled, replaced). */
  readonly group: "you" | "working" | "done" | null;
};

/** A parked question on a task, answered by choosing one of its options. */
export type TuiDecision = { readonly id: number; readonly question: string; readonly options: readonly { readonly id: string; readonly label: string }[] };

/** One task in full. */
export type TuiTask = {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly detail: string;
  /** The plan waiting for approval: its exact digest (what the yes binds) and every line of it. Null: none waits. */
  readonly plan: { readonly digest: string; readonly lines: readonly string[];
    /** The approval summary's key for exactly these lines (approval-summary.ts): the yes refuses if they changed. */
    readonly terms?: string } | null;
  readonly liveRunId: number | null;
  /** A finished result that can be marked Complete or sent back with a revision. */
  readonly hasResult: boolean;
  readonly decisions: readonly TuiDecision[];
  /** "Can I merge?" (merge-checklist.ts, `toolroll task ready`'s lines): the answer, then each check. Empty: no result. */
  readonly ready?: readonly string[];
  /** `p` (local-owner slice 2): the planning source read now, which the request binds to; null when no plan can be asked. */
  readonly planAsk?: { readonly source: string } | null;
  /** `r` (local-owner slice 3): the latest finished build and the approved plan read now, which a retry binds to; null
   * when there is nothing to retry. */
  readonly retry?: { readonly runId: number; readonly digest: string } | null;
};

/** The welcome's steps, as lines (welcome-facts.ts). `sample`: `s` adds the sample project here (no project yet, a
 * projects folder to make it in, a password-free install); what the screen offers only, the command decides. */
export type TuiSetup = { readonly left: number; readonly lines: readonly string[]; readonly sample?: boolean };

export type TuiSnapshot = {
  readonly rows: readonly TuiRow[];
  /** One line about what waits on the person, or null when nothing does. */
  readonly needsYou: string | null;
  /** The projects tasks can be filed in (the first is the default). */
  readonly projects: readonly string[];
  /** Whether the local owner has set a password (decides where a refusal leads). */
  readonly passwordSet: boolean;
  /** One line about flaky tests and project memory waiting, and the commands that show them; null when there's nothing. */
  readonly learning?: string | null;
};

export type TuiAct =
  | { readonly kind: "new"; readonly text: string; readonly repo: string | null }
  /** Build: the terms the person just read (fast-start.ts). */
  | { readonly kind: "build"; readonly preview: string; readonly digest: string }
  | { readonly kind: "approve"; readonly id: string; readonly digest: string; readonly terms?: string }
  | { readonly kind: "stop"; readonly id: string; readonly runId: number }
  /** Send back: exactly the build the screen read when b was pressed (the command refuses it once a newer one is current). */
  | { readonly kind: "revise"; readonly id: string; readonly text: string; readonly runId: number }
  /** Accept: exactly the result the Accept screen read (its build and receipt, pinned when it opened), with the person's
   * explicit yes to their own check, or an exception's reason, when the result owes one. */
  | { readonly kind: "complete"; readonly id: string; readonly runId: number; readonly digest: string; readonly checked: boolean; readonly reason: string | null }
  /** Retry: exactly the build and approved plan the screen read (the command refuses a task that changed meanwhile). */
  | { readonly kind: "retry"; readonly id: string; readonly runId: number; readonly digest: string }
  /** Plan it: exactly the planning source the screen read (the command refuses a task that changed meanwhile). */
  | { readonly kind: "plan"; readonly id: string; readonly source: string }
  | { readonly kind: "answer"; readonly decision: number; readonly option: string }
  /** The sample project (`toolroll welcome sample`): it takes nothing from the screen. */
  | { readonly kind: "sample" };

/** What Build would approve: the same lines every approval surface reads. */
export type TuiFastTerms = { readonly preview: string; readonly digest: string; readonly terms: readonly { readonly label: string; readonly words: string }[] };

/** A write's answer: its words. `needsPassword`: refused because the local owner may not do it. `changed`: refused
 * because what it named (a result) changed since the screen read it. */
export type TuiActResult = { readonly ok: true; readonly message: string; readonly id?: string } | { readonly ok: false; readonly message: string; readonly needsPassword: boolean; readonly changed?: boolean };

/** A finished result as the Accept screen reads it once and pins: which build and receipt, and what it shows. */
export type TuiResult = {
  /** The task Accept names, and the exact result: what the answer submits, never read again before it is sent. */
  readonly id: string;
  readonly runId: number;
  readonly digest: string;
  readonly title: string;
  /** Ready to accept now; when not, why not (a failed check, a build not yet proven stopped), and no Accept is offered. */
  readonly ready: boolean;
  readonly blockers: readonly string[];
  /** The agent's own summary of what it did (empty when it left none). */
  readonly summary: readonly string[];
  /** The files the result changed (the first ten), how many more, or null when they can't be read. */
  readonly files: { readonly names: readonly string[]; readonly more: number } | null;
  /** Each requirement and how it is shown ("Met", "You check", "Not shown yet"…). */
  readonly requirements: readonly { readonly word: string; readonly statement: string }[];
  /** "Can I merge?": the actual check status, the same lines as `toolroll task ready`. */
  readonly checks: readonly string[];
  /** What accepting it needs from the person: their own check, a reason, or nothing more. */
  readonly owed: "person-check" | "exception" | null;
};

/** The plane, as the screen sees it. */
export interface TuiSource {
  snapshot(): Promise<TuiSnapshot>;
  task(id: string): Promise<TuiTask | null>;
  /** The newest output lines of the task's live attempt (empty when none runs). */
  live(id: string): readonly string[];
  /** A counter that moves when the plane's work changes (the store's wake sequence). */
  changed(): number;
  act(act: TuiAct): Promise<TuiActResult>;
  /** The task's current finished result, read once for the Accept screen; null when it has none. */
  result(id: string): Promise<TuiResult | null>;
  /** A small task's exact terms, or null when it takes the ordinary road (New task then files it). */
  fastTerms(text: string, repo: string | null): Promise<TuiFastTerms | null>;
  /** The welcome's steps, or null once setup is done. */
  setup(): Promise<TuiSetup | null>;
}

/** What only the process that opened the screen knows: whether quitting stops its agents, the browser, the ask-once. */
/** The console pages the terminal may ask the browser to land on after its one-time sign-in, by name. The console maps
 * each name to its own fixed address (people-tokens.ts LINK_LANDINGS); nothing else is ever a landing. */
export const TUI_PAGES = Object.freeze(["flexible", "flexible-sign-in", "project", "lead-providers", "standing-directions", "projects"] as const);
export type TuiPage = (typeof TUI_PAGES)[number] | `/t/${string}`;
export const isTuiPage = (value: unknown): value is TuiPage => typeof value === "string" && ((TUI_PAGES as readonly string[]).includes(value) || /^\/t\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(value));

export interface TuiSession {
  /** Quitting would stop the Toolroll this terminal started (no background service runs it). */
  owned(): boolean;
  /** The Toolroll this terminal started stopped on its own (a non-zero exit): the line to show, else null. */
  stopped?(): string | null;
  /** Open this computer's browser on the console, signed in (on one of TUI_PAGES when named). Resolves with what to say. */
  openBrowser(page?: TuiPage): Promise<string>;
  openBuilderPassword?(task: string, setup: boolean): Promise<string>;
  /** Whether to ask, now, "Keep Toolroll running in the background?" (once per installation). */
  shouldAskBackground(): boolean;
  /** Record the answer; yes moves Toolroll to the background service. Resolves with what to say. */
  answerBackground(yes: boolean): Promise<string>;
}

/** How the screen ended: leave as it is, stop the agents this terminal started, or keep them running in the background. */
export type TuiExit = "leave" | "stop" | "keep";
