/**
 * Canvas Phase 1, slice 2: what the server hands the browser Pages surface (/pages, /pages/:slug).
 * It rides inside the existing Library view (kind "library") as `pages`, so the shared workspace bundle needs no new
 * view kind; the Library chunk draws it (browser/views/page-view.tsx).
 */
import type { Backlink, PageRecord, ResolvedLink } from "../pages.js";

export const PAGE_GENRES = ["note", "spec", "roadmap", "user-journey", "ab-decision", "deck"] as const;

export type PagesScreen =
  | { screen: "list"; repo: string | null; projects: { path: string; name: string }[]; canEdit: boolean;
      pages: { slug: string; title: string; genre: string; status: string; updatedAt: string }[];
      invalid: { slug: string; message: string }[]; genres: string[]; problem: string | null }
  | { screen: "page"; repo: string; canEdit: boolean;
      page: Pick<PageRecord, "slug" | "path" | "body" | "digest"> & { frontmatter: Pick<PageRecord["frontmatter"], "title" | "genre" | "status"> };
      links: ResolvedLink[]; backlinks: Backlink[] }
  | { screen: "missing"; repo: string | null; message: string };
