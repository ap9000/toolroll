/** One keymap for the console and the terminal UI (docs/plans/plain-toolroll.md P1.7, Roadmap plan §6).
 * A shortcut only ever presses a control the page already rendered or triggers a Roadmap view action — the same
 * action a person's click makes, so any password field or confirm it opens still appears; with no such control on the
 * page the key does nothing. Shortcuts sleep in text fields, with unbound modifiers, during IME composition, and while
 * the shortcuts list or a modal dialog is open. Navigation keys go to a page and post nothing. */
import { GLOBAL_SHORTCUTS, ROADMAP_KEY_EVENT, type RoadmapShortcutAction, type Shortcut } from "./keymap-global.js";
import { ROADMAP_SHORTCUTS } from "./keymap-roadmap.js";

export { GLOBAL_SHORTCUTS, ROADMAP_KEY_EVENT, ROADMAP_SHORTCUTS, type RoadmapShortcutAction, type Shortcut };

export const SHORTCUTS: readonly Shortcut[] = [...GLOBAL_SHORTCUTS, ...ROADMAP_SHORTCUTS];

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
