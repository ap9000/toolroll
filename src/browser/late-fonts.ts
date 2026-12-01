/** The typefaces after a first visit's hydration (src/late-fonts.ts says why they wait, and why they go on screen only
 * with the next page). */
import { FONT_WAIT_ATTRIBUTE, FONTS_CACHED_SECONDS, FONTS_COOKIE } from "../late-fonts.js";

/** The faces the console's pages draw with (late-fonts.ts FONT_FACES_CSS): fetched together, ahead of their use. */
const FACES = ["400 1em Geist", "500 1em Geist", "600 1em Geist", '400 1em "Geist Mono"', '500 1em "Geist Mono"', '600 1em "Geist Mono"'];
let fetched = false;
const cached = () => document.cookie.split(/;\s*/).includes(`${FONTS_COOKIE}=1`);

/** After hydration: fetch the typefaces this first visit held back, without putting them on screen. Idempotent. */
export function fetchLateFonts(): void {
  const root = document.documentElement;
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!root.hasAttribute(FONT_WAIT_ATTRIBUTE) || fetched) return;
  fetched = true;
  if (fonts === undefined) { root.removeAttribute(FONT_WAIT_ATTRIBUTE); return; }
  void Promise.all(FACES.map(one => fonts.load(one))).then(() => {
    rememberFonts();
    // Nobody is looking: swap now, so a return to the tab finds Geist.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") showLateFonts(); });
  }, () => { /* Not this time: the page keeps the system face, and the next one asks again. */ });
}

/** The next page is going on screen (shown in place): it draws in Geist from its first frame when the typefaces are in. */
export function showLateFonts(): void {
  if (cached()) document.documentElement.removeAttribute(FONT_WAIT_ATTRIBUTE);
}

function rememberFonts(): void {
  try {
    if (cached()) return;
    document.cookie = `${FONTS_COOKIE}=1; Path=/; Max-Age=${FONTS_CACHED_SECONDS}; SameSite=Strict${window.location.protocol === "https:" ? "; Secure" : ""}`;
  } catch { /* Cookies off: each page paints in the system face; the typefaces stay cached for the next one to read. */ }
}
