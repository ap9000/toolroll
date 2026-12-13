import type { Appearance } from "../appearance.js";
import { keyed } from "./mutation-key.js";

type Snapshot = Appearance & { css: string };
let revision = 0;
let pending = Promise.resolve();
let writing = 0;
let loaded: string | undefined;

// A later preview or focus refresh supersedes any palette still on its way.
export function beginAppearanceChange() {
  const current = ++revision;
  return () => current === revision;
}

export function applyAppearance(value: Appearance, css?: string) {
  const root = document.documentElement;
  loaded ??= root.dataset["theme"];
  if (css !== undefined) {
    loaded = value.theme;
    const sheet = document.getElementById("so-palette") ?? document.createElement("style");
    sheet.id = "so-palette";
    sheet.textContent = css;
    if (!sheet.isConnected) document.head.append(sheet);
  }
  root.dataset["scheme"] = value.scheme;
  root.dataset["interface"] = value.interface;
  root.dataset["accent"] = value.accent;
  root.dataset["theme"] = value.theme;
  return loaded;
}

export async function readAppearance(palette?: string): Promise<Snapshot> {
  const response = await fetch("/settings/general?appearance=1" + (palette ? "&palette=" + encodeURIComponent(palette) : ""),
    { headers: { accept: "application/json" }, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  return response.json() as Promise<Snapshot>;
}

// Keep rapid changes in order even when the first request is still in flight.
export function saveAppearance(csrf: string, value: Appearance, migrate = false) {
  writing++;
  const request = pending.then(async () => {
    const response = await fetch("/settings/appearance", {
      method: "POST", redirect: "error", headers: keyed({ accept: "application/json" }),
      body: new URLSearchParams({ ...value, csrf, quiet: "1", ...(migrate ? { migrate: "1" } : {}) }),
    });
    if (!response.ok) throw new Error();
    // Fetch resolves at the headers. Keep the save pending until the browser has read the full acknowledgement.
    const result = await response.json() as { saved?: boolean };
    if (result.saved !== true) throw new Error();
  }).finally(() => { writing--; });
  pending = request.catch(() => {});
  return request;
}

export function followAppearance(csrf: string) {
  const root = document.documentElement;
  if (!csrf || location.pathname === "/kits") return;
  const refresh = async () => {
    if (writing || root.hasAttribute("data-look-draft")) return;
    const current = beginAppearanceChange();
    try {
      const { theme, scheme, interface: style, accent, css } = await readAppearance();
      if (!current() || writing) return;
      const value = { theme, scheme, interface: style, accent };
      applyAppearance(value, css);
      window.dispatchEvent(new CustomEvent("toolroll-appearance", { detail: value }));
    } catch { /* Keep the last rendered choice while offline. */ }
  };
  if (root.hasAttribute("data-import-look")) {
    const scheme = root.dataset["scheme"];
    void saveAppearance(csrf, { theme: "system", scheme: scheme === "dark" || scheme === "light" ? scheme : "auto",
      interface: "glass", accent: "auto" }, true).then(refresh).catch(() => {});
  }
  const onFocus = (): void => { void refresh(); };
  window.addEventListener("focus", onFocus);
  return () => window.removeEventListener("focus", onFocus);
}
