/** Which split parts a page shows (scripts/browser-build.mjs `lazy`): the server preloads their chunks with the page
 * (browser-shell.ts), and the app waits for them before it draws it (browser/lazy-views.tsx). One list for both.
 * A page without a rebuilt view (Settings, Chat, Spend) carries none of the views' code. */
import type { BrowserWorkspace } from "./browser-workspace.js";

export const LAZY_PARTS = ["views", "flow", "result", "agents-live", "team-chat"] as const;
export type LazyPart = (typeof LAZY_PARTS)[number];

/** The rebuilt views drawn from the views chunk (views/bundle.ts); the Flows canvas and a result are their own. */
const IN_VIEWS = new Set(["work", "tasks", "task", "projects", "agents", "search"]);
export function lazyPartsOf(page: Pick<BrowserWorkspace, "view" | "team">): LazyPart[] {
  const parts: LazyPart[] = [];
  const view = page.view;
  if (view != null) {
    if (view.kind === "flow") parts.push("flow");
    else if (view.kind === "result") parts.push("result");
    else if (IN_VIEWS.has(view.kind)) parts.push("views");
    // A task page shows its result (the Result tab, and the Ready box's act).
    if (view.kind === "task") parts.push("result");
    if (view.kind === "agents" && view.live === true) parts.push("agents-live");
  }
  if (page.team) parts.push("team-chat");
  return parts;
}
