import { lazy, Suspense, useEffect, useState } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { OPEN_SEARCH_EVENT, ShellOverlay } from "./shell.js";

type PanelProps = { trigger: HTMLElement | null; onClose: () => void };

function unavailable(title: string, href: string) {
  return function Fallback({ trigger, onClose }: PanelProps) {
    return <ShellOverlay className="k-sheet" label={title} trigger={trigger} onClose={onClose}>
      <div className="k-sheet-h"><a className="k-link" href={href}>Open {title}</a>
        <button type="button" className="k-btn k-btn-ghost" data-k-close="">Close</button></div>
    </ShellOverlay>;
  };
}

const SearchPanel = lazy(() => import("./views/search-view.js").then(({ SearchPanel }) => ({ default: SearchPanel }))
  .catch(() => ({ default: unavailable("Search", "/search") })));
const Terminals = lazy(() => import("./terminal-drawer.js").catch(() => ({ default: unavailable("Terminals", "/term") })));

/** The ⌘K panel. Opens on ⌘K / Ctrl+K and on the rail's or the phone header's Search. */
export function SearchMenu({ workspace }: { workspace: BrowserWorkspace }) {
  const [trigger, setTrigger] = useState<HTMLElement | null | false>(false);
  const [drawer, setDrawer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (workspace.sensitive) return;
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "k") return;
      if (document.querySelector('[aria-modal=true]:not(.so-cmdk),dialog[open],.kbd-help:not([hidden])')) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable=false]), [role="textbox"]') && !event.target.closest(".so-cmdk")) return;
      event.preventDefault();
      setTrigger(open => open === false ? (document.activeElement instanceof HTMLElement ? document.activeElement : null) : false);
    };
    const opened = (event: Event) => {
      // The search page is already open: its own box takes the words.
      if (window.location.pathname === "/search") { document.getElementById("search-page-q")?.focus(); return; }
      setTrigger((event as CustomEvent<HTMLElement | null>).detail ?? null);
    };
    const terminals = () => setDrawer(document.activeElement as HTMLElement);
    window.addEventListener("so:terminals", terminals);
    window.addEventListener("keydown", keys);
    window.addEventListener(OPEN_SEARCH_EVENT, opened);
    return () => { window.removeEventListener("so:terminals", terminals); window.removeEventListener("keydown", keys); window.removeEventListener(OPEN_SEARCH_EVENT, opened); };
  }, [workspace.sensitive]);
  if (workspace.sensitive) return null;
  if (drawer) return <Suspense fallback={null}><Terminals trigger={drawer} onClose={() => setDrawer(null)} /></Suspense>;
  if (trigger === false) return null;
  return <Suspense fallback={null}><SearchPanel workspace={workspace} trigger={trigger} onClose={() => setTrigger(false)} /></Suspense>;
}
