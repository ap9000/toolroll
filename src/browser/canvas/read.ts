import type { PageRead } from "../../contracts/canvas-page.js";
import { pageRequest } from "./page-drafts.js";

export function pageReader<T>(detail: PageRead, field: "blocks" | "history" | "evidence",
  signal: AbortSignal, unavailable: () => void) {
  return async (reference: string): Promise<T> => {
    const query = new URLSearchParams({ project: detail.project.id, digest: detail.page.digest, [field]: reference });
    const result = await pageRequest("/engine/canvas/pages/" + encodeURIComponent(detail.page.slug) + "?" + query,
      { signal, cache: "no-store" });
    signal.throwIfAborted();
    if (!result.ok) {
      if (field === "blocks" && (result.status === 404 || (reference === "capabilities" && result.status === 400))) throw Error("unsupported");
      if ([401,403,404].includes(result.status) || result.type === "opaqueredirect") unavailable();
      throw Error();
    }
    const value = await result.json();
    signal.throwIfAborted();
    return value;
  };
}
