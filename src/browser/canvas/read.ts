import { MAX_PAGE_BYTES, type PageHistory, type PageRead } from "../../contracts/canvas-page.js";
import { draftKey, pageRequest, readPageDraft, storePageDraft } from "./page-drafts.js";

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

// Only editable text comes from history. Save still compares against the file we saw.
export function stageVersion(detail: Pick<PageRead, "page" | "project" | "canEdit" | "draftScope">,
  ref: string, version: PageHistory) {
  const { page, draftScope, project } = detail;
  if (!detail.canEdit || !draftScope || version.state !== "version" || version.ref !== ref) throw Error("invalid");
  const { title, body } = version;
  if (typeof title !== "string" || !title.trim() || title.length > 200 || typeof body !== "string" ||
      new TextEncoder().encode(body).length > MAX_PAGE_BYTES) throw Error("invalid");
  const key = draftKey(draftScope, project.id, page.slug);
  try {
    if (!readPageDraft(key)) {
      storePageDraft(key, { slug: page.slug, digest: page.digest, title, body, idempotencyKey: crypto.randomUUID() });
      return;
    }
  } catch { throw Error("storage"); }
  throw Error("draft");
}
