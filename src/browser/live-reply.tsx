import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import type { LeadLiveTool } from "../lead-progress.js";
import { replyPieces } from "../reply-shape.js";
import { VOCABULARY } from "../design/vocabulary.js";
import { KDisclose, KIcon } from "./ui/kit/index.js";
import { roomName, useLiveRoom } from "./live.js";
import { Message, MessageContent } from "./ui/conversation.js";

type LiveTool = LeadLiveTool | { id: string; label: string; state: "unknown" };
/** A running reply as the chat room says it (live-reply.ts on the server): its tools per step, one status line, and the
 * partial text, already settled, checked and shaped there. `ok` is the turn's outcome once `done`. */
export type LiveReply = { turn?: number; stepStartedAt?: number; steps: { tools: LiveTool[] }[]; status: string; text: string; done: boolean; ok: boolean; disconnected?: boolean };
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
  return { steps, done, ...(typeof value.turn === "number" ? { turn: value.turn } : {}), ...(typeof value.stepStartedAt === "number" ? { stepStartedAt: value.stepStartedAt } : {}), ok: done && value.ok === true,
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
      return reply.done && reply.ok && reply.text === "" && previous && previous.turn === reply.turn
        ? { ...reply, text: previous.text } : reply;
    });
    if (reply.done) finished.current();
  });
  return watching ? live : null;
}

/** The lead's mark: three bars (the lead chat's avatar beside its name). */
export function ChatMark() {
  return <span className="lc-mark" aria-hidden="true"><i /><i /><i /></span>;
}

/** Shaped partial text through the same pieces a saved reply is drawn from (reply-shape.ts), as React text: bold
 * anchors, inline code and labelled links; fenced code stays as written. */
function LiveText({ text, writing }: { text: string; writing: boolean }) {
  const parts: ReactNode[] = replyPieces(text).map((piece, index) =>
    piece.kind === "bold" ? <strong key={index}>{piece.text}</strong>
      : piece.kind === "code" ? <code key={index}>{piece.text}</code>
        : piece.kind === "link" ? <a key={index} href={piece.url} rel="noopener noreferrer" target="_blank">{piece.label}</a>
          : piece.text);
  return <p className="so-live-text" data-live-text>{parts}{writing && <span className="so-live-caret" aria-hidden="true" />}</p>;
}

/** The reply being written: one live status line, the partial text, and the tool steps behind a "Steps" disclosure.
 * `look="lead"` (the lead chat): the lead's own style — mark and name, plain text, three-dot status (still under reduced
 * motion); the bubble look stays for the task thread. */
export function LiveReplyBubble({ live, leadName, look = "bubble" }: { live: LiveReply | null; leadName: string; look?: "bubble" | "lead" }) {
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
  if (look === "lead") {
    const line = status !== "" && <span className="so-working lc-thinking" role="status" data-live-status>{active && <KIcon mark={VOCABULARY.marks.running} />}{status}{elapsed !== "" && <span aria-hidden="true">{elapsed}</span>}</span>;
    const nothingYet = tools.length === 0 && text === "";
    return <article className="lc-msg lc-lead lc-live so-live-reply" data-live-reply data-live-lost={lost} aria-label={`${leadName} is replying`}>
      <header className="lc-who"><ChatMark /><b>{leadName}</b>{nothingYet && line}</header>
      {!nothingYet && <div className="lc-body">
        {line}
        {text !== "" && <LiveText text={text} writing={writing} />}
        {toolList}
      </div>}
    </article>;
  }
  return <Message from="assistant" className="so-live-reply" data-live-reply data-live-lost={lost}>
    <div className="so-message-label">{leadName}</div>
    <MessageContent>
      {status !== "" && <div className="so-working" role="status" data-live-status>{active && <KIcon mark={VOCABULARY.marks.running} />}{status}{elapsed !== "" && <span aria-hidden="true">{elapsed}</span>}</div>}
      {text !== "" && <LiveText text={text} writing={writing} />}
      {toolList}
    </MessageContent>
  </Message>;
}
