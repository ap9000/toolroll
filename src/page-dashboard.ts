import type { PageBlockRow } from "./contracts/canvas-page.js";
import { resolvePageDataBinding } from "./pages.js";
import { asReadOnlyRequest } from "./read-only-request.js";
import { listDecisions } from "./project-memory.js";
import type { Store } from "./store.js";

export type DashboardRead = { source: "pr-ci" | "spend" | "memory"; repo: string; viewer: string; now: string };
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

function charge(row: Record<string, unknown>) {
  if (row.source === "subscription") return "Subscription";
  if (row.source === "unpriced" || typeof row.microusd !== "number") return "Unmeasured";
  const amount = usd.format(row.microusd / 1_000_000);
  return row.source === "estimated" || row.costUnknown !== 0 ? "Estimated " + amount : amount;
}

// Read one extra row to distinguish a full block from a partial list. Keep the
// project-wide sorts on the read worker. Never return raw billing or memory records.
export function dashboardRows(store: Store, { source, repo, viewer, now }: DashboardRead): PageBlockRow[] {
  const limit = 21;
  if (!store.accountCanAccess(viewer, repo)) throw Error("Page unavailable");
  if (source === "memory") {
    return asReadOnlyRequest(() => listDecisions(store, repo, viewer, { limit })).map(d => ({
      id: "decision-" + d.id, title: d.claim, status: d.decidedAt.slice(0, 10),
    }));
  }
  if (source === "spend") {
    const result = resolvePageDataBinding(store, { project: repo, source: "spend_tokens", limit, filter: { period: "month" } },
      { person: viewer, repos: [repo], now: new Date(now) });
    if ("ok" in result) throw Error("Page unavailable");
    return result.rows.map(row => ({ id: "run-" + row.run, title: "Run " + row.run, status: charge(row) }));
  }
  // Start with this project's published heads, including those still waiting
  // for their first check. Another commit's passing checks don't belong here.
  const pulls = store.handle.prepare(`WITH recent AS (
      SELECT p.id, p.github_repo, p.pr_number, p.head_sha FROM publication p
      JOIN task_ref t ON t.id=p.task_ref WHERE t.repo=? AND p.pr_number IS NOT NULL
      ORDER BY p.id DESC LIMIT ?)
    SELECT p.*, COUNT(c.ident) checks, SUM(c.state='passed') passed, SUM(c.state='failed') failed,
      SUM(c.state IN ('queued','running')) pending, SUM(c.state='cancelled') cancelled
    FROM recent p LEFT JOIN ci_check c USING(github_repo, pr_number, head_sha)
    GROUP BY p.id ORDER BY p.id DESC`).all(repo, limit);
  return pulls.map(row => {
    const other = Number(row.checks) - Number(row.failed) - Number(row.pending) - Number(row.passed) - Number(row.cancelled);
    const status = [row.failed && row.failed + " failed", row.pending && row.pending + " pending",
      row.cancelled && row.cancelled + " cancelled", row.passed && row.passed + " passed",
      other && other + " skipped or neutral"].filter(Boolean).join(", ");
    return { id: "pr-" + row.id, title: row.github_repo + " #" + row.pr_number + " · " + String(row.head_sha).slice(0, 7),
      status: status || "No checks reported" };
  });
}
