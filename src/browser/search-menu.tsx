import { lazy, Suspense, useEffect, useState } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { bindingKey } from "./bindings.js";
import { OPEN_SEARCH_EVENT, ShellOverlay } from "./shell.js";

type PanelProps = { trigger: HTMLElement | null; onClose: () => void };

function unavailable(title: string, href: string) {
  return function Fallback() {
    return <div className="k-sheet-h"><a className="k-link" href={href}>Open {title}</a>
        <button type="button" className="k-btn k-btn-ghost" data-k-close="">Close</button></div>;
  };
}

const SearchPanel = lazy(() => import("./views/search-view.js").then(({ SearchPanel }) => ({ default: SearchPanel }))
  .catch(() => ({ default: unavailable("Search", "/search") })));
const TerminalLink = unavailable("Terminals", "/term");
const Terminals = lazy(() => import("./terminal-drawer.js").catch(() => ({
  default: ({ trigger, onClose }: PanelProps) => <ShellOverlay className="k-sheet" label="Terminals" trigger={trigger} onClose={onClose}>
    <TerminalLink />
  </ShellOverlay>,
})));

/** The ⌘K panel. Ctrl+K stays with the browser. Also opens from the rail's or the phone header's Search. */
export function SearchMenu({ workspace }: { workspace: BrowserWorkspace }) {
  const [trigger, setTrigger] = useState<HTMLElement | null | false>(false);
  const [drawer, setDrawer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (workspace.sensitive) return;
    const installed = window.matchMedia?.("(display-mode: standalone)").matches === true;
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || bindingKey(event, installed) !== "⌘K") return;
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
  const close = () => setTrigger(false);
  return <ShellOverlay className="so-cmdk" label="Search" trigger={trigger} onClose={close}>
    <Suspense fallback={<div className="so-cmdk-h">
      <span role="status">Loading search…</span>
      <button type="button" className="k-btn k-btn-ghost" data-k-close="">Close</button>
    </div>}>
      <SearchPanel workspace={workspace} onClose={close} />
    </Suspense>
  </ShellOverlay>;
}
