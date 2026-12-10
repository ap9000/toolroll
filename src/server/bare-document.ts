/**
 * Chromeless bare document helpers (`bareDocument`, `bareOutPage`, `bareInlineDocument`,
 * `focusDocument`, theme/accent helpers, `BRAND_HTML`, `DESIGN_CONTRACT`) extracted from
 * `src/server/chrome.ts`, backed by `WORKSPACE_STYLE` (`src/browser-shell.ts`) without
 * `console.css` or `shell()`.
 */
import { accentStyle } from "../accent-colors.js";
import { WORKSPACE_STYLE } from "../browser-shell.js";
import { attributes, html, joinHtml, scriptElement, styleElement, type Html, type HtmlValue } from "../html.js";
import { requestContext } from "./request-context.js";

/** The brand, as the workspace sidebar shows it. */
const BRAND_HTML = html`<span class="so-brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>Toolroll`;

/** The design contract every page carries (impeccable direction, 2026-09-27). */
const DESIGN_CONTRACT = html`<!-- THESIS: a control plane that stays quiet until a person is needed; it refuses the dashboard default of coloured status everywhere and an accent on every button.
OWN-WORLD: a neutral grey frame with paper sheets inset into it (Arc, Linear), Geist for words and Geist Mono for machine facts, ink for every act a person can take, one chart magenta only for what waits on a person plus focus and selection; hairlines and one soft sheet shadow, no glass, no gradients.
STORY: glance, see the accent count, open the one thing that needs you, act with the one accent verb, leave.
FIRST VIEWPORT: sidebar on the frame (accent mark, ink New task, the current page as a raised pill, the accent needs-you count); the main sheet with a 52px header over compact 13px rows; the Crew sheet beside it.
FORM: the Raycast and Arc canon, user-pinned; seed 9c849086.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, and DESIGN.md -->`;

/** The person's pinned theme from their own cookie; null follows the device. */
export function pinnedTheme(cookieHeader: string | undefined): "light" | "dark" | null {
  const value = /(?:^|;\s*)so-theme=(light|dark)(?:;|$)/.exec(cookieHeader ?? "")?.[1];
  return value === "light" || value === "dark" ? value : null;
}

/** Per-browser opt-in for "Swipe to decide" deck mode (Settings → Appearance). Off by default. */
export function pinnedSwipeDecide(cookieHeader: string | undefined): boolean {
  return /(?:^|;\s*)so-swipe-decide=1(?:;|$)/.test(cookieHeader ?? "");
}

function themeAttribute(): Html {
  return attributes({ "data-theme": requestContext.getStore()?.theme ?? null });
}

/** A chosen accent (Settings → Appearance) re-pigments the signal tokens only, after the shared stylesheet. */
function accentHead(): Html {
  const accent = requestContext.getStore()?.accent ?? null;
  return accent === null ? html`` : styleElement(accentStyle(accent), { "data-accent": accent });
}

export type BareDocumentOptions = {
  title: string;
  body: HtmlValue;
  refreshSeconds?: number;
  live?: { nonce: string; script: string; fallbackRefresh?: boolean };
};

/**
 * Chromeless document using `WORKSPACE_STYLE` (design tokens + revamp kit + standalone CSS)
 * instead of the legacy `console.css` shell.
 */
export function bareDocument(options: BareDocumentOptions): Html {
  const head = joinHtml(
    [
      html`<!doctype html>`,
      html`<html lang="en"${themeAttribute()}><head><meta charset="utf-8">`,
      html`<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`,
      ...(requestContext.getStore()?.theme
        ? [html`<meta name="theme-color" content="${requestContext.getStore()?.theme === "dark" ? "#0b0b0b" : "#efefef"}">`]
        : [
            html`<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0b0b">`,
            html`<meta name="theme-color" media="(prefers-color-scheme: light)" content="#efefef">`,
          ]),
      html`<meta name="mobile-web-app-capable" content="yes">`,
      html`<meta name="apple-mobile-web-app-capable" content="yes">`,
      html`<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">`,
      html`<link rel="icon" href="/icon.svg" type="image/svg+xml">`,
      ...(options.refreshSeconds === undefined ? [] : [html`<meta http-equiv="refresh" content="${Math.max(5, Math.floor(options.refreshSeconds))}">`]),
      ...(options.live?.fallbackRefresh !== true ? [] : [html`<noscript><meta http-equiv="refresh" content="30"><style>@view-transition { navigation: none; }</style></noscript>`]),
      html`<title>${options.title}</title><link rel="stylesheet" href="${WORKSPACE_STYLE.path}">${accentHead()}</head><body>${DESIGN_CONTRACT}`,
    ],
    "\n",
  );
  const tail = options.live === undefined ? html`</body></html>` : html`${scriptElement(options.live.script, { nonce: options.live.nonce })}</body></html>`;
  return joinHtml([head, html`<main>`, options.body, html`</main>`, tail], "\n");
}

function outPage(options: { brand: Html; brandHref?: string; title: string; sub?: HtmlValue; note?: HtmlValue; body?: HtmlValue; foot?: HtmlValue }): Html {
  return html`<div class="k-out"><div class="k-out-c"><a class="k-out-brand" href="${options.brandHref ?? "/"}">${options.brand}</a>\
<h1>${options.title}</h1>${options.note ? html`<p class="k-out-note" role="status">${options.note}</p>` : ""}${options.sub ? html`<p class="k-out-sub">${options.sub}</p>` : ""}${options.body ?? ""}</div>\
${options.foot ? html`<p class="k-out-f">${options.foot}</p>` : ""}</div>`;
}

/** Convenience wrapper for chromeless out-of-shell pages inside `bareDocument`. */
export function bareOutPage(
  title: string,
  options: { brand?: Html; brandHref?: string; title: string; sub?: HtmlValue; note?: HtmlValue; body?: HtmlValue; foot?: HtmlValue },
): Html {
  return bareDocument({
    title,
    body: outPage({
      brand: options.brand ?? BRAND_HTML,
      ...(options.brandHref === undefined ? {} : { brandHref: options.brandHref }),
      title: options.title,
      ...(options.sub === undefined ? {} : { sub: options.sub }),
      ...(options.note === undefined ? {} : { note: options.note }),
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(options.foot === undefined ? {} : { foot: options.foot }),
    }),
  });
}

/**
 * Self-contained inline-styled HTML document (`style-src 'unsafe-inline'` under strict `default-src 'none'`).
 * Ends cleanly with `</body></html>` so `KEY_FILL_SCRIPT` injection matches `/<\/body><\/html>$/`.
 */
export function bareInlineDocument(options: { title: string; style: string; body: HtmlValue; noindex?: boolean }): Html {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">${options.noindex === true ? html`<meta name="robots" content="noindex">` : ""}<title>${options.title}</title>${styleElement(options.style)}</head><body><main>${options.body}</main></body></html>`;
}

/** A page on its own, in the workspace's look but with no script: the brand, then the page. */
export function focusDocument(title: string, body: Html, live?: { nonce: string; script: string }): Html {
  return bareDocument({
    title,
    body: html`<div class="focus-page"><a class="so-wordmark focus-brand" href="/chat">${BRAND_HTML}</a>${body}</div>`,
    ...(live === undefined ? {} : { live }),
  });
}
