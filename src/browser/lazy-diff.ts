/**
 * Changed files come as names until opened, except the first on a direct Changes link.
 * Opening one reads its lines from the run (`/r/<run>?fragment=diff-file&path=…`) and puts them in place.
 * A link to a line in a file not read yet (`#diff-file-<id>-L<n>`) opens that file, reads it, then shows the line.
 * The page script string has the same behaviour (result-review.ts LAZY_DIFF_SCRIPT); one test table holds both.
 *
 * Installed once per document (app.tsx), on the document: every page that shows a result in this document is covered,
 * however it arrived. The address read is the one the server drew, and only a run's own fragment is followed. A file
 * already read, or being read, is never read twice.
 */
import { useState } from "react";

/** Raw patches use the run's verified download, rendered as text only. */
export function useLazyPatch(href: string, initial: string | null) {
  const [text, setText] = useState(initial);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const toggle = async (open: boolean) => {
    if (!open || text !== null || status === "loading") return;
    setStatus("loading");
    try {
      const response = await fetch(href, { credentials: "same-origin", redirect: "error", cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      setText(await response.text());
    } catch { setStatus("error"); }
  };
  return { toggle, text, message: status === "idle" ? null : status === "loading" ? "Loading patch…" : "Couldn’t load the patch. Close and reopen to retry." };
}

const FRAGMENT = /^\/r\/[0-9]{1,15}\?fragment=diff-file&path=[^#]*$/;

function loadLazyDiff(file: HTMLDetailsElement, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<void> {
  const href = file.getAttribute("data-diff-lazy") ?? "";
  const body = file.querySelector<HTMLElement>("[data-diff-body]");
  if (!FRAGMENT.test(href) || body === null || file.hasAttribute("data-diff-loaded") || file.hasAttribute("data-diff-loading")) return Promise.resolve();
  file.setAttribute("data-diff-loading", "");
  return fetcher(href, { credentials: "same-origin", cache: "no-store", redirect: "manual" })
    .then(response => response.ok && response.type !== "opaqueredirect" ? response.text() : Promise.reject(new Error(String(response.status))))
    .then(text => {
      // Server markup, escaped where it was drawn: the same sink as the rest of the result.
      body.innerHTML = text;
      file.setAttribute("data-diff-loaded", "");
    }, () => {
      body.innerHTML = "";
      const said = document.createElement("p");
      said.className = "meta diff-lazy";
      said.textContent = "This file's changes didn't load. Close it and open it again to retry.";
      body.append(said);
    })
    .finally(() => file.removeAttribute("data-diff-loading"));
}

/** The file a link names (`#diff-file-<id>` or one of its lines), when that file is not read yet. */
function namedLazyFile(hash: string): { file: HTMLDetailsElement; target: string } | null {
  let target: string;
  try { target = decodeURIComponent(hash.replace(/^#/, "")); } catch { return null; }
  const id = /^(diff-file-[0-9a-f]{16})(?:-L[0-9]+)?$/.exec(target)?.[1];
  if (id === undefined) return null;
  const file = document.getElementById(id);
  return file instanceof HTMLDetailsElement && file.hasAttribute("data-diff-lazy") && !file.hasAttribute("data-diff-loaded") ? { file, target } : null;
}

export function installLazyDiffs(fetcher?: typeof fetch): () => void {
  const stop = new AbortController();
  // `toggle` does not bubble: listened for in the capture phase.
  document.addEventListener("toggle", event => {
    const file = event.target;
    if (file instanceof HTMLDetailsElement && file.open && file.hasAttribute("data-diff-lazy")) void loadLazyDiff(file, fetcher);
  }, { capture: true, signal: stop.signal });
  const follow = (): void => {
    const named = namedLazyFile(window.location.hash);
    if (named === null) return;
    named.file.open = true;
    void loadLazyDiff(named.file, fetcher).then(() => document.getElementById(named.target)?.scrollIntoView({ block: "start" }));
  };
  window.addEventListener("hashchange", follow, { signal: stop.signal });
  // A page drawn with such a link already in the address (a reload, a link from elsewhere, an in-place change).
  window.addEventListener("standing-orders:workspace-rendered", follow, { signal: stop.signal });
  follow();
  return () => stop.abort();
}
