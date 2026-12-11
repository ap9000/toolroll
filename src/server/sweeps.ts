/**
 * A lead sweep's table (docs/plans/lead-fan-out.md): every child with its state, its verdict and its result, read from
 * facts on each look (the page follows the console's live beat). The only sweep-wide act is "cancel the rest"; steer,
 * cancel or retry one child is that task's own page.
 */
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { html } from "../html.js";
import { cancelSweepRest, sweepLine, sweepOpen, sweepOpenDigest, sweepTable, type SweepRow } from "../lead-sweep.js";
import { refuse } from "./refuse.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { redirect } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

const SWEEP_PATH = /^\/sweeps\/([1-9][0-9]{0,9})(?:\/cancel-rest)?$/;
const STATE_WORDS: Record<SweepRow["state"], string> = {
  working: "Working", checking: "Checking", "needs-decision": "Needs you", stalled: "Stalled", "ready-to-check": "Ready", complete: "Complete", cancelled: "Cancelled", missing: "Gone",
};

export function createSweepHandlers(runtime: ServerRuntime) {
  const { store, clock, sendScreen, chromeFor, evidenceRoot, consoleProjects, liveRefreshSeconds } = runtime;
  const readable = (): string[] => runtime.workAccess().repos ?? consoleProjects();

  async function page(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const id = Number(SWEEP_PATH.exec(url.pathname)?.[1]);
    const table = sweepTable(store, id, clock(), readable(), evidenceRoot);
    if (table === null) return refuse(response, who, 404, "There's no sweep at this address you can see.", "/chat");
    const said = url.searchParams.get("said");
    // The form names exactly what it would act on (each item's active task, state and attempt): a change is refused.
    const open = sweepOpen(store, table, clock());
    const running = open.filter(one => one.run !== null).length;
    return sendScreen(response, 200, {
      title: table.title,
      body: html``,
      chrome: chromeFor(table.repo, "work"),
      refreshSeconds: liveRefreshSeconds(),
      workspace: {
        view: {
          kind: "sweep",
          id,
          title: table.title,
          line: sweepLine(table),
          maxParallel: table.maxParallel,
          said,
          rows: table.rows.map(row => ({
            ordinal: row.ordinal,
            task: row.task,
            label: row.label,
            stateLabel: STATE_WORDS[row.state],
            verdict: row.verdict === null ? null : { verdict: row.verdict.verdict, why: row.verdict.why },
            resultTaskId: row.result?.taskId ?? null,
          })),
          cancel: who.role !== "approver" || open.length === 0 ? null : {
            openCount: open.length,
            runningCount: running,
            labels: open.map(one => one.label),
            snapshot: sweepOpenDigest(open),
          },
        },
      },
    });
  }

  async function cancelRest(ctx: HandlerContext): Promise<void> {
    const { url, who, response, posted } = ctx;
    const id = Number(SWEEP_PATH.exec(url.pathname)?.[1]);
    const body = readForm(posted, CONSOLE_FORMS.sweep);
    const table = sweepTable(store, id, clock(), readable(), evidenceRoot);
    if (table === null) return refuse(response, who, 404, "There's no sweep at this address you can see.", "/chat");
    if (body.get("confirm") !== "yes") return redirect(response, `/sweeps/${id}?said=${encodeURIComponent("Tick the box to cancel the rest.")}`);
    const now = clock();
    const open = sweepOpen(store, table, now);
    if (body.get("snapshot") !== sweepOpenDigest(open)) return redirect(response, `/sweeps/${id}?said=${encodeURIComponent("The sweep changed while you were reading. Look again, then cancel.")}`);
    return redirect(response, `/sweeps/${id}?said=${encodeURIComponent(cancelSweepRest(store, who.name, open, now, "web"))}`);
  }

  return { registrations: handlersOf("tasks", { "sweep.page": page, "sweep.cancel-rest": cancelRest }) };
}
