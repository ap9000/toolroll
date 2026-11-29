/** Server-rendered fragments inside the React workspace. Native forms keep
 * their exact markup, nonces and page scripts; React only places them. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert } from "./ui/index.js";
import { localizeTimes } from "../when-html.js";
import { renderPinned, whenHydrated } from "./render-env.js";

let renderNoticeQueued = false;
export function notifyWorkspaceRendered() {
  // Over a page the server drew, said once all of it has hydrated: what listens rewrites its markup (render-env.ts).
  if (renderPinned()) { whenHydrated(notifyWorkspaceRendered); return; }
  if (renderNoticeQueued) return;
  renderNoticeQueued = true;
  // Native controls initialize only after the entire React commit has placed
  // every guarded fragment, including the selected result, in the document.
  queueMicrotask(() => {
    renderNoticeQueued = false;
    // Every time on the page in the viewer's own zone, by the one formatter (when-html.ts).
    localizeTimes(document);
    window.dispatchEvent(new CustomEvent("standing-orders:workspace-rendered"));
  });
}

/** An approval form: the console's ceremony (approve-form) or the revamp kit's (k-approve, server/kit.ts approveForm). */
const APPROVAL_FORM = "form.approve-form, form.k-approve";
const APPROVAL_SUBMITS = ["form.approve-form", "form.k-approve"].flatMap(form => [`${form} button[type="submit"]`, `${form} input[type="submit"]`]).join(", ");

export function regionIsEditing(region: HTMLElement): boolean {
  return region.contains(document.activeElement) && document.activeElement?.matches("input, textarea, select, [contenteditable=true]") === true
    || region.querySelector(`${APPROVAL_FORM}, details[open] form`) !== null;
}

/** The first markup is in place: focus what asks for it (markup set at mount never autofocuses, and a parsed
 * document's autofocus may have run before the page was ready; a failed Connect's alert), then say the page is drawn. */
function placed(node: HTMLElement): void {
  const asked = node.querySelector<HTMLElement>("[autofocus]");
  if (asked !== null && (document.activeElement === null || document.activeElement === document.body)) asked.focus();
  notifyWorkspaceRendered();
}

/** Native forms own their exact nonces and feedback. React never recreates a
 * result for the same run, nor overwrites a form being edited during a read. */
export function GuardedHtml({ html, immutable = false, className = "" }: { html: string; immutable?: boolean; className?: string }) {
  const region = useRef<HTMLDivElement>(null);
  const installed = useRef<string | null>(null);
  const dirty = useRef(false);
  const [revision, setRevision] = useState(0);
  const [staleApproval, setStaleApproval] = useState(false);
  const [deferred, setDeferred] = useState(false);
  // The first markup is React's to place (the server draws it into the document, a fresh render sets it at mount);
  // every later one is placed below by hand, so React never replaces a region over a form being edited.
  const [first] = useState(html);

  useEffect(() => {
    const node = region.current;
    const toggled = () => setRevision(value => value + 1);
    node?.addEventListener("toggle", toggled, true);
    return () => node?.removeEventListener("toggle", toggled, true);
  }, []);

  useLayoutEffect(() => {
    const node = region.current;
    if (!node) return;
    if (installed.current === null) {
      installed.current = first;
      if (first === html) { placed(node); return; }
    }
    if (installed.current === html || immutable) return;
    if (installed.current !== null && (dirty.current || regionIsEditing(node))) {
      const approval = node.querySelector<HTMLElement>("[data-approval]");
      const next = new DOMParser().parseFromString(html, "text/html").querySelector<HTMLElement>("[data-approval]");
      const changed = !!node.querySelector(APPROVAL_FORM) && approval?.dataset.approval !== next?.dataset.approval;
      if (changed) {
        setStaleApproval(true);
        node.querySelectorAll<HTMLButtonElement>(APPROVAL_SUBMITS).forEach(button => { button.disabled = true; });
      } else if (!node.querySelector(APPROVAL_FORM)) setDeferred(true);
      return;
    }
    node.innerHTML = html;
    installed.current = html;
    setDeferred(false);
    notifyWorkspaceRendered();
  }, [html, immutable, revision]);

  return <div className={`so-native-region ${className}`} data-workspace-native>
    {staleApproval && <Alert tone="error">The plan changed. <a href={window.location.href}>Review the current plan</a> before approving.</Alert>}
    {deferred && <p className="so-deferred" role="status">Updates are available. Your form is preserved. <a href={window.location.href}>Reload</a></p>}
    <div ref={region} onInput={() => { dirty.current = true; }} onChange={() => { dirty.current = true; }}
      onBlur={() => setRevision(value => value + 1)} dangerouslySetInnerHTML={{ __html: first }} />
  </div>;
}

