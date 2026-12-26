/**
 * The Settings pages' own behaviour, run by the app (docs/plans/task-page-in-app.md §1, applied to Settings), so the
 * overview and the models page change in place like the other Settings pages.
 *
 * `hub-anchor` is the app's version of HUB_ANCHOR_SCRIPT (settings-groups-ui.ts): an old address that names a section
 * by its anchor on the overview (`/settings#providers`) goes on to that section's own page, from the same table
 * (settings-anchors.ts), replacing the address as the script does.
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
