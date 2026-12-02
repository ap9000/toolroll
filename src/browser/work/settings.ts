/**
 * The Settings pages' own behaviour, run by the app (docs/plans/task-page-in-app.md §1, applied to Settings), so the
 * overview and the models page change in place like the other Settings pages.
 *
 * `hub-anchor` is the app's version of HUB_ANCHOR_SCRIPT (settings-groups-ui.ts): an old address that names a section
 * by its anchor on the overview (`/settings#providers`) goes on to that section's own page, from the same table
 * (settings-anchors.ts), replacing the address as the script does.
 *
 * `model-filter` is the app's version of modelsScript (models-ui.ts): each role's model list gets its search box,
 * which narrows the list to the models that match while keeping the chosen one. Every listener ends with `signal`.
 */
import { HUB_ANCHORS } from "../../settings-anchors.js";
import { loadDocument } from "../navigate.js";

/** Where an old overview anchor leads, or null. */
export function hubAnchorTarget(hash: string): string | null {
  let name: string;
  try { name = decodeURIComponent(hash.replace(/^#/, "")); } catch { return null; }
  return Object.prototype.hasOwnProperty.call(HUB_ANCHORS, name) ? HUB_ANCHORS[name]! : null;
}

export function hubAnchorWork(signal: AbortSignal, load: (href: string) => void = href => loadDocument(href, true)): void {
  if (signal.aborted) return;
  const target = hubAnchorTarget(window.location.hash);
  if (target !== null) load(target);
}

/** One role form's search box: narrows its select's options to the matches, the chosen model always kept. */
function bindFilter(form: Element, signal: AbortSignal): void {
  const search = form.querySelector<HTMLInputElement>("[data-model-filter]"), select = form.querySelector("select");
  if (search === null || select === null) return;
  search.hidden = false;
  const groups = [...select.querySelectorAll("optgroup")].map(group => ({ group, options: [...group.children] as HTMLOptionElement[] }));
  search.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase(), chosen = select.value;
    for (const { group, options } of groups) {
      group.replaceChildren();
      for (const option of options) if (!query || option.value === chosen || `${option.textContent} ${option.value}`.toLowerCase().includes(query)) group.appendChild(option);
    }
    select.value = chosen;
  }, { signal });
}

export function modelFilterWork(signal: AbortSignal): void {
  if (signal.aborted) return;
  const bound = new WeakSet<Element>();
  const bindAll = (): void => {
    if (signal.aborted) return;
    for (const form of document.querySelectorAll(".models .role")) {
      if (bound.has(form)) continue;
      bound.add(form);
      bindFilter(form, signal);
    }
  };
  bindAll();
  // A re-read that redraws the page's markup draws new forms: they get their box too.
  window.addEventListener("standing-orders:workspace-rendered", bindAll, { signal });
}
