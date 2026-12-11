/**
 * Factory for lazy-loaded view stylesheets injected by `scripts/browser-build.mjs`.
 *
 * Each stylesheet gets its own loader instance and in-flight promise. Outside a browser (SSR or tests
 * without a stylesheet href), the loader resolves immediately. If `<head>` already holds a matching
 * `<link rel="stylesheet">` with `sheet === null` (its `error` event may have fired before hydration
 * began), it replaces it with a background retry `<link>` and resolves immediately so hydration cannot block.
 */
export function createLazyStyleLoader(getHref: () => string, timeoutMs: number): () => Promise<void> {
  let styleReady: Promise<void> | null = null;
  return function ensureStyles(): Promise<void> {
    const href = getHref();
    if (href === "" || typeof document === "undefined") return Promise.resolve();
    if (styleReady !== null) return styleReady;
    const existing = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).find(one => one.getAttribute("href") === href) ?? null;
    if (existing !== null) {
      if (existing.sheet != null || existing.dataset.soStyleState === "loaded" || existing.dataset.soStyleState === "retry") {
        return Promise.resolve();
      }
      // Pre-existing link with `sheet === null`: its error event may have already passed before hydration ran.
      // Replace it with a fresh background retry link and proceed immediately so hydration is never blocked.
      existing.remove();
      const retry = document.createElement("link");
      retry.rel = "stylesheet";
      retry.dataset.soStyleState = "retry";
      const onLoad = () => {
        retry.dataset.soStyleState = "loaded";
        retry.removeEventListener("error", onError);
      };
      const onError = () => {
        retry.removeEventListener("load", onLoad);
        retry.remove();
      };
      retry.addEventListener("load", onLoad, { once: true });
      retry.addEventListener("error", onError, { once: true });
      retry.href = href;
      document.head.append(retry);
      return Promise.resolve();
    }
    styleReady = new Promise<void>(resolve => {
      const link = document.createElement("link");
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (outcome: "loaded" | "error" | "timeout") => {
        if (settled) return;
        settled = true;
        if (timer !== null) { clearTimeout(timer); timer = null; }
        styleReady = null;
        if (outcome === "loaded") {
          link.dataset.soStyleState = "loaded";
          link.removeEventListener("error", onError);
        } else if (outcome === "error") {
          link.removeEventListener("load", onLoad);
          link.remove();
        } else {
          link.dataset.soStyleState = "retry";
        }
        resolve();
      };
      const onLoad = () => {
        if (settled) {
          link.dataset.soStyleState = "loaded";
          link.removeEventListener("error", onError);
          return;
        }
        finish("loaded");
      };
      const onError = () => {
        if (settled) {
          link.removeEventListener("load", onLoad);
          link.remove();
          return;
        }
        finish("error");
      };
      link.addEventListener("load", onLoad, { once: true });
      link.addEventListener("error", onError, { once: true });
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
      if (link.sheet != null) {
        finish("loaded");
        return;
      }
      timer = setTimeout(() => finish("timeout"), timeoutMs);
    });
    return styleReady;
  };
}
