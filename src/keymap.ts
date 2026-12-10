/** One keymap for the console and the terminal UI (docs/plans/plain-toolroll.md P1.7, Roadmap plan §6).
 * A shortcut only ever presses a control the page already rendered or triggers a Roadmap view action — the same
 * action a person's click makes, so any password field or confirm it opens still appears; with no such control on the
 * page the key does nothing. Shortcuts sleep in text fields, with unbound modifiers, during IME composition, and while
 * the shortcuts list or a modal dialog is open. Navigation keys go to a page and post nothing. */

export type ShortcutScope = "global" | "roadmap";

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

/** Custom window event dispatched by shortcuts.ts and SearchMenu to drive the active Roadmap view. */
export const ROADMAP_KEY_EVENT = "so:roadmap-key";

/** What a key does in the console. `press`: the first visible, enabled control matching these, in order. */
type WebShortcut =
  | { kind: "go"; href: string }
  | { kind: "press"; selectors: readonly string[] }
  | { kind: "search" }
  | { kind: "help" }
  | { kind: "roadmap"; action: RoadmapShortcutAction };

/** What a key does in the terminal UI, or null with the reason it has none there (a named gap). */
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

const RM_WEB_ONLY = (why: string) => ({ none: why }) as const;

export const SHORTCUTS: readonly Shortcut[] = [
  // ---- Global shortcuts ---------------------------------------------------------------------------------------------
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

  // ---- Roadmap shortcuts (Linear parity, scope: "roadmap") ---------------------------------------------------------
  { scope: "roadmap", keys: "j", says: "next item", web: { kind: "roadmap", action: "move-down" }, tui: "roadmap-down" },
  { scope: "roadmap", keys: "k", says: "previous item", web: { kind: "roadmap", action: "move-up" }, tui: "roadmap-up" },
  { scope: "roadmap", keys: "Enter", says: "open selected item", web: { kind: "roadmap", action: "open" }, tui: "roadmap-open" },
  { scope: "roadmap", keys: "Space", says: "peek selected item", web: { kind: "roadmap", action: "peek" }, tui: RM_WEB_ONLY("Peek is a browser overlay; press Enter in the terminal.") },
  { scope: "roadmap", keys: "Escape", says: "close sheet or clear selection", web: { kind: "roadmap", action: "escape" }, tui: RM_WEB_ONLY("Esc is fixed to back/cancel in the terminal.") },
  { scope: "roadmap", keys: "Cmd+B", says: "switch List and Board", web: { kind: "roadmap", action: "toggle-layout" }, tui: RM_WEB_ONLY("Layout switching uses V in the terminal.") },
  { scope: "roadmap", keys: "Cmd+I", says: "toggle properties sidebar", web: { kind: "roadmap", action: "toggle-inspector" }, tui: RM_WEB_ONLY("The terminal shows properties inline in item detail.") },
  { scope: "roadmap", keys: "Cmd+K", says: "command menu", web: { kind: "search" }, tui: RM_WEB_ONLY("The terminal command menu uses : or Ctrl-K.") },
  { scope: "roadmap", keys: "/", says: "search roadmap", web: { kind: "roadmap", action: "search" }, tui: "roadmap-filter" },
  { scope: "roadmap", keys: "g i", says: "go to Inbox", web: { kind: "roadmap", action: "go-inbox" }, tui: RM_WEB_ONLY("Use column navigation in the terminal.") },
  { scope: "roadmap", keys: "g m", says: "go to My items", web: { kind: "roadmap", action: "go-mine" }, tui: RM_WEB_ONLY("Use f to filter in the terminal.") },
  { scope: "roadmap", keys: "g b", says: "go to Next up", web: { kind: "roadmap", action: "go-next" }, tui: RM_WEB_ONLY("Use column navigation in the terminal.") },
  { scope: "roadmap", keys: "g d", says: "go to Done", web: { kind: "roadmap", action: "go-done" }, tui: RM_WEB_ONLY("Use column navigation in the terminal.") },
  { scope: "roadmap", keys: "g p", says: "filter by project", web: { kind: "roadmap", action: "go-project" }, tui: RM_WEB_ONLY("Use f to filter by project in the terminal.") },
  { scope: "roadmap", keys: "g s", says: "saved views", web: { kind: "roadmap", action: "go-views" }, tui: RM_WEB_ONLY("Saved views open in the browser.") },
  { scope: "roadmap", keys: "?", says: "these shortcuts", web: { kind: "help" }, tui: "help" },
  { scope: "roadmap", keys: "x", says: "select item for bulk actions", web: { kind: "roadmap", action: "select" }, tui: "roadmap-select" },
  { scope: "roadmap", keys: "c", says: "new roadmap item", web: { kind: "roadmap", action: "create" }, tui: "roadmap-create" },
  { scope: "roadmap", keys: "s", says: "change status (column)", web: { kind: "roadmap", action: "status" }, tui: "roadmap-status" },
  { scope: "roadmap", keys: "p", says: "change priority", web: { kind: "roadmap", action: "priority" }, tui: "roadmap-priority" },
  { scope: "roadmap", keys: "l", says: "add label", web: { kind: "roadmap", action: "label-add" }, tui: "roadmap-label" },
  { scope: "roadmap", keys: "Shift+L", says: "remove label", web: { kind: "roadmap", action: "label-remove" }, tui: "roadmap-label" },
  { scope: "roadmap", keys: "a", says: "assign", web: { kind: "roadmap", action: "assign" }, tui: RM_WEB_ONLY("Assign edits open in the browser.") },
  { scope: "roadmap", keys: "i", says: "assign to me", web: { kind: "roadmap", action: "assign-me" }, tui: RM_WEB_ONLY("Assign edits open in the browser.") },
  { scope: "roadmap", keys: "e", says: "edit item", web: { kind: "roadmap", action: "edit" }, tui: RM_WEB_ONLY("Press w to edit item prose in the browser.") },
  { scope: "roadmap", keys: "r", says: "rename title", web: { kind: "roadmap", action: "rename" }, tui: RM_WEB_ONLY("Press w to rename in the browser.") },
  { scope: "roadmap", keys: "Cmd+D", says: "set due date", web: { kind: "roadmap", action: "due" }, tui: RM_WEB_ONLY("Due dates edit in the browser.") },
  { scope: "roadmap", keys: "Shift+P", says: "set project", web: { kind: "roadmap", action: "project" }, tui: RM_WEB_ONLY("Project assignment edits in the browser.") },
  { scope: "roadmap", keys: "Cmd+M", says: "add comment", web: { kind: "roadmap", action: "comment" }, tui: RM_WEB_ONLY("Press w to comment in the browser.") },
  { scope: "roadmap", keys: "Cmd+Enter", says: "submit form or comment", web: { kind: "roadmap", action: "submit" }, tui: RM_WEB_ONLY("Enter confirms dialogs in the terminal.") },
  { scope: "roadmap", keys: "Cmd+.", says: "copy item ID", web: { kind: "roadmap", action: "copy-id" }, tui: RM_WEB_ONLY("Press y to copy in the terminal.") },
  { scope: "roadmap", keys: "Shift+Cmd+,", says: "copy item link", web: { kind: "roadmap", action: "copy-url" }, tui: RM_WEB_ONLY("Press w to open the link in the browser.") },
  { scope: "roadmap", keys: "m r", says: "relate to item", web: { kind: "roadmap", action: "dep-relates" }, tui: RM_WEB_ONLY("Dependencies edit in the browser.") },
  { scope: "roadmap", keys: "m x", says: "mark blocking", web: { kind: "roadmap", action: "dep-blocks" }, tui: RM_WEB_ONLY("Dependencies edit in the browser.") },
  { scope: "roadmap", keys: "m b", says: "mark blocked by", web: { kind: "roadmap", action: "dep-blocked-by" }, tui: RM_WEB_ONLY("Dependencies edit in the browser.") },
  { scope: "roadmap", keys: "t", says: "Turn into task", web: { kind: "roadmap", action: "promote" }, tui: "roadmap-promote" },
  { scope: "roadmap", keys: "f", says: "filter items", web: { kind: "roadmap", action: "filter" }, tui: "roadmap-filter" },
  { scope: "roadmap", keys: "Shift+F", says: "clear last filter", web: { kind: "roadmap", action: "filter-clear-last" }, tui: RM_WEB_ONLY("Press f in the terminal to clear filters.") },
  { scope: "roadmap", keys: "Opt+Shift+F", says: "clear all filters", web: { kind: "roadmap", action: "filter-clear-all" }, tui: RM_WEB_ONLY("Press f in the terminal to clear filters.") },
];

export const GLOBAL_SHORTCUTS: readonly Shortcut[] = SHORTCUTS.filter(one => one.scope === "global");
export const ROADMAP_SHORTCUTS: readonly Shortcut[] = SHORTCUTS.filter(one => one.scope === "roadmap");

/** The keys typed, as the help list shows them: "g h" reads "g then h". */
export const keyWords = (keys: string): string => keys.split(" ").join(" then ");

type GlobalTuiShortcut = "new" | "ink" | "send-back" | "retry" | "plan" | "list" | "roadmap" | "help";
/** The terminal keys as the help list shows them (shared between keymap and plain-words checks). */
const TUI_SAYS: Readonly<Record<GlobalTuiShortcut, string>> = {
  new: "new task",
  ink: "approve the plan (shows it in full first)",
  "send-back": "send the result back",
  retry: "retry",
  plan: "ask for a plan",
  list: "back to the task list",
  roadmap: "go to Roadmap",
  help: "these keys",
};
export const HELP_LINES: readonly string[] = [
  "j / k or ↑ / ↓   move",
  "Enter            open the task",
  // Keys that do the same thing here share one line ("n, c" for new task; "g then h, g then t" for the task list).
  // Legacy `c` ("accept the result") is retired in favor of global `c` = create (TUI `a` already accepts).
  ...[...GLOBAL_SHORTCUTS.filter(one => typeof one.tui === "string").reduce(
    (acts, one) => acts.set(one.tui as GlobalTuiShortcut, [...acts.get(one.tui as GlobalTuiShortcut) ?? [], keyWords(one.keys)]),
    new Map<GlobalTuiShortcut, string[]>(),
  )].map(([tui, keys]) => `${keys.join(", ").padEnd(15)}  ${TUI_SAYS[tui]}`),
  "s                stop the running attempt",
  "1–9              answer the task's question",
  "w                open in the browser",
  "Esc              back",
  "q                quit",
];
