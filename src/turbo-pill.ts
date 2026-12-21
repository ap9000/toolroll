/**
 * The Manual / Turbo pill (RM-TURBO-MODE), drawn by the server beside the workspace root rather than inside the React
 * app: the browser bundle every page loads has only a few bytes left under its committed ceiling, so the pill is plain
 * HTML that works without script. On a desktop it sits at the right of the header; on a phone, in the top bar.
 * Password pages (sensitive) never show it.
 *
 * The closed pill costs two elements. Opening it shows the one action that fits the mode (Turn Turbo on, with the
 * password, or one-tap Pause Turbo), the saved criteria in one line, and a link to the Auto-approved feed under the
 * Swipe to decide deck, where criteria are edited too.
 */
import { html, postForm, type Html } from "./html.js";
import { projectName } from "./project.js";
import type { Store } from "./store.js";
import { TURBO_SURFACE_LABELS, turboCriteria, turboMode } from "./turbo-mode.js";

const tap = "min-height:44px;min-width:44px";

export function turboPillMarkup(store: Store, input: { back: string; canChange: boolean }): Html {
  const turbo = turboMode(store) === "turbo";
  const criteria = turboCriteria(store);
  const style = turbo ? "border:2px solid #b45309;background:#f59e0b;color:#1c1917" : "border:1px solid #8888;background:Canvas;color:CanvasText";
  const action = !input.canChange ? "" : turbo
    ? postForm("/engine/turbo", html`<button style="${tap}" data-turbo-pause>Pause Turbo</button>`, { hidden: { back: input.back, op: "pause" } })
    : postForm("/engine/turbo", html`<input type="password" name="password" autocomplete="current-password" aria-label="Your Toolroll password" placeholder="Password" style="${tap}"><button style="${tap}" data-turbo-on>Turn Turbo on</button>`, { hidden: { back: input.back, op: "on" } });
  return html`<style>.so-turbo{position:fixed;z-index:30;top:4px;right:12px}.so-turbo>summary{list-style:none;display:inline-flex;align-items:center;padding:0 10px;border-radius:999px;font-weight:700;font-size:12px;cursor:pointer;${tap}}.so-turbo>summary::-webkit-details-marker{display:none}.so-turbo>div{position:absolute;right:0;top:48px;width:min(360px,calc(100vw - 24px));background:Canvas;color:CanvasText;border:1px solid #8888;border-radius:12px;padding:12px}@media (max-width:760px){.so-turbo{top:4px;right:52px}}</style><details class="so-turbo" data-turbo-pill="${turbo ? "turbo" : "manual"}"><summary aria-label="${turbo ? "Turbo Mode is on" : "Manual mode: you approve everything"}. Open Turbo Mode." style="${style}">${turbo ? "\u26a1 Turbo" : "Manual"}</summary><div><p>${turbo ? "\u26a1 Turbo Mode is on. Gate changes, AGENTS.md, auth and security files, force-pushes, pushes to main and spend-limit breaches always wait for you." : "Manual: you approve everything. Turning Turbo on takes your password."}</p>${action}<p>${criteria.length === 0 ? "No criteria yet, so nothing can be auto-approved." : `Criteria: ${criteria.map(one => `${projectName(one.repo)} · ${TURBO_SURFACE_LABELS[one.surface]} · ${one.label}`).join("; ")}`}</p><p><a href="/?view=deck">Auto-approved feed and criteria</a></p></div></details>`;
}
