/** The figures a phone shows outside its app (its icon's badge and its Live Activity): the ones its own list shows,
 * where linked tasks are one item (for-you.ts). Apart from push.ts, which store.ts loads before the Work reads exist. */
import { unreadNeeds } from "../thread-alerts.js";
import { forYouDelta, forYouView } from "../for-you.js";
import { readyMerges, unreadMerges } from "../ready-merges.js";
import { otherAsks } from "../server/work-read.js";
import type { Store } from "../store.js";
import { workStateRows, workForYou, type WorkIndexPage } from "../work-index.js";

/** What needs this person and they haven't opened: only what their account may open counts. `phone` false is a browser's
 * badge, which has no card for a ready merge and lists every waiting step. */
export function phoneNeedsCount(store: Store, accountName: string, now: Date, ceiling?: { repos: string[] | null; includeUnplaced: boolean }, phone = true): number {
  const account = store.accountOf(accountName);
  if (!account || account.revokedAt !== null) return 0;
  const limited = ceiling?.repos?.filter(repo => store.accountCanAccess(accountName, repo)) ?? account.projects;
  const access = { principal: "operator" as const, repos: limited === null ? null : [...limited], includeUnplaced: limited === null && ceiling?.includeUnplaced !== false, viewer: accountName };
  const families = workStateRows(store, now, access);
  const grouped = workForYou(store, now, access, { families });
  const tasks = families.filter(row => row.needs).length + forYouDelta(grouped, null);
  if (account.role !== "approver") return unreadNeeds(store, accountName, tasks, grouped, null, () => families);
  const flows = access.repos ?? store.listProjects().map(one => one.path).filter(repo => store.accountCanAccess(accountName, repo));
  const asks = otherAsks(store, now, { access, project: null, asks: { name: accountName, phone, managed: [], flows, steps: null, blocked: [] } });
  const problems = (asks.harnessProblems ?? []).filter(one => one.repo === null ? access.includeUnplaced : flows.includes(one.repo));
  const total = tasks + asks.held.length + asks.flows.length + (asks.turbo?.length ?? 0) + problems.length;
  const merges = phone ? unreadMerges(store, accountName, readyMerges(store, now, access, accountName, null)) : 0;
  return merges + unreadNeeds(store, accountName, total, grouped, null, () => families, asks.turbo);
}

type Asking = { count: number; top: string | null };
const asking = new WeakMap<WorkIndexPage, Asking>();
/** How linked tasks change a page's Needs you figure, in exactly the projects that page covers, and the task its list
 * leads with. The console hands over the same page until something changes, so this is read once for each. */
export function groupedNeeds(store: Store, accountName: string, page: WorkIndexPage, now: Date): Asking {
  let read = asking.get(page);
  if (read === undefined) {
    const repos = page.projects.flatMap(one => one.repo === null ? [] : [one.repo]), rows = page.totals["needs-you"];
    const linked = workForYou(store, now, { principal: "operator", repos, includeUnplaced: page.projects.some(one => one.repo === null), viewer: accountName });
    const view = forYouView(linked, { project: null, rows, name: () => null, first: true });
    asking.set(page, read = { count: view?.count ?? rows, top: view?.groups[0]?.id ?? null });
  }
  return read;
}
