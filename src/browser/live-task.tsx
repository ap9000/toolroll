/** The live task page (live tasks): the stream that says when the task changed and who else has it open, and the one
 * line that says what a running agent did last. The room is a hint: a change asks the workspace to read itself
 * again the usual way, and the line is worded here, against this page's clock. */
import { useEffect, useRef, useState } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { isLiveDelta } from "../live-delta.js";
import { useLiveRoom } from "./live.js";
import { chatRoomFor, createLiveDeltaController, WORKSPACE_DELTA, type ReadSettledInput, type WorkspaceDeltaDetail } from "./live-delta.js";
import { activityLine, type NowCard, type RunActivity } from "../activity-line.js";
import { cn } from "./ui/index.js";
import { RowStatusGlyph } from "./ui/kit/index.js";
import { renderNowMs } from "./render-env.js";

/** The event the workspace listens for: read again now. */
export const WORKSPACE_NUDGE = "so:workspace-nudge";

/** A clock that moves on its own, so "40 s ago" keeps counting between reads. */
export function useNow(everyMs = 5_000): number {
  const [now, setNow] = useState(renderNowMs);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** What the agent did last, and when: one quiet line; ink and medium weight when it has gone quiet or its worker is offline. */
export function ActivityLine({ activity, className }: { activity: RunActivity; className?: string }) {
  const line = activityLine(activity, useNow());
  return <span className={cn("block min-w-0 select-text break-words text-body", line.quiet ? "font-medium text-foreground" : "font-normal text-muted-foreground", className)}
    data-activity={line.quiet ? "quiet" : line.stale ? "stale" : "fresh"} title={line.text}>
    <time dateTime={activity.at}>{line.text}</time>
  </span>;
}

/** Who else has this task open, in words. */
export function AlsoViewing({ people }: { people: readonly string[] }) {
  if (people.length === 0) return null;
  const words = people.length === 1 ? `${people[0]} is also here` : people.length === 2 ? `${people[0]} and ${people[1]} are also here` : `${people[0]} and ${people.length - 1} others are also here`;
  return <span className="min-w-0 truncate" data-also-viewing={people.length} role="status" title={people.join(", ")}>{words}</span>;
}

/** Follow the task's room: a change nudges the workspace to read again (unless the page already shows that state),
 * and the list of who else is here comes back. */
export function useLiveTask(live: { room: string; at?: string | null } | null | undefined): string[] {
  const [people, setPeople] = useState<string[]>([]);
  const seen = useRef(live?.at ?? null);
  seen.current = live?.at ?? null;
  const room = live?.room ?? null;
  useEffect(() => { if (room === null) setPeople([]); }, [room]);
  useLiveRoom(room, (event, data) => {
    const nudge = () => window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
    if (event === "change") {
      if (data["anchor"] === true) {
        const at = data["at"];
        if (typeof at !== "string" || at !== seen.current) nudge();
        return;
      }
      if (isLiveDelta(data["delta"])) {
        if (data["delta"].kind === "resync") nudge();
        else if (data["delta"].kind !== "noop" && room !== null) {
          const at = typeof data["at"] === "string" ? data["at"] : undefined;
          const revision = typeof data["revision"] === "string" ? data["revision"] : undefined;
          window.dispatchEvent(new CustomEvent<WorkspaceDeltaDetail>(WORKSPACE_DELTA, {
            detail: { room, delta: data["delta"], ...(at === undefined ? {} : { at }), ...(revision === undefined ? {} : { revision }) },
          }));
        }
      } else {
        const at = data["at"];
        if (typeof at !== "string" || at !== seen.current) nudge();
      }
    }
    // The server's stream fell behind and caught up: read again whatever it last said.
    else if (event === "reload") nudge();
    else if (event === "here") { const list = data["people"]; if (Array.isArray(list)) setPeople(list.filter((one): one is string => typeof one === "string")); }
    else if (event === "gone" || event === "lost") setPeople([]);
  });
  return people;
}

/** Wire the workspace, chat and task-delta rooms into `useWorkspace`, reading and committing against
 * the single synchronously updated authoritative workspace ref (H3) and serializing reads (H4). */
export function useWorkspaceLive(
  page: BrowserWorkspace,
  epoch: number,
  conversation: BrowserWorkspace["conversation"],
  stale: boolean,
  state: { current: { workspace: BrowserWorkspace; draft: { pending: unknown } } },
  refreshTag: { current: string | null },
  setWorkspace: (next: BrowserWorkspace) => void,
  refresh: { current: (force: boolean) => void },
): {
  active: boolean;
  replyDone: () => void;
  adopt: (prev: BrowserWorkspace, next: BrowserWorkspace, ahead: boolean) => void;
  readStart: () => void;
  readEnd: (input: ReadSettledInput) => BrowserWorkspace | undefined;
} {
  // A task page follows its task's room, and so does the task a chat page is focused on while its
  // status can still move; a conversation or a live page follows the workspace's.
  const focusLive = page.view?.kind !== "task" && !page.sensitive ? page.focus?.live ?? null : null;
  useLiveTask(focusLive);
  const liveTask = (page.view?.kind === "task" && page.view.live != null || focusLive !== null) && !page.sensitive;
  const livePage = (page.view?.kind === "agents" || page.view?.kind === "work" ||
    page.view?.kind === "library" || page.view?.kind === "library-item") && !page.sensitive;
  const followsWorkspace = Boolean(page.conversation || page.refreshSeconds || livePage);
  const active = followsWorkspace || liveTask;
  const controller = useRef<ReturnType<typeof createLiveDeltaController> | null>(null);
  controller.current ??= createLiveDeltaController({
    current: () => state.current.workspace,
    hasPendingDraft: () => state.current.draft.pending !== null,
    commit: (next, render) => {
      state.current.workspace = next;
      if (render) { refreshTag.current = null; setWorkspace(next); }
    },
    refresh: force => refresh.current(force),
  });
  const adoptStale = useRef(false);
  const actions = useRef<{
    replyDone: () => void;
    adopt: (prev: BrowserWorkspace, next: BrowserWorkspace, ahead: boolean) => void;
    readStart: () => void;
    readEnd: (input: ReadSettledInput) => BrowserWorkspace | undefined;
  } | null>(null);
  actions.current ??= {
    replyDone: () => controller.current!.onReplyDone(),
    adopt: (prev, next, ahead) => { adoptStale.current = controller.current!.onAdopt(prev, next, ahead); },
    readStart: () => controller.current!.onReadStart(),
    readEnd: input => controller.current!.onReadSettled(input),
  };
  useEffect(() => {
    if (!adoptStale.current) return;
    adoptStale.current = false;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) refresh.current(true); });
    return () => { cancelled = true; };
  }, [epoch]);
  useLiveRoom(followsWorkspace && !stale ? "workspace" : null, (event, data) => controller.current!.onWorkspaceEvent(event, data));
  const chatRoom = !page.sensitive && !stale ? chatRoomFor(conversation) : null;
  useLiveRoom(chatRoom, (event, data) => controller.current!.onChatEvent(event, data));
  useEffect(() => {
    if (!liveTask && !livePage) return;
    const nudge = () => refresh.current(true);
    const onDelta = (event: Event) => controller.current!.onTaskDelta((event as CustomEvent<WorkspaceDeltaDetail>).detail);
    window.addEventListener(WORKSPACE_NUDGE, nudge);
    window.addEventListener(WORKSPACE_DELTA, onDelta);
    return () => { window.removeEventListener(WORKSPACE_NUDGE, nudge); window.removeEventListener(WORKSPACE_DELTA, onDelta); };
  }, [liveTask, livePage]);
  useEffect(() => () => controller.current?.reset(), []);
  return { ...actions.current, active };
}

/** The agent's plan: how far it is at a glance, and each step with the current one in bold. */
export function LivePlan({ now, open = false }: { now: NowCard | undefined; open?: boolean }) {
  const plan = now?.plan;
  if (!plan?.items.length) return null;
  const asking = now?.state === "waiting-you";
  const current = asking ? "needs" : "working";
  return <details data-live-plan open={open} className="group/plan min-w-0 text-body">
    <summary className="grid cursor-pointer list-none grid-cols-[auto_1fr] items-center gap-y-2 py-2 phone:min-h-11 [&::-webkit-details-marker]:hidden">
      <span className="flex items-baseline gap-2"><span className="font-semibold">Plan</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{plan.done} of {plan.total} done</span>
        </span>
      <span aria-hidden="true" className="col-span-2 flex gap-1">{plan.items.map((item, index) => <i key={index} data-plan-segment={item.status}
        className="h-[5px] flex-1 rounded-full" style={{ background: item.status === "done" ? "var(--tr-status-done)"
          : item.status === "active" ? `var(--tr-status-${current})` : "var(--tr-surface-raised)" }} />)}</span>
    </summary>
    <ol className="mt-1 rounded-[16px] bg-[var(--tr-surface-cell)] px-4">
      {plan.items.map((item, index) => <li key={index} data-plan-state={item.status}
        aria-current={item.status === "active" ? "step" : undefined}
        className={cn("flex min-h-11 items-center gap-3 border-t border-border py-2 first:border-t-0",
          item.status === "active" && "font-semibold", item.status === "done" && "text-muted-foreground")}>
        <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center">{item.status === "todo"
          ? <i className="size-3 rounded-full border-[1.5px] border-[var(--tr-status-neutral)]" />
          : <RowStatusGlyph tone="" state={item.status === "done" ? "done" : current} small />}</span>
        <span className="min-w-0 select-text break-words"><span className="sr-only">{item.status === "active" ? asking ? "Waiting for you: " : "Now: " : item.status === "done" ? "Done: " : "To do: "}</span>{item.text}</span>
      </li>)}
    </ol>
  </details>;
}
