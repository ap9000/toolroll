/** Newest first / Oldest first for what waits on a person (Work's Needs you and the phone's Needs-you sheet). The server
 * sorts and pages by when each began waiting (work-index.ts `order`), so every page and "Next page" agree; the choice
 * is this browser's `so-needs-order` cookie, read by the server like `so-theme`, so the page is drawn in its order and
 * hydrates as drawn. Here only the asks that are no task's row are merged in by the same time. */
import type { BrowserHomeRow, BrowserWorkView, WorkNeedsGroup } from "../browser-workspace.js";
import { KIcon, KSelect } from "./ui/kit/index.js";

export type NeedsOrder = "newest" | "oldest";

/** Keep `next` for this browser (a year; none for the default). Nothing else reads it but the server's list. */
export function keepNeedsOrder(next: NeedsOrder): void {
  try {
    document.cookie = next === "oldest"
      ? `so-needs-order=oldest; Path=/; Max-Age=31536000; SameSite=Lax${window.location.protocol === "https:" ? "; Secure" : ""}`
      : "so-needs-order=; Path=/; Max-Age=0; SameSite=Lax";
  } catch { /* this browser keeps no settings: the address still carries the order */ }
}

/** `href` asking for `order`, from its first page (a cursor belongs to the order it was read in). */
export function withNeedsOrder(href: string, order: NeedsOrder): string {
  const url = new URL(href, window.location.origin);
  url.searchParams.delete("cursor");
  if (order === "oldest") url.searchParams.set("order", "oldest"); else url.searchParams.delete("order");
  return url.pathname + url.search + url.hash;
}

/** The rows by when each began waiting; a row with no time keeps its place after the timed ones. */
export function byRaised<T>(rows: readonly T[], at: (row: T) => string | undefined, order: NeedsOrder): T[] {
  const sign = order === "newest" ? -1 : 1;
  return rows.map((row, index) => ({ row, index, at: at(row) || null })).sort((a, b) =>
    a.at === null || b.at === null ? Number(a.at === null) - Number(b.at === null) || a.index - b.index
      : (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) * sign || a.index - b.index).map(one => one.row);
}

const ORDER_WORDS: Readonly<Record<NeedsOrder, string>> = { newest: "Newest first", oldest: "Oldest first" };

/** The labelled select. `compact`: on a phone (CSS only, so the server's markup and the browser's agree) it is the
 * arrows alone, with the same native select laid over them unseen, so a tap opens the system's own list, the current
 * order ticked. */
export function NeedsOrderSelect({ order, onChange, compact = false }: { order: NeedsOrder; onChange: (next: NeedsOrder) => void; compact?: boolean }) {
  return <span className={compact ? "so-needs-order-c" : undefined}>
    {compact && <span className="so-needs-order-i"><KIcon name="sort" /></span>}
    <KSelect sm className="so-needs-order" aria-label={`Sort: ${ORDER_WORDS[order]}`} value={order} onChange={event => onChange(event.target.value === "oldest" ? "oldest" : "newest")}
      items={[["newest", ORDER_WORDS.newest], ["oldest", ORDER_WORDS.oldest]]} />
  </span>;
}

/** Work's Needs-you groups with every row they hold: the list's own waiting rows (in the server's order), with the asks
 * that are no task's row merged in by when each was raised. */
export function workNeedGroups(view: BrowserWorkView): { key: WorkNeedsGroup; label: string; count: number; rows: BrowserHomeRow[] }[] {
  const order = view.list.order ?? "newest";
  const waiting = (view.list.rows ?? []).flatMap(row => row.need === undefined ? [] : [row.need]);
  const groupOf = (row: BrowserHomeRow): WorkNeedsGroup => row.group ?? (row.ask === "review" ? "review" : row.ask === "wrong" || row.ask === "setup" || row.ask === "other" ? "unblock" : "decide");
  return view.needs.map(group => ({ ...group, rows: byRaised([...waiting.filter(row => groupOf(row) === group.key), ...group.rows], row => row.at, order) }));
}
