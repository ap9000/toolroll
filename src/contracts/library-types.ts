/** Shared by the server, the lazy views and the command menu. */
export const LIBRARY_LABEL = "Library";
export const LIBRARY_KINDS = {
  canvas: "Canvas", report: "Report", reference: "Reference", file: "File",
  page: "Page", deck: "Deck", board: "Board",
} as const;
export type LibraryKind = keyof typeof LIBRARY_KINDS;
export type LibraryQuery = {
  q?: string;
  project?: string;
  kind?: LibraryKind;
  maker?: "me" | "person" | "agent";
  state?: "active" | "archived" | "unavailable";
  updated?: "day" | "week" | "month";
  offset?: number;
};
export interface LibraryRow {
  id: string;
  kind: LibraryKind;
  title: string;
  snippet: string;
  project: string;
  updatedAt: string;
  state: string;
  maker: string;
  /** For an indexed Page or Deck: its slug, so the row opens /pages/<slug>. */
  pageSlug?: string;
  /** The project path that holds that Page. */
  pageRepo?: string;
}
export interface LibraryView {
  kind: "library";
  indexState?: "starting" | "delayed";
  query: LibraryQuery;
  projects: [string,string][];
  items: LibraryRow[];
  count: number;
  /** Canvas Phase 1: the Pages surface (/pages, /pages/:slug) drawn by this view's chunk. */
  pages?: import("./pages-view.js").PagesScreen;
}
export type LibraryDetail =
  | { type: "canvas"; listing: import("../canvas-reads.js").CanvasListing; notes: import("../canvas-reads.js").CanvasPins }
  | { type: "report"; task: string; view: Extract<import("../evidence.js").ReportView, {ok:true}> }
  | { type: "file"; bytes: number; mime: string; digest: string; text: string | null }
  | { type: "reference"; revision: number; content: string }
  | { type: "unavailable" };
export interface LibraryItemView {
  kind: "library-item";
  item: LibraryRow;
  detail: LibraryDetail;
  back: string;
}
