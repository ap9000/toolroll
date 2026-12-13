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
  | { kind: "panel"; panel: "sidebar" | "inspector" | "terminal" | "drawer" | "back" | "forward" }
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
  /** Installed app equivalent. A browser tab keeps its own shortcuts. */
  command?: string;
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
  { scope: "global", keys: "n", command: "N", says: "new task", web: { kind: "go", href: "/tasks/new" }, tui: "new" },
  { scope: "global", keys: "c", says: "new task", web: { kind: "go", href: "/tasks/new" }, tui: "new" },
  { scope: "global", keys: "a", says: "Approve or Accept (focuses Approve, presses Accept)", web: { kind: "press", selectors: INK_ACT_SELECTORS }, tui: "ink" },
  { scope: "global", keys: "b", says: "Send back (opens its note)", web: { kind: "press", selectors: SEND_BACK_SELECTORS }, tui: "send-back" },
  { scope: "global", keys: "r", says: "Retry (presses the button on the page)", web: { kind: "press", selectors: RETRY_SELECTORS }, tui: "retry" },
  { scope: "global", keys: "p", says: "Ask for a plan (presses the button on the page)", web: { kind: "press", selectors: PLAN_SELECTORS }, tui: "plan" },
  { scope: "global", keys: "/", says: "search", web: { kind: "search" }, tui: { none: "The terminal has no search; press w to open the console." } },
  { scope: "global", keys: "g h", command: "1", says: "go Home", web: { kind: "go", href: "/" }, tui: "list" },
  { scope: "global", keys: "g t", says: "go to Work", web: { kind: "go", href: "/" }, tui: "list" },
  { scope: "global", keys: "g r", says: "go to Roadmap", web: { kind: "go", href: "/roadmap" }, tui: "roadmap" },
  { scope: "global", keys: "g l", command: "2", says: "Library", web: { kind: "go", href: "/library" }, tui: { none: "Library has its own terminal navigation." } },
  { scope: "global", keys: "g c", command: "3", says: "Chat", web: { kind: "go", href: "/chat" }, tui: { none: "Use the thread pane." } },
  { scope: "global", keys: "g a", command: "4", says: "Agents", web: { kind: "go", href: "/agents" }, tui: { none: "Use the fleet view." } },
  { scope: "global", keys: "g s", command: "5", says: "Settings", web: { kind: "go", href: "/settings" }, tui: { none: "Use comma in the terminal." } },
  { scope: "global", keys: "g b", command: "B", says: "Toggle sidebar", web: { kind: "panel", panel: "sidebar" }, tui: { none: "Use ListCycle." } },
  { scope: "global", keys: "g i", command: "I", says: "Toggle inspector", web: { kind: "panel", panel: "inspector" }, tui: { none: "Use i in the terminal." } },
  { scope: "global", keys: "t", command: "T", says: "Open terminal", web: { kind: "panel", panel: "terminal" }, tui: { none: "Terminal input has its own scope." } },
  { scope: "global", keys: "g j", command: "J", says: "Terminal drawer", web: { kind: "panel", panel: "drawer" }, tui: { none: "Use the terminal pane." } },
  { scope: "global", keys: "[", command: "[", says: "Back", web: { kind: "panel", panel: "back" }, tui: { none: "Use JumpBack." } },
  { scope: "global", keys: "]", command: "]", says: "Forward", web: { kind: "panel", panel: "forward" }, tui: { none: "Use terminal navigation." } },
  { scope: "global", keys: "?", command: "/", says: "Keyboard shortcuts", web: { kind: "help" }, tui: "help" },
];
