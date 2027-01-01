import { paletteCSS, previews } from "./design/palettes.js";
import type { Store } from "./store.js";

export type Appearance = {
  theme: string;
  scheme: "auto" | "light" | "dark";
  interface: "glass" | "classic";
  /** Auto follows the palette. System is an explicit pin across theme changes. */
  accent: "auto" | "system" | "ink" | "theme";
};
export type Gallery = { value: Appearance; choices: typeof previews; deferred?: boolean };
export const defaults: Appearance = { theme: "system", scheme: "auto", interface: "glass", accent: "auto" };
export const gallery = (value = defaults, deferred = false): Gallery => ({ value, choices: previews, deferred });

export function parseAppearance(raw: Record<string, unknown>): Appearance | null {
  const { theme, scheme, interface: style, accent } = raw;
  if (typeof theme !== "string" || !Object.hasOwn(paletteCSS, theme)
    || (scheme !== "auto" && scheme !== "light" && scheme !== "dark")
    || (style !== "glass" && style !== "classic")
    || (accent !== "auto" && accent !== "system" && accent !== (theme === "system" ? "ink" : "theme"))) return null;
  return { theme, scheme, interface: style, accent: accent as Appearance["accent"] };
}

const RETIRED_THEMES: Record<string, string> = {
  "apricot-press": "flexoki",
  "orchard-blush": "rose-pine",
};

export function savedAppearance(store: Store, actor: string): Appearance | null {
  const row = store.handle.prepare("SELECT theme, scheme, interface, accent FROM appearance_preference WHERE account=?").get(actor);
  if (!row) return null;
  const rawTheme = row["theme"];
  const migrated = typeof rawTheme === "string" && Object.hasOwn(RETIRED_THEMES, rawTheme)
    ? { ...row, theme: RETIRED_THEMES[rawTheme] }
    : row;
  return parseAppearance(migrated) ?? parseAppearance({ ...row, theme: "system", accent: "auto" }) ?? defaults;
}

// Called only inside the actor's write transaction. A stale device importing local settings never wins over a save.
export function writeAppearance(store: Store, actor: string, value: Appearance, migrate: boolean): Appearance {
  if (migrate) {
    const saved = savedAppearance(store, actor);
    if (saved) return saved;
  }
  store.handle.prepare(`INSERT INTO appearance_preference(account,theme,scheme,interface,accent) VALUES(?,?,?,?,?)
    ON CONFLICT(account) DO UPDATE SET theme=excluded.theme, scheme=excluded.scheme,
    interface=excluded.interface, accent=excluded.accent`).run(actor, value.theme, value.scheme, value.interface, value.accent);
  return value;
}
