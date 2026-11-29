import { fullWhen, shortWhen } from "../../when-html.js";
import { renderNow, renderZone } from "../render-env.js";

/** "16:39" today, "Yesterday 16:39", else "Sep 28", in the viewer's zone: the one formatter every time on every
 * surface goes through (when-html.ts); the exact minute in the title (`whenTitle`). Its own module: the shell reads it
 * without loading the task view, which is a chunk of its own (lazy-views.tsx). */
export function threadWhen(iso: string, now = renderNow()): string {
  return Number.isNaN(new Date(iso).getTime()) ? "" : shortWhen(iso, now, renderZone());
}
export const whenTitle = (iso: string): string => fullWhen(iso, renderZone());
