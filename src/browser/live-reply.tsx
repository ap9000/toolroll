import { useEffect, useRef, useState } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import type { LeadLiveTool } from "../lead-progress.js";
import { readLeadWork, type LeadWorkNow } from "../lead-work-read.js";
import { LiveRow, liveStatusLabel, pieces, WorkParts } from "./lead-work.js";
import { VOCABULARY } from "../design/vocabulary.js";
import { KDisclose, KIcon } from "./ui/kit/index.js";
import { roomName, useLiveRoom } from "./live.js";
import { Message, MessageContent } from "./ui/conversation.js";

type LiveTool = LeadLiveTool | { id: string; label: string; state: "unknown" };
/** A running reply as the chat room says it (live-reply.ts on the server): its tools per step, one status line, and the
 * partial text, already settled, checked and shaped there. `ok` is the turn's outcome once `done`. */
export type LiveReply = { turn?: number; stepStartedAt?: number; steps: { tools: LiveTool[] }[]; status: string; text: string; done: boolean; ok: boolean; stopped?: boolean; disconnected?: boolean;
  /** The rows the lead chat draws (lead-work.ts), and when the turn began. */
  work?: LeadWorkNow; startedAt?: number };
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Old snapshots have labels only. Neither later text nor turn completion
 * establishes what happened to an individual call. */
function readLiveReply(value: unknown): LiveReply | null {
  if (!record(value) || !Array.isArray(value.steps)) return null;
  const steps = value.steps.flatMap((step: unknown, index) => {
    if (!record(step) || !Array.isArray(step.tools)) return [];
    const tools = step.tools.flatMap((label: unknown, toolIndex): LiveTool[] => {
      if (typeof label !== "string") return [];
      const call: unknown = Array.isArray(step.toolCalls) ? step.toolCalls[toolIndex] : null;
      // The extension must identify this label and a valid, explicit state.
      if (record(call) && typeof call.id === "string" && call.label === label) {
        if (call.state === "succeeded" || call.state === "running") return [{ id: call.id, label, state: call.state }];
        if (call.state === "failed" && typeof call.reason === "string" && call.reason.trim() !== "") {
          return [{ id: call.id, label, state: "failed", reason: call.reason }];
        }
      }
      return [{ id: `unknown:${index}:${toolIndex}`, label, state: "unknown" }];
    });
    return [{ tools }];
  });
  const done = value.done === true;
  const stopped = done && (value.stopped === true || value.reason === "stopped");
  const saved = record(value.work) ? readLeadWork({ ...value.work, ms: 0 }) : null;
  const work: LeadWorkNow | null = saved === null ? null : { v: 1, parts: saved.parts, now: record(value.work) && typeof value.work.now === "string" ? value.work.now : null };
  return { steps, done, ...(stopped ? { stopped: true } : {}), ...(work === null ? {} : { work }), ...(typeof value.startedAt === "number" ? { startedAt: value.startedAt } : {}), ...(typeof value.turn === "number" ? { turn: value.turn } : {}), ...(typeof value.stepStartedAt === "number" ? { stepStartedAt: value.stepStartedAt } : {}), ok: done && value.ok === true,
    status: typeof value.status === "string" ? value.status : "", text: typeof value.text === "string" ? value.text : "" };
}

/** The chat room previews the running reply; ordinary refresh reads its saved message. A lost stream never confirms an
 * unfinished call. A reply that ends failed drops its partial text at once (the saved failure shows in its place); one
 * that answered keeps its last words until the saved message replaces them, so the swap doesn't blank. */
export function useLiveReply(chat: BrowserWorkspace["conversation"], watching: boolean, done: () => void): LiveReply | null {
  const [live, setLive] = useState<LiveReply | null>(null);
  const finished = useRef(done);
  finished.current = done;
  const following = useRef(watching);
  following.current = watching;
  const incoming = useRef(false);
  useEffect(() => { incoming.current = false; setLive(null); }, [chat?.sessionId, chat?.taskId, chat?.project]);
  useEffect(() => { if (!watching) setLive(null); }, [watching]);
  // An automatic turn, or a send from another device, can precede the workspace
  // refresh. Keep its first snapshot while checking the current conversation.
  useLiveRoom(chat === null ? null : roomName("chat", null, chat.taskId ? { task: chat.taskId } : { project: chat.project ?? null }), (event, data) => {
    if (chat?.past != null) return;
    if (event === "lost") {
      incoming.current = false;
      if (!following.current) return;
      setLive(previous => previous === null ? null : { ...previous, disconnected: true });
      // Reloading: the saved turn says what became of it.
      finished.current();
      return;
    }
    if (event !== "turn") return;
    const reply = readLiveReply(data);
    if (reply === null) return;
    if (!following.current && !incoming.current && !reply.done) {
      incoming.current = true;
      finished.current();
    }
    if (reply.done) {
      const pending = incoming.current;
      incoming.current = false;
      if (!following.current) {
        setLive(null);
        if (pending) finished.current();
        return;
      }
    }
    setLive(previous => {
      if (previous?.turn !== undefined && reply.turn !== undefined && reply.turn < previous.turn) return previous;
      if (reply.done && (reply.ok || reply.stopped === true) && previous !== null && previous.turn === reply.turn) {
        const work = reply.work !== undefined
          ? { ...reply.work, now: null }
          : previous.work !== undefined ? { ...previous.work, now: null } : undefined;
        return { ...reply, text: reply.text === "" ? previous.text : reply.text, ...(work === undefined ? {} : { work }) };
      }
      return reply;
    });
    if (reply.done) finished.current();
  });
  return watching ? live : null;
}

/** The lead's mark: three bars (the lead chat's avatar beside its name). */
export function ChatMark() {
  return <span className="lc-mark" aria-hidden="true"><i /><i /><i /></span>;
}

function LiveText({ text, writing }: { text: string; writing: boolean }) {
  return <p className="so-live-text" data-live-text>{pieces(text)}{writing && <span className="so-live-caret" aria-hidden="true" />}</p>;
}

/** The lead chat's running answer: its sentences and finished rows so far, the words being written, then one live row. A
 * failed or lost answer never presents its partial words as the answer. */
function LeadLiveReply({ live, leadName }: { live: LiveReply | null; leadName: string }) {
  // Until the first snapshot arrives the answer has still begun: the row is there the moment the message is sent.
  const [sent] = useState(Date.now);
  const parts = live?.work?.parts ?? [], last = parts.at(-1);
  const writing = live?.work !== undefined && live.work.now === null && last?.kind === "say" ? last : null;
  const failed = live?.done === true && !live.ok && live.stopped !== true;
  const words = failed ? "" : (writing !== null ? (writing.text || live?.text) : (live?.work === undefined || live.work.now === null ? live?.text : "")) ?? "";
  const now = live?.disconnected ? "Connection lost — reloading"
    : live?.done ? null
      : live === null ? "Thinking"
        : live.work === undefined ? liveStatusLabel(live.status, "Thinking")
          : live.work.now === null ? "Writing" : liveStatusLabel(live.work.now, "Thinking");
  return <article className="lc-msg lc-lead lc-live so-live-reply" data-live-reply data-live-done={live?.done === true ? "1" : undefined}
    data-live-lost={live?.disconnected === true ? "" : undefined} aria-label={`${leadName} is replying`}>
    <WorkParts parts={writing === null ? parts : parts.slice(0, -1)} />
    {words !== "" && <div className="lc-body"><LiveText text={words} writing={false} /></div>}
    {live?.done === true && live.stopped === true && <p className="lc-stopped" data-stopped-answer>You stopped this answer.</p>}
    {now !== null && <LiveRow label={now} since={live?.disconnected ? undefined : live?.startedAt ?? sent} />}
  </article>;
}

/** The reply being written. `look="lead"` (the lead chat) draws its work as rows (lead-work.tsx); the bubble look, one live
 * status line with the tool steps behind a "Steps" disclosure, stays for the task thread. */
export function LiveReplyBubble({ look = "bubble", ...props }: { live: LiveReply | null; leadName: string; look?: "bubble" | "lead" }) {
  return look === "lead" ? <LeadLiveReply {...props} /> : <TaskLiveReply {...props} />;
}

function TaskLiveReply({ live, leadName }: { live: LiveReply | null; leadName: string }) {
  const steps = live?.steps ?? [];
  const active = !live?.done && !live?.disconnected;
  const start = active ? live?.stepStartedAt : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (start === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  const elapsed = start === undefined ? "" : ` · ${Math.max(0, Math.floor((now - start) / 1000))}s`;
  const tools = steps.flatMap(step => step.tools);
  // A failed reply shows no partial words; a lost connection dims them and never presents them as the answer.
  const text = live?.done && !live.ok ? "" : live?.text ?? "";
  const status = live?.disconnected ? "Connection lost — reloading" : active ? live?.status || "Thinking…" : "";
  const writing = active && text !== "" && status === "Writing…";
  const toolList = tools.length > 0 && <KDisclose summary={`Steps (${tools.length})`}>
    <ul className="so-live-steps" aria-label="Tool steps">
      {tools.map(tool => {
        const state = tool.state === "running" && !active ? "unknown" : tool.state;
        const words = state === "succeeded" ? "Done" : state === "failed" ? "Failed" : state === "running" ? "Running" : "Outcome not reported";
        return <li key={tool.id} data-state={state} data-done={state === "succeeded" ? "true" : "false"}>
          <span className="so-glyph">{state !== "unknown" && <KIcon mark={state === "running" ? VOCABULARY.marks.running :
            state === "succeeded" ? VOCABULARY.marks.passed : VOCABULARY.marks.failed} />}</span>
          <div><span>{tool.label}</span><span className="so-tool-status"> · {words}</span>
            {tool.state === "failed" && <p className="so-tool-reason">{tool.reason}</p>}
          </div>
        </li>;
      })}
    </ul>
  </KDisclose>;
  const lost = live?.disconnected === true ? "" : undefined;
  return <Message from="assistant" className="so-live-reply" data-live-reply data-live-lost={lost}>
    <div className="so-message-label">{leadName}</div>
    <MessageContent>
      {status !== "" && <div className="so-working" role="status" data-live-status>{active && <KIcon mark={VOCABULARY.marks.running} />}{status}{elapsed !== "" && <span aria-hidden="true">{elapsed}</span>}</div>}
      {text !== "" && <LiveText text={text} writing={writing} />}
      {toolList}
    </MessageContent>
  </Message>;
}
