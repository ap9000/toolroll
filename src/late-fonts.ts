/**
 * The typefaces (DESIGN.md "Signal": Geist for words, Geist Mono for machine facts), and how a phone's first visit gets
 * them without waiting on them. Geist's weights are over 100 KB, which would share the line with the scripts a page
 * needs before it answers a tap. A page the server drew starts in the system face when this browser has not fetched the
 * typefaces before: its head script (browser-shell.ts) marks the document `data-font-wait` before the first style is
 * computed, unless the `so-fonts` cookie says the files are in its cache, and the sheet points the font tokens at the
 * system face while the mark is there.
 *
 * Once the app has hydrated the page it fetches the typefaces in the background (browser/late-fonts.ts) without
 * putting them on screen: a swap under the reader's eyes would move the text (layout shift). They go on screen with the
 * next page, shown in place or loaded (the cookie then says they are cached, so it paints in Geist from its first
 * frame), or when the tab is hidden. The typefaces are cached for a year (pages-assets.ts), and so is the cookie: this
 * happens once per browser, never once per release, since their addresses don't change with the bundles'.
 *
 * Wherever a swap can still happen on screen (a page without the head script, a cache that dropped the files the cookie
 * vouches for), the text first drawn stands in a metric-compatible fallback: a local face sized and spaced to Geist's
 * own advance, ascent, descent and line gap (measured in Chromium against the files fonts.ts pins), so the swap moves
 * nothing.
 */

/** The mark on <html> while the system face stands in. */
export const FONT_WAIT_ATTRIBUTE = "data-font-wait";
/** Set once the typefaces have arrived: this browser holds them, for as long as their cache lifetime. */
export const FONTS_COOKIE = "so-fonts";
/** The typefaces' own cache lifetime (pages-assets.ts), so the cookie never outlives the files it vouches for. */
export const FONTS_CACHED_SECONDS = 31_536_000;

/** The head script's part (browser-shell.ts): mark the document before its first style unless the typefaces are cached.
 * A page the app never hydrates keeps the system face: it reads the same, only in another typeface. */
export const FONT_WAIT_SCRIPT = `if(!/(?:^|;\\s*)${FONTS_COOKIE}=1(?:;|$)/.test(document.cookie))document.documentElement.setAttribute('${FONT_WAIT_ATTRIBUTE}','');`;

const face = (family: string, file: string, weight: number) =>
  `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url("/fonts/${file}-${weight}.woff2") format("woff2")}`;
/**
 * The faces, first in the workspace's sheet (browser-shell.ts WORKSPACE_STYLE), with their metric-compatible fallbacks
 * (named second in the font tokens, src/design/tokens.css), the older names for the tokens, and the system face while
 * the first visit waits.
 * Fallbacks: Geist's advance is 103.81% of Arial's over running English text, its ascent 0.92em, descent 0.22em and line
 * gap 0.10em; Geist Mono's advance is 99.65% of Menlo's (Courier New's within 0.3%), ascent 1.01em, descent 0.29em, no
 * gap. The overrides are divided by the size adjustment, which scales them too.
 */
export const FONT_FACES_CSS = [400, 500, 600].flatMap(weight => [face("Geist", "geist-sans", weight), face("Geist Mono", "geist-mono", weight)]).join("")
  + '@font-face{font-family:"Geist Fallback";src:local("Arial"),local("ArialMT");size-adjust:103.81%;ascent-override:88.62%;descent-override:21.19%;line-gap-override:9.63%}'
  + '@font-face{font-family:"Geist Mono Fallback";src:local("Menlo"),local("Menlo-Regular"),local("Courier New"),local("CourierNewPSMT");size-adjust:99.65%;ascent-override:101.35%;descent-override:29.1%;line-gap-override:0%}'
  // The kit's and Tailwind's own names for the two faces (Tailwind's theme layer names system faces; this, unlayered,
  // wins over it): every rule that says font-sans or font-mono draws in Geist too.
  + ':root{--font-sans:var(--so-font-sans);--font-mono:var(--so-font-mono)}'
  + `html[${FONT_WAIT_ATTRIBUTE}]{--so-font-sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--so-font-mono:ui-monospace,"SF Mono","SFMono-Regular","Menlo","Consolas",monospace}`;
