import { KButton, KChip, KCount } from "./ui/kit/index.js";
import { keepNeedsOrder, NeedsOrderSelect, workNeedGroups, type NeedsOrder } from "./needs-order.js";
import type { BrowserTaskRow, BrowserTasksView, BrowserWorkView } from "../browser-workspace.js";
import { ASK_LABEL } from "../needs-you.js";
import type { ForYouView } from "../for-you.js";
import { publish, type Needs } from "./shell.js";
import { ensureStyles, ForYou } from "./views/for-you.js";
/** Work draws the same groups: one chunk holds them and this list (lazy-views.tsx "for-you"). */
export { ensureStyles, ForYou };

type SheetRow = { id: string; title: string; href: string; project: string | null; age: string; word: BrowserTaskRow["word"]; group: string };
export type SheetRead = { state: "loading" } | { state: "failed" } | { state: "ready"; rows: SheetRow[]; more: boolean; order: NeedsOrder; forYou?: ForYouView | undefined };

const ASK_WORD: Record<string, string> = { decide: "Decision", review: "Review needed", unblock: "Blocked" };
export async function readRows(href: string, response: Response) {
  if (!response.ok || response.redirected) throw new Error("unavailable");
  const data = await response.json() as { view?: BrowserTasksView | BrowserWorkView | null };
  const read = data.view;
  // Work's Needs you: every ask it lists (tasks, held publications, flow cards, setup steps), in its groups.
  if (read?.kind === "work") {
    publish(href, read.list.needsYou);
    // The waiting tasks ride the list's own rows (`need`), the other asks the groups: the sheet lists both.
    const groups = workNeedGroups(read);
    const { forYou } = read, grouped = new Set(forYou?.grouped);
    if (forYou) await ensureStyles();
    return { forYou, rows: groups.flatMap(group => group.rows.filter(row => !grouped.has(row.id)).map(row => ({ ...row, group: forYou?.labels.other ?? group.label,
      title: row.blocker ? `${row.blocker.count} tasks waiting` : row.title,
      href: row.blocker ? href : row.action?.label === "Open result" ? row.action.href : row.href,
      word: row.task?.word ?? { word: ASK_WORD[group.key] ?? "Needs you", tone: "ask" as const } }))), more: groups.some(group => group.count > group.rows.length), order: read.list.order ?? "newest" };
  }
  const view = read;
  if (!view || view.kind !== "tasks") throw new Error("unavailable");
  const label = (group: string): string => group in ASK_LABEL ? ASK_LABEL[group as keyof typeof ASK_LABEL] : "Waiting on you";
  publish(href, view.needsYou);
  return {
    rows: view.rows.map(row => ({ ...row, group: label(row.group) })),
    more: view.pages.next !== null, order: view.order ?? "newest",
  };
}

/** The phone's Needs-you list: one tap from anywhere, grouped by what each asks. */
export default function NeedsList({ needs, read, asked, onChange }: {
  needs: Needs; read: SheetRead; asked: NeedsOrder | null; onChange: (next: NeedsOrder) => void;
}) {
  const order = read.state === "ready" ? read.order : asked ?? "newest";
  const groups: { label: string; rows: SheetRow[] }[] = [];
  if (read.state === "ready") for (const row of read.rows) {
    const group = groups.find(one => one.label === row.group);
    if (group) group.rows.push(row); else groups.push({ label: row.group, rows: [row] });
  }
  return <>
    <div className="k-sheet-h"><div className="k-sheet-ht"><h2 aria-label={needs.label}>Needs you <KCount n={needs.count} ink />{needs.saturated && "+"}</h2></div>
      {(read.state === "ready" ? read.rows.length > 1 : asked !== null) && <span data-needs-order={order}><NeedsOrderSelect order={order} onChange={next => { keepNeedsOrder(next); onChange(next); }} /></span>}
      <KButton variant="ghost" iconOnly="x" label="Close" data-k-close="" /></div>
    <div className="k-sheet-b">
      {read.state === "loading" && <p className="so-sheet-line" role="status">Loading…</p>}
      {read.state === "failed" && <p className="so-sheet-line" role="alert">Couldn’t load the list. <a className="k-link" href={needs.href}>Open it in Work</a></p>}
      {read.state === "ready" && read.rows.length === 0 && !read.forYou && <p className="so-sheet-line">Nothing needs you.</p>}
      {read.state === "ready" && read.forYou && <ForYou view={read.forYou} />}
      {groups.map(group => <div key={group.label}>
        <p className="so-tri-g">{group.label}</p>
        {group.rows.map(row => <a key={row.id} className="so-ti" href={row.href}>
          <span className="so-ti-t">{row.title}</span>
          <span className="so-ti-m"><KChip {...row.word} />{row.project && <span>{row.project}</span>}<span className="k-num">{row.age}</span></span>
        </a>)}
      </div>)}
      {read.state === "ready" && (read.more || read.rows.length > 1) && <p className="so-sheet-line"><a className="k-link" href={needs.href}>{read.more ? "See them all in Work" : "Review in Work"}</a></p>}
    </div>
  </>;
}
