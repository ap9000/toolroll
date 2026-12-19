/** Native React renderer for structured `BrowserReplyBlock[]` (assistant replies, fenced code with Copy, steer comments, queued state, and lead questions). */
import { WAITING_FOR_ANSWER } from "../../lead-work-read.js";
import { Fragment, useContext, useEffect, useRef, useState } from "react";
import type { BrowserReplyBlock, BrowserReplyInline } from "../../browser-workspace.js";
import { keyed } from "../mutation-key.js";
import { FormToken, PostForm } from "./post-form.js";

const LEAD_ASK_OTHER = "Something else";

async function copyClipboardText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

function MoveQueued({ id, move }: { id: number; move: { order: number[]; task: string | null; project: string | null } }) {
  const csrf = useContext(FormToken);
  const [status, setStatus] = useState("");
  const { order, task, project } = move;
  const index = order.indexOf(id);
  const kind = "application/x-toolroll-queued";
  async function reorder(from: number, to: number) {
    if (from < 0 || to < 0 || from === to || to >= order.length || status === "Moving…") return;
    const next = [...order];
    next.splice(to, 0, ...next.splice(from, 1));
    const failed = "Couldn’t move this message. Try again.";
    setStatus("Moving…");
    try {
      const result = await fetch("/engine/chat/reorder", {
        method: "POST", headers: keyed({ "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf }),
        body: JSON.stringify({ csrf, expected: order.join(","), order: next.join(","), ...(task ? { task } : project ? { project } : {}) }),
      });
      const reply = await result.json().catch(() => null);
      // A restarted session also returns 409. Only the reorder handler returns { ok: false }.
      if (result.status === 409 && reply?.ok === false) setStatus("Queue changed. Check the order.");
      else if (result.redirected || [401, 403, 409].includes(result.status)) {
        return setStatus("Access denied. Reconnect to Toolroll and try again.");
      } else if (!result.ok || reply?.ok !== true) return setStatus(failed);
      else setStatus("");
      window.dispatchEvent(new Event("toolroll-queue-changed"));
    } catch { setStatus(failed); }
  }
  return <span draggable onDragStart={event => event.dataTransfer.setData(kind, String(id))}
    onDragOver={event => { if (event.dataTransfer.types.includes(kind)) event.preventDefault(); }}
    onDrop={event => {
      event.preventDefault();
      void reorder(order.indexOf(Number(event.dataTransfer.getData(kind))), index);
    }}>
    Queued {index + 1} of {order.length}
    <button type="button" className="quiet" disabled={index === 0} onClick={() => void reorder(index, index - 1)}>Earlier</button>
    <button type="button" className="quiet" disabled={index === order.length - 1} onClick={() => void reorder(index, index + 1)}>Later</button>
    {status && <span role="status">{status}</span>}
  </span>;
}

function ReplyInlines({ pieces }: { pieces: readonly BrowserReplyInline[] }) {
  return <>{pieces.map((piece, index) => {
    switch (piece.kind) {
      case "text": return <Fragment key={index}>{piece.text}</Fragment>;
      case "bold": return <strong key={index}>{piece.text}</strong>;
      case "code": return <code key={index}>{piece.text}</code>;
      case "link": return <a key={index} href={piece.url} rel="noopener noreferrer" target="_blank">{piece.label}</a>;
    }
  })}</>;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [label, setLabel] = useState<"Copy" | "Copied" | "Couldn't copy">("Copy");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void copyClipboardText(code).then(ok => {
      setLabel(ok ? "Copied" : "Couldn't copy");
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setLabel("Copy"), 1600);
    });
  };
  return <div className="lc-code">
    <button type="button" className="lc-codecopy" data-code-copy aria-label="Copy code" onClick={copy}>{label}</button>
    <pre className="chat-code" data-lang={lang === "" ? undefined : lang}><code>{code}</code></pre>
  </div>;
}

function BlockNode({ block }: { block: BrowserReplyBlock }) {
  switch (block.kind) {
    case "paragraph":
      return <p>{block.lines.map((line, index) => <Fragment key={index}>{index > 0 && <br />}<ReplyInlines pieces={line} /></Fragment>)}</p>;
    case "list":
      return block.ordered
        ? <ol>{block.items.map((item, index) => <li key={index} value={item.value}><ReplyInlines pieces={item.pieces} /></li>)}</ol>
        : <ul>{block.items.map((item, index) => <li key={index}><ReplyInlines pieces={item.pieces} /></li>)}</ul>;
    case "code":
      return <CodeBlock lang={block.lang} code={block.code} />;
    case "steer":
      return <div className="chat-steer" data-steer-comment="">
        <p className="chat-steer-ref">{block.path}:{block.line}{block.removed ? " · removed line" : ""} · run #{block.run}</p>
        {block.code !== "" && <pre className="chat-steer-code"><code>{block.code}</code></pre>}
        <p className="chat-steer-note" style={{ whiteSpace: "pre-wrap" }}>{block.comment}</p>
      </div>;
    case "queued":
      if (block.status === "queued") {
        return <div className="so-queued" data-queued={block.messageId} data-queue-state="queued">
          {block.move ? <MoveQueued id={block.messageId} move={block.move} /> : <span className="so-queued-state">{block.detail === WAITING_FOR_ANSWER ? WAITING_FOR_ANSWER : "Queued"}</span>}
          {block.detail && block.detail !== WAITING_FOR_ANSWER && <> · {block.detail}</>}
          {block.removeAction !== null && <PostForm action={block.removeAction} className="inline">
            {block.returnTo !== null && <input type="hidden" name="return" value={block.returnTo} />}
            <button type="submit" className="so-queued-remove quiet">Remove</button>
          </PostForm>}
        </div>;
      }
      if (block.status === "starting") {
        return <div className="so-queued" data-queued={block.messageId} data-queue-state="starting">
          <span className="so-queued-state">Starting</span>
        </div>;
      }
      if (block.status === "cancelled" || block.status === "failed") {
        return <div className="so-queued" data-queued={block.messageId} data-queue-state={block.status}>
          <span className="so-queued-state">Not sent</span> · {block.detail}
        </div>;
      }
      return <div className="so-queued" data-queued={block.messageId} data-queue-state="uncertain">
        <span className="so-queued-state">Not confirmed</span> · {block.detail}
      </div>;
    case "ask":
      if (block.stale) {
        return <div className="so-owner-ask" data-ask={block.turn} data-ask-stale="">
          <p className="so-owner-ask-question"><strong>{block.question}</strong></p>
          <p className="so-owner-ask-stale">Out of date: the task changed after this was asked. Its status above says what it needs now.</p>
        </div>;
      }
      if (!block.open) {
        return <div className="so-owner-ask" data-ask={block.turn}>
          <p className="so-owner-ask-question"><strong>{block.question}</strong></p>
        </div>;
      }
      return <div className="so-owner-ask" data-ask={block.turn}>
        <p className="so-owner-ask-question"><strong>{block.question}</strong></p>
        <div className="so-owner-ask-options" role="group" aria-label="Answer options">
          {block.options.map(option => <PostForm key={option} action="/chat" className="inline">
            {block.task !== null && <input type="hidden" name="task" value={block.task} />}
            {block.task === null && block.project !== null && <input type="hidden" name="project" value={block.project} />}
            <button type="submit" name="message" value={option} className="so-suggestion quiet">{option}</button>
          </PostForm>)}
          <label htmlFor={block.composerId} className="so-suggestion so-owner-ask-other">{LEAD_ASK_OTHER}</label>
        </div>
      </div>;
  }
}

export function ReplyBlocks({ blocks, wrapCopy = false }: { blocks: readonly BrowserReplyBlock[]; wrapCopy?: boolean }) {
  if (blocks.length === 0) return null;
  if (!wrapCopy) return <>{blocks.map((block, index) => <BlockNode key={index} block={block} />)}</>;
  const prose = blocks.filter(block => block.kind === "paragraph" || block.kind === "list" || block.kind === "code");
  const trailing = blocks.filter(block => block.kind !== "paragraph" && block.kind !== "list" && block.kind !== "code");
  return <>
    {prose.length > 0 && <div className="chat-copy">{prose.map((block, index) => <BlockNode key={index} block={block} />)}</div>}
    {trailing.map((block, index) => <BlockNode key={`t-${index}`} block={block} />)}
  </>;
}
