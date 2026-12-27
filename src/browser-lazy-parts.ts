/** Which split parts a page shows (scripts/browser-build.mjs `lazy`): the server preloads their chunks with the page
 * (browser-shell.ts), and the app waits for them before it draws it (browser/lazy-views.tsx). One list for both. */
import type { BrowserWorkspace } from "./browser-workspace.js";

export const LAZY_PARTS = ["views", "more-views", "search", "task", "whats-new", "settings", "general", "appearance", "flows", "pages", "flow", "result", "agents-live", "team-chat", "chat", "roadmap", "roadmap-item", "decide-deck", "for-you", "archive", "kit-gallery", "library", "library-item", "direct-chat"] as const;
export type LazyPart = (typeof LAZY_PARTS)[number];

/** The views each split part draws (views/bundle.ts, more-views.ts, task-view.tsx, settings-view.tsx, flows-extra-view.tsx, pages-bundle.ts); the Flows
 * canvas and a result are their own. */
const PART_OF = new Map<string, LazyPart>([
  ...["work", "tasks"].map(kind => [kind, "views"] as const),
  ["roadmap", "roadmap"],
  ["roadmap-item", "roadmap-item"],
  ["library", "library"], ["library-item", "library-item"],
  ["archive", "archive"],
  ["kit-gallery", "kit-gallery"],
  ["search", "search"],
  ...["projects", "agents"].map(kind => [kind, "more-views"] as const),
  ["task", "task"],
  ["whats-new", "whats-new"],
  // SettingsBrowserView
  ...["settings-home", "settings-area", "settings-spend", "settings-mode", "settings-mode-confirm",
    "settings-control", "settings-models", "settings-tools", "settings-project", "settings-project-picker",
    "settings-approval", "settings-updates", "settings-knowledge", "settings-learning", "settings-lead",
    "settings-chat-app", "settings-chat-approval", "settings-skills", "settings-phone", "settings-passkeys", "settings-sessions",
    "people", "caps"].map(kind => [kind, "settings"] as const),
  ...["flows-list", "flow-import", "new-flow", "gallery-use", "kit",
    "subagents", "subagent", "recipe-run", "recipe-editor", "recipe-preview"].map(kind => [kind, "flows"] as const),
  ...["ledger", "menu", "not-found", "notice-page", "refusal",
    "project-detail", "project-browse", "project-github", "project-pick", "project-outside-add",
    "code-map", "flaky-tests", "archive-tasks", "new-task", "fast-start", "import-task",
    "run", "decision", "evidence", "release-sheet", "task-resume", "queue-order", "task-land", "task-history-problem",
    "demo-chat", "chat-fallback", "action-review", "sweep", "welcome",
    "code-thread", "code-shipping", "code-notice",
    "direct-chat-ship"].map(kind => [kind, "pages"] as const),
  // Direct Chat's list and chat carry their own stylesheet (views/direct-chat.css), so they are a part of their own.
  ...["direct-chats-list", "direct-chat-detail"].map(kind => [kind, "direct-chat"] as const),
]);
// General and the open gallery each have a small entry sharing the same area renderer.
// First-run Customize likewise replaces the ordinary Welcome page.
export function appearanceOf(view: NonNullable<BrowserWorkspace["view"]>) {
  if (view.kind === "settings-area" && view.sections.some(section => section.gallery && !section.gallery.deferred)) return { area: view };
  if (view.kind === "welcome" && view.gallery != null) return { firstRun: view.gallery };
  return null;
}

/**
 * The parts a page the server drew is taken over without: their markup stays on screen as the server drew it, and their
 * code is asked for once the page is interactive (lazy-views.tsx DeferredPart), so the phone's first visit doesn't wait
 * on it. A page with a view (a task, a result) shows the Lead chat's code beside it: the docked chat, the task card,
 * and a thread's cards. The chat page itself, where the chat is the page, still loads it up front.
 */
export function deferredPartsOf(page: Parameters<typeof lazyPartsOf>[0]): LazyPart[] {
  return page.view != null && !page.team && lazyPartsOf(page).includes("chat") ? ["chat"] : [];
}

export function lazyPartsOf(page: Pick<BrowserWorkspace, "view" | "team"> & Partial<Pick<BrowserWorkspace, "conversation" | "firstRun" | "focus">> & { result?: unknown }): LazyPart[] {
  const parts: LazyPart[] = [];
  const view = page.view;
  if (view != null) {
    if (view.kind === "flow") parts.push("flow");
    else if (view.kind === "result") parts.push("result");
    else if (appearanceOf(view)) parts.push("appearance");
    else if (view.kind === "settings-area" && view.group === "general") parts.push("general");
    else if (PART_OF.has(view.kind)) parts.push(PART_OF.get(view.kind)!);
    // A task page (or run / history problem with a result tab) shows SelectedResult from the result chunk.
    if (view.kind === "task") parts.push("result");
    if (view.kind === "run" && view.selectedResult != null) parts.push("result");
    if (view.kind === "task-history-problem" && view.result != null) parts.push("result");
    if (view.kind === "agents" && view.live === true) parts.push("agents-live");
    if (view.kind === "work" && view.deck === true && view.swipeDecide === true) parts.push("decide-deck");
    if (view.kind === "work" && view.forYou?.groups.length) parts.push("for-you");
  }
  if (page.result != null && !parts.includes("result")) parts.push("result");
  if (page.team) parts.push("team-chat");
  // The lead chat, a conversation's cards, the first-run steps, the focused task's card (chat-parts.tsx):
  // only where they're drawn.
  if (page.conversation != null || page.firstRun != null || page.focus != null) parts.push("chat");
  return parts;
}
