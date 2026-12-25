import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { LineSteer, steerMessage, type SteerLine } from "../line-steer.js";
import { patchRows } from "../quote-selection.js";
import { KButton } from "../ui/kit/index.js";
import type { BrowserDirectChatDetailView } from "../views/extra-types.js";
import { directDraftKey, makeHex32RequestId } from "./helpers.js";

type Diff = BrowserDirectChatDetailView["diff"];
type Comment = SteerLine & { note: string; snapshot: string };
type Batch = { comments: Comment[]; request: string };
export type CommentSender = (message: string, request: string) => Promise<string | null>;

// A change indicator for the visible patch. Keep only the lines the person quoted in session storage.
export function snapshotOf(diff: Pick<Diff, "diffText" | "changedFiles">) {
  const text = JSON.stringify([diff.changedFiles, diff.diffText]);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return text.length + "-" + hash;
}

export function commentMessages(comments: Comment[], current: string) {
  return comments.map(({ path, line, code, side, note, snapshot }) =>
    steerMessage({ path, line, code, side, note, changed: snapshot !== current }));
}

// Keep the patch as one text node for file jumps, copying and Quote in message. Only mount visible pins.
function CommentGutter({ pre, text }: { pre: RefObject<HTMLPreElement | null>; text: string }) {
  const rows = useMemo(() => patchRows(text), [text]);
  const [view, setView] = useState({ top: 0, height: 0, step: 0 });
  useLayoutEffect(() => {
    const el = pre.current;
    if (!el) return;
    const read = () => setView({ top: el.scrollTop, height: el.clientHeight, step: parseFloat(getComputedStyle(el).lineHeight) });
    read();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    observer?.observe(el);
    el.addEventListener("scroll", read);
    return () => { observer?.disconnect(); el.removeEventListener("scroll", read); };
  }, [pre, text]);
  const { top, height, step } = view;
  if (!step || !height) return null;
  const first = Math.floor(top / step);
  return <span className="dc-pins" style={{ height }}>
    {rows.slice(first, Math.ceil((top + height) / step)).map((row, i) => row && (
      <button type="button" key={first + i} className="pick-line" data-path={row.path} data-code={row.text}
        data-line={row.next || row.old} data-side={row.next ? "new" : "old"}
        title="Comment on this line" aria-label={`Comment on ${row.next ? "" : "removed "}line ${row.next || row.old} of ${row.path}`}
        style={{ top: (first + i) * step - top, height: step }}>{row.next || row.old}</button>
    ))}
  </span>;
}

export function DiffComments({ thread, diff, pre, open, send, blocked }: {
  thread: string; diff: Diff; pre: RefObject<HTMLPreElement | null>; open: boolean; send: CommentSender | null; blocked: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const key = directDraftKey(thread) + ":comments";
  const [batch, setBatch] = useState<Batch | null>(null);
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const snapshot = useMemo(() => snapshotOf(diff), [diff]);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (saved && Array.isArray(saved.comments) && saved.comments.length && saved.comments.every((c: Comment) =>
        typeof c.path === "string" && typeof c.note === "string" && typeof c.code === "string" &&
        typeof c.snapshot === "string" && Number.isSafeInteger(c.line) && c.line > 0 && (c.side === "old" || c.side === "new")) && /^[a-f0-9]{32}$/.test(saved.request)) setBatch(saved);
    } catch { /* Storage unavailable. */ }
  }, [key]);
  function save(comments: Comment[]) {
    const next = comments.length ? { comments, request: makeHex32RequestId() } : null;
    setBatch(next);
    setSent(false);
    setProblem("");
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch { setProblem("Keep this page open. The comments couldn’t be saved."); }
  }
  const comments = batch?.comments ?? [];
  const messages = commentMessages(comments, snapshot);
  const message = messages.join("\n\n");
  const over = message.length > 20000;
  async function submit() {
    if (!send || !batch || editing || busy || blocked || over || diff.unread) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await send(message, batch.request);
      if (result === null) { save([]); setSent(true); }
      else setProblem(result);
    } finally { setBusy(false); }
  }
  return <div ref={host} className="dc-comments">
    {diff.diffText && <details className="dc-diff-fold" open>
      <summary>Diff</summary>
      <div className="dc-patch">
        <pre ref={pre} className="k-mono dc-diff-pre" data-direct-chat-diff="" tabIndex={0} aria-label="Current diff">
          {diff.diffText}{diff.truncated ? "\n… (shortened)" : ""}
        </pre>
        {send && open && !busy && !over && !diff.unread && <CommentGutter pre={pre} text={diff.diffText} />}
      </div>
    </details>}
    <div className="dc-editor" />
    {send && <LineSteer host={host} maxChars={20000} direct={{ snapshot, editing: setEditing, add: c => save([...comments, c]) }} />}
    {sent && !editing && <p role="status">Comments added to chat.</p>}
    {send && batch && <section aria-label="Comments" className="dc-pending">
      {messages.map((text, index) => <div key={index}>
        <span>{text}</span>
        <KButton variant="ghost" sm iconOnly="x" label="Remove comment" disabled={busy}
          onClick={() => save(comments.filter((_, i) => index !== i))} />
      </div>)}
      {over && <p role="alert">Remove a comment to fit one message.</p>}
      {problem && <p role="alert">{problem}</p>}
      <KButton sm label={busy ? "Sending…" : messages.length === 1 ? "Send comment" : "Send comments"}
        disabled={editing || busy || blocked || over || diff.unread} onClick={() => void submit()} />
    </section>}
  </div>;
}
