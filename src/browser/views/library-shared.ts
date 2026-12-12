import type { LibraryQuery } from "../../contracts/library-types.js";
import { createLazyStyleLoader } from "../lazy-style.js";

declare const __SO_LIBRARY_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(
  () => typeof __SO_LIBRARY_CSS__ === "string" ? __SO_LIBRARY_CSS__ : "", 3000,
);

export function libraryHref(query: LibraryQuery, item?: string) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (value) params.set(name, String(value));
  if (item) params.set("item", item);
  return params.size ? "/library?" + params : "/library";
}
