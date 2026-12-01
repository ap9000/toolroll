/** Newest first / Oldest first for what waits on a person (Work's Needs you and the phone's Needs-you sheet): sorted by
 * when each began waiting (`at`, the time its age counts from), kept per browser. The server draws Newest first; a
 * browser that chose Oldest first switches after hydrating (useBrowserState), so the markup always matches. */
import type { BrowserHomeRow, BrowserWorkView, WorkNeedsGroup } from "../browser-workspace.js";
import { KSelect } from "./ui/kit/index.js";
import { useBrowserState } from "./render-env.js";

export type NeedsOrder = "newest" | "oldest";
const SETTING = "toolroll.needs.order";
const saved = (): NeedsOrder => { try { return window.localStorage.getItem(SETTING) === "oldest" ? "oldest" : "newest"; } catch { return "newest"; } };

/** The order this browser keeps, and the setter that keeps it (a convenience: without storage it lasts the page). */
export function useNeedsOrder(): [NeedsOrder, (next: NeedsOrder) => void] {
  const [order, setOrder] = useBrowserState<NeedsOrder>(() => "newest", saved);
  return [order, next => { setOrder(next); try { window.localStorage.setItem(SETTING, next); } catch { /* this browser keeps no settings */ } }];
}

/** The rows by when each began waiting; a row with no time keeps its place after the timed ones. */
export function byRaised<T>(rows: readonly T[], at: (row: T) => string | undefined, order: NeedsOrder): T[] {
  const sign = order === "newest" ? -1 : 1;
  return rows.map((row, index) => ({ row, index, at: at(row) || null })).sort((a, b) =>
    a.at === null || b.at === null ? Number(a.at === null) - Number(b.at === null) || a.index - b.index
      : (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) * sign || a.index - b.index).map(one => one.row);
}

export function NeedsOrderSelect({ order, onChange }: { order: NeedsOrder; onChange: (next: NeedsOrder) => void }) {
  return <KSelect sm aria-label="Sort" value={order} onChange={event => onChange(event.target.value === "oldest" ? "oldest" : "newest")}
    items={[["newest", "Newest first"], ["oldest", "Oldest first"]]} />;
}

/** Work's Needs-you groups with every row they hold: the list's own waiting rows (each carrying its ask), then the asks
 * that are no task's row, sorted in `order`. */
export function workNeedGroups(view: BrowserWorkView, order: NeedsOrder): { key: WorkNeedsGroup; label: string; count: number; rows: BrowserHomeRow[] }[] {
  const waiting = (view.list.rows ?? []).flatMap(row => row.need === undefined ? [] : [row.need]);
  const groupOf = (row: BrowserHomeRow): WorkNeedsGroup => row.group ?? (row.ask === "review" ? "review" : row.ask === "wrong" || row.ask === "setup" || row.ask === "other" ? "unblock" : "decide");
  return view.needs.map(group => ({ ...group, rows: byRaised([...waiting.filter(row => groupOf(row) === group.key), ...group.rows], row => row.at, order) }));
}
