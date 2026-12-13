/**
 * The per-browser accent from before themes: a colour saved in the person's `so-accent` cookie (six hex digits,
 * never in the database). Appearance now offers Accent: System or Theme; a saved cookie is still honoured.
 * The default is ink, set by hand in serve.ts (ink and near-white), not derived.
 *
 * Pure and shared: the server derives the tokens it prints for the cookie's colour.
 *
 * Each colour keeps its hue and gives up only lightness (and, when needed,
 * chroma to stay in sRGB) until it reads: in light, its text passes 4.5:1 on
 * its own soft wash; in dark, 6:1 on the dark paper.
 */

type AccentTokens = { signal: string; hover: string; on: string; soft: string; selection: string };

export const DEFAULT_ACCENT = "#171717";
const PAPER_LIGHT = "#ffffff", FRAME_LIGHT = "#efefef", PAPER_DARK = "#161616", INK_DARK = "#0a0a0a";


// --- colour arithmetic (sRGB ⇄ OKLab), enough to move lightness honestly ---
type Rgb = [number, number, number];
const toRgb = (hex: string): Rgb => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;
const toHex = (rgb: Rgb) => `#${rgb.map(c => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, "0")).join("")}`;
const lin = (c: number) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const gam = (c: number) => c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
function toOklch(hex: string): [number, number, number] {
  const [r, g, b] = toRgb(hex).map(lin) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return [L, Math.hypot(A, B), (Math.atan2(B, A) * 180 / Math.PI + 360) % 360];
}
function fromOklch(L: number, C: number, H: number): Rgb | null {
  const A = C * Math.cos(H * Math.PI / 180), B = C * Math.sin(H * Math.PI / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
  const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  return rgb.every(c => c >= -0.0001 && c <= 1.0001) ? rgb.map(gam) as Rgb : null;
}
/** The colour at lightness L with its hue kept, giving up chroma only to stay in sRGB. */
function atLightness(L: number, C: number, H: number): string {
  for (let c = C; c >= 0; c -= 0.002) { const rgb = fromOklch(L, c, H); if (rgb !== null) return toHex(rgb); }
  return toHex(fromOklch(L, 0, H) ?? [L, L, L]);
}
const luminance = (hex: string) => { const [r, g, b] = toRgb(hex).map(lin) as Rgb; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
const mix = (a: string, b: string, weight: number) => { const [p, q] = [toRgb(a), toRgb(b)]; return toHex(p.map((c, i) => c * weight + q[i]! * (1 - weight)) as Rgb); };

/** "#rrggbb" from "#rgb", "rgb", "#rrggbb" or "rrggbb" (any case); null otherwise. */
export function normalHex(raw: string): string | null {
  const value = raw.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{6}$/.test(value)) return `#${value}`;
  if (/^[0-9a-f]{3}$/.test(value)) return `#${[...value].map(c => c + c).join("")}`;
  return null;
}

/** The readable tokens a colour resolves to, light and dark. */
function accentTokens(hex: string): { light: AccentTokens; dark: AccentTokens } {
  const [L0, C, H] = toOklch(hex);
  let light = hex;
  const readsLight = (one: string) => contrast(one, mix(one, PAPER_LIGHT, 0.12)) >= 4.5 && contrast(one, FRAME_LIGHT) >= 3;
  for (let L = L0; !readsLight(light) && L > 0.02; L -= 0.005) light = atLightness(L, C, H);
  let dark = hex;
  const readsDark = (one: string) => contrast(one, PAPER_DARK) >= 6 && contrast(one, mix(one, PAPER_DARK, 0.13)) >= 4.5;
  for (let L = L0; !readsDark(dark) && L < 0.99; L += 0.005) dark = atLightness(L, C, H);
  const [Ll] = toOklch(light), [Ld] = toOklch(dark);
  return {
    light: { signal: light, hover: atLightness(Math.max(0.02, Ll - 0.06), C, H), on: contrast(light, "#ffffff") >= 4.5 ? "#ffffff" : INK_DARK,
      soft: mix(light, PAPER_LIGHT, 0.12), selection: mix(light, PAPER_LIGHT, 0.24) },
    dark: { signal: dark, hover: atLightness(Math.min(0.99, Ld + 0.06), C, H), on: contrast(dark, INK_DARK) >= 4.5 ? INK_DARK : "#ffffff",
      soft: mix(dark, PAPER_DARK, 0.13), selection: mix(dark, PAPER_DARK, 0.32) },
  };
}

/** The person's chosen colour from their own cookie ("#rrggbb"); null is chart magenta. */
export function pinnedAccent(cookieHeader: string | undefined): string | null {
  const value = /(?:^|;\s*)so-accent=([0-9a-f]{6})(?:;|$)/.exec(cookieHeader ?? "")?.[1];
  return value === undefined || `#${value}` === DEFAULT_ACCENT ? null : `#${value}`;
}

/** The token overrides for a chosen colour, light and dark, for the page head. */
export function accentStyle(hex: string): string {
  const { light, dark } = accentTokens(hex);
  const block = (t: AccentTokens) => `--so-signal:${t.signal};--so-signal-hover:${t.hover};--so-on-signal:${t.on};--so-signal-soft:${t.soft};--so-accent:${t.signal};--so-accent-hover:${t.hover};--so-on-accent:${t.on};--so-accent-text:${t.signal};--so-selection:${t.selection}`;
  return `:root{${block(light)}}@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${block(dark)}}}:root[data-theme="dark"]{${block(dark)}}`;
}
