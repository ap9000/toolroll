/** Global shortcuts and shared keymap types used by the eager console shell (`shortcuts.ts`, `search.tsx`).
 * Roadmap's larger shortcut table lives in `keymap-roadmap.ts` so non-Roadmap pages never bundle it. */

type ShortcutScope = "global" | "roadmap";

export type RoadmapShortcutAction =
  | "move-down"
  | "move-up"
  | "open"
  | "peek"
  | "escape"
  | "toggle-layout"
  | "toggle-inspector"
  | "search"
  | "go-inbox"
  | "go-mine"
  | "go-next"
  | "go-done"
  | "go-project"
  | "go-views"
  | "select"
  | "create"
  | "status"
  | "priority"
  | "label-add"
  | "label-remove"
  | "assign"
  | "assign-me"
  | "edit"
  | "rename"
  | "due"
  | "project"
  | "comment"
  | "submit"
  | "copy-id"
  | "copy-url"
  | "dep-relates"
  | "dep-blocks"
  | "dep-blocked-by"
  | "promote"
  | "filter"
  | "filter-clear-last"
  | "filter-clear-all";

/** Custom window event dispatched by shortcuts and SearchMenu to drive the active Roadmap view. */
export const ROADMAP_KEY_EVENT = "so:roadmap-key";

/** What a key does in the console. `press`: the first visible, enabled control matching these, in order. */
type WebShortcut =
  | { kind: "go"; href: string }
  | { kind: "press"; selectors: readonly string[] }
  | { kind: "search" }
  | { kind: "help" }
  | { kind: "roadmap"; action: RoadmapShortcutAction };

/** What a key does in the terminal UI, or an object explaining why it is browser-only (a named gap). */
type TuiShortcut =
  | "new"
  | "ink"
  | "send-back"
  | "retry"
  | "plan"
  | "list"
  | "roadmap"
  | "help"
  | "roadmap-down"
  | "roadmap-up"
  | "roadmap-open"
  | "roadmap-select"
  | "roadmap-status"
  | "roadmap-priority"
  | "roadmap-label"
  | "roadmap-create"
  | "roadmap-promote"
  | "roadmap-filter";

export type Shortcut = {
  scope: ShortcutScope;
  keys: string;
  says: string;
  web: WebShortcut;
  tui: TuiShortcut | { none: string };
};

/** The page's ink act: Approve (the approve control itself, password popover and all) or Accept. */
const INK_ACT_SELECTORS = ["[data-ink-approve]", '[data-ink-act="accept"]', "[data-accept-result][data-primary-action]"] as const;
/** Send back: the control that opens the Send back form (never its submit: the note comes first). */
const SEND_BACK_SELECTORS = ['[data-act="request-changes"]', '[data-act="revise"]', 'a.result-feedback-link[href="#request-changes"]'] as const;
/** Retry: the result's Retry, or the failed box's own Retry form. */
const RETRY_SELECTORS = ['[data-act="retry"]', 'form[data-retry] button[type="submit"]', 'form[data-rebuild] button[type="submit"]'] as const;
/** Plan it: the task page's own plan button (local-owner slice 2). */
const PLAN_SELECTORS = ['form[action$="/plan"] button[type="submit"]'] as const;

export const GLOBAL_SHORTCUTS: readonly Shortcut[] = [
  { scope: "global", keys: "n", says: "new task", web: { kind: "go", href: "/tasks/new" }, tui: "new" },
  { scope: "global", keys: "c", says: "new task", web: { kind: "go", href: "/tasks/new" }, tui: "new" },
  { scope: "global", keys: "a", says: "Approve or Accept (presses the button on the page)", web: { kind: "press", selectors: INK_ACT_SELECTORS }, tui: "ink" },
  { scope: "global", keys: "b", says: "Send back (opens its note)", web: { kind: "press", selectors: SEND_BACK_SELECTORS }, tui: "send-back" },
  { scope: "global", keys: "r", says: "Retry (presses the button on the page)", web: { kind: "press", selectors: RETRY_SELECTORS }, tui: "retry" },
  { scope: "global", keys: "p", says: "Ask for a plan (presses the button on the page)", web: { kind: "press", selectors: PLAN_SELECTORS }, tui: "plan" },
  { scope: "global", keys: "/", says: "search", web: { kind: "search" }, tui: { none: "The terminal has no search; press w to open the console." } },
  { scope: "global", keys: "g h", says: "go Home", web: { kind: "go", href: "/" }, tui: "list" },
  { scope: "global", keys: "g t", says: "go to Work", web: { kind: "go", href: "/" }, tui: "list" },
  { scope: "global", keys: "g r", says: "go to Roadmap", web: { kind: "go", href: "/roadmap" }, tui: "roadmap" },
  { scope: "global", keys: "?", says: "these shortcuts", web: { kind: "help" }, tui: "help" },
];
