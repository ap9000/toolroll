import type { Appearance } from "../appearance.js";
import { keyed } from "./mutation-key.js";

type Snapshot = Appearance & { css: string };
let revision = 0;
let pending = Promise.resolve();
let writing = 0;
let loaded: string | undefined;

function apply(value: Appearance, css?: string) {
  const root = document.documentElement;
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
}

async function read(palette?: string): Promise<Snapshot> {
  const response = await fetch("/settings/general?appearance=1" + (palette ? "&palette=" + encodeURIComponent(palette) : ""),
    { headers: { accept: "application/json" }, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  return response.json() as Promise<Snapshot>;
}

export async function previewAppearance(value: Appearance) {
  const current = ++revision;
  loaded ??= document.documentElement.dataset["theme"];
  apply(value);
  if (loaded === value.theme) return;
  if (value.theme === "system") return apply(value, "");
  const { css } = await read(value.theme);
  if (current === revision) apply(value, css);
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
  }).finally(() => { writing--; });
  pending = request.catch(() => {});
  return request;
}

export function followAppearance(csrf: string) {
  const root = document.documentElement;
  if (!csrf || location.pathname === "/kits") return;
  const refresh = async () => {
    if (writing || root.hasAttribute("data-look-draft")) return;
    const current = ++revision;
    try {
      const { theme, scheme, interface: style, accent, css } = await read();
      if (current !== revision || writing) return;
      const value = { theme, scheme, interface: style, accent };
      apply(value, css);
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
