/** Which split views a page shows (scripts/browser-build.mjs `lazy`): the server preloads their chunks with the page
 * (browser-shell.ts), and the app waits for them before it draws it (browser/lazy-views.tsx). One list for both. */
import type { BrowserWorkspace } from "./browser-workspace.js";

export const LAZY_PARTS = ["flow", "result", "agents-live"] as const;
export type LazyPart = (typeof LAZY_PARTS)[number];

export function lazyPartsOf(page: Pick<BrowserWorkspace, "view">): LazyPart[] {
  const view = page.view;
  if (view == null) return [];
  if (view.kind === "flow") return ["flow"];
  // A task page shows its result (the Result tab, and the Ready box's act), so it takes the result view too.
  if (view.kind === "result" || view.kind === "task") return ["result"];
  if (view.kind === "agents" && view.live === true) return ["agents-live"];
  return [];
}
