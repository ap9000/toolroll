/** Enhancements for the hydrated document. The server includes the initial icons. */
import { useEffect, useRef } from "react";
import type { BrowserWorkspace, BrowserProjectState } from "../browser-workspace.js";
import { followAppearance } from "./appearance.js";
import { installShortcuts } from "./shortcuts.js";
import { createChime } from "./chime.js";
export { completeKitSprite } from "./complete-sprite.js";
export { installLazyDiffs } from "./lazy-diff.js";
export * as prefetch from "./prefetch.js";

function createTabChime() {
  // What this tab shows: a task's page, or one agent opened on the Agents board.
  return createChime(undefined, () => {
    const at = new URL(window.location.href);
    const task = at.pathname.startsWith("/t/") ? decodeURIComponent(at.pathname.slice(3).split("/")[0] ?? "") || null : null;
    const run = at.pathname === "/agents" && /^[1-9][0-9]{0,9}$/.test(at.searchParams.get("run") ?? "") ? Number(at.searchParams.get("run")) : null;
    return { visible: document.visibilityState === "visible", task, run };
  });
}

export function Preferences({ user, csrf, states }: Pick<BrowserWorkspace, "user" | "csrf"> & { states: BrowserProjectState[] | null }) {
  const chime = useRef<ReturnType<typeof createChime> | null>(null);
  useEffect(() => {
    const stopFollowing = followAppearance(csrf);
    const removeShortcuts = installShortcuts(user);
    return () => { stopFollowing?.(); removeShortcuts(); };
  }, [user, csrf]);
  useEffect(() => {
    chime.current = createTabChime();
    return () => { chime.current?.close(); chime.current = null; };
  }, []);
  useEffect(() => { if (states) chime.current?.see(states); }, [states]);
  return null;
}
