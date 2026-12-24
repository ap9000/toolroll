/** The lead chat (/chat and the Ask panel beside a page): the thread, the live reply and the composer, in the revamp's
 * chat look (DESIGN.md "Composer"; prototype pages/setup.js chatView). Yours: a soft bubble on the right, its
 * time and Edit below it. The lead's: plain text under its mark and name, code blocks with Copy, what it proposed as
 * slim rows, then Copy and Retry. Sending, the receipt and the queue are useWorkspace's (app.tsx), unchanged. */
import { stopLeadTurn, useTurnEscape } from "./turn-escape.js";
import { Fragment, useContext, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import type { BrowserCatchUpBrief, BrowserChatControls, BrowserMessage, BrowserReplyBlock, BrowserReplyInline, BrowserWorkspace } from "../browser-workspace.js";
import { WAITING_FOR_ANSWER } from "../lead-work-read.js";
import { CardBody, FormToken, PostForm, ReplyBlocks } from "./ui/index.js";
import { WorkflowReviews } from "./workflow-button.js";
import { ActionCards, CHAT_COMMANDS } from "./chat-cards.js";
import { returnSends } from "./return-sends.js";
import { FirstRequest, FirstRun, withSuggestion } from "./first-run.js";
import { ChatMark, LiveReplyBubble, useLiveReply } from "./live-reply.js";
import { joinedMessageIds, WorkFold, WorkParts, workTime } from "./lead-work.js";
import { LeadScroll } from "./lead-scroll.js";
import { KButton, KComposer, KDisclose, KLinkButton, KOverlay, KPageHeader, useKMenu, type KComposerAttachment } from "./ui/kit/index.js";
import { fullWhen, shortWhen } from "../when.js";
import type { useWorkspace } from "./app.js";
import { renderNow, renderZone } from "./render-env.js";
import { ATTACHMENT_ACCEPT, formatAttachmentBytes, uploadChatAttachment, validateAttachmentFile } from "./chat-attachments.js";
import { makePastedSnippetFile, newestOperatorMessageId, takeBackRemainingMs } from "./smart-composer.js";
import { takeBackMessage, type ChatAttachment } from "./workspace-client.js";
import { keyed } from "./mutation-key.js";
import { ReplyPages, ReplyPageBatch } from "./reply-pages.js";
import { advanceHistory, finishHistory, type ThreadHistory, MessageRow, mergeThreadItems, threadItemsOf, ThreadView, type ReadMark, type ThreadItem } from "./thread-view.js";

type Controller = ReturnType<typeof useWorkspace>;

/** What to ask first, by the page the Ask panel sits beside. A trailing
 * space means the words start a message for the person to finish. */
const DOCKED_SUGGESTIONS: Record<string, { title: string; hint: string; placeholder: string; suggestions: string[] }> = {
  task: { title: "Ask about this task", hint: "Questions, changes and next steps. Actions come back as cards you confirm.", placeholder: "Ask about this task…",
    suggestions: ["Where does this task stand?", "Move this forward", "Request changes: "] },
  result: { title: "Ask about this result", hint: "Ask what changed or why, or request a revision. Actions come back as cards you confirm.", placeholder: "Ask about this result…",
    suggestions: ["Summarize what changed", "What does the check log say?", "Request changes: "] },
  tasks: { title: "Ask about this project", hint: "Plan work, file tasks and check progress. Actions come back as cards you confirm.", placeholder: "Ask about this project…",
    suggestions: ["What needs my attention here?", "What should we build next?", "File a task: "] },
};

/** The words a thread replaced by a change in reachable projects (mate arc ruling 9) sit above this line. */
export const REPLACED_THREAD_DIVIDER = "New conversation — the projects I can reach changed";

const STOPPED_ANSWER = "You stopped this answer.";
const OLD_QUEUED_NOTICE = "Queued: it goes to the lead when it finishes.";

/** Delivery wording under a waiting message: "Will be read next" unless the server gave a specific reason it must wait. */
export function queuedDeliveryWords(detail: string): string {
  const trimmed = detail.trim();
  if (trimmed === "" || trimmed === WAITING_FOR_ANSWER || /^the lead is still answering\b/i.test(trimmed)) return "Will be read next";
  return trimmed;
}

/** Delivery wording for a cancelled or failed queue row: say "Not sent" only when the server says so, without doubling it. */
function deliveryFailureWords(detail: string): { notSent: boolean; text: string } {
  const trimmed = detail.trim();
  if (trimmed === "") return { notSent: true, text: "Not sent." };
  const stripped = trimmed.replace(/^not sent(?:\s*[:·—-]\s*)?/i, "");
  if (stripped !== trimmed) {
    return { notSent: true, text: stripped === "" ? "Not sent." : `Not sent: ${stripped}` };
  }
  if (/\bnot sent\b/i.test(trimmed)) return { notSent: true, text: trimmed };
  return { notSent: false, text: trimmed };
}

function inlineText(pieces: readonly BrowserReplyInline[]): string {
  return pieces.map(piece => piece.kind === "link" ? piece.label : piece.text).join("");
}

function isStoppedText(text: string): boolean {
  const clean = text.trim();
  return clean === STOPPED_ANSWER || clean === "You stopped this answer";
}

/** Separate trailing "You stopped this answer." from a stopped answer's body blocks so it draws in quiet text. */
function splitStoppedNotice(blocks: readonly BrowserReplyBlock[], text: string): { blocks: BrowserReplyBlock[]; stopped: boolean } {
  if (isStoppedText(text)) {
    return { blocks: blocks.filter(block => block.kind !== "paragraph"), stopped: true };
  }
  if (blocks.length === 0) return { blocks: [], stopped: false };
  const last = blocks[blocks.length - 1]!;
  if (last.kind === "paragraph" && last.lines.length > 0) {
    const whole = last.lines.map(inlineText).join("\n").trim();
    if (isStoppedText(whole)) {
      return { blocks: blocks.slice(0, -1), stopped: true };
    }
    const tail = inlineText(last.lines[last.lines.length - 1]!).trim();
    if (last.lines.length > 1 && isStoppedText(tail)) {
      return {
        blocks: [...blocks.slice(0, -1), { ...last, lines: last.lines.slice(0, -1) }],
        stopped: true,
      };
    }
  }
  return { blocks: [...blocks], stopped: false };
}

type QueuedBlock = Extract<BrowserReplyBlock, { kind: "queued" }>;

function queuedBlockOf(message: BrowserMessage): QueuedBlock | null {
  for (const block of message.blocks) {
    if (block.kind === "queued") return block;
  }
  return null;
}

function isWaitingMessage(message: BrowserMessage): boolean {
  if (message.role !== "operator") return false;
  const queued = queuedBlockOf(message);
  return queued !== null && (queued.status === "queued" || queued.status === "starting");
}

/** How long a reply took after the message it answers ("40 s", "2 min"), or null when it doesn't answer the message
 * just before it, or took an hour or more (it waited, so the time says nothing about the work). */
export function replyTook(message: BrowserMessage, before: BrowserMessage | undefined): string | null {
  if (message.role !== "assistant" || before?.role !== "operator") return null;
  const ms = Date.parse(message.createdAt) - Date.parse(before.createdAt);
  if (!Number.isFinite(ms) || ms < 0 || ms >= 60 * 60_000) return null;
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

/** The question a lead message answers: the nearest of the person's own messages before it. */
export function questionBefore(messages: readonly BrowserMessage[], index: number): string | null {
  for (let at = index - 1; at >= 0; at--) if (messages[at]!.role === "operator") return messages[at]!.text.trim() || null;
  return null;
}

/** A suggestion's words as a pill: words the person finishes (a trailing colon or "for") read with "…". */
export const pillWords = (text: string): string => text.trim().replace(/:$/, "…").replace(/ (for|to)$/, " $1…");

function When({ at }: { at: string }) {
  const zone = renderZone();
  return <time className="lc-time" dateTime={at} title={fullWhen(at, zone)}>{shortWhen(at, renderNow(), zone)}</time>;
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/** A message act whose outcome shows on its own face for a moment ("Copied", "Couldn't copy"): never a toast. */
function FaceButton({ label, act, ariaLabel }: { label: string; act: () => Promise<string | null>; ariaLabel: string }) {
  const [face, setFace] = useState<string | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <KButton variant="ghost" sm className="lc-act" aria-label={face ?? ariaLabel} label={face ?? label} onClick={() => {
    void act().then(said => {
      if (said === null) return;
      setFace(said);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setFace(null), 1600);
    });
  }} />;
}

type TakeBackAction = {
  remainingSeconds: number;
  busy: boolean;
  error: string | null;
  onTakeBack: () => void;
};

function MoveQueuedQuiet({ id, move, words }: { id: number; move: NonNullable<QueuedBlock["move"]>; words: string }) {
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
        method: "POST",
        headers: keyed({ "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf }),
        body: JSON.stringify({ csrf, expected: order.join(","), order: next.join(","), ...(task ? { task } : project ? { project } : {}) }),
      });
      const reply = await result.json().catch(() => null);
      if (result.status === 409 && reply?.ok === false) setStatus("Queue changed. Check the order.");
      else if (result.redirected || [401, 403, 409].includes(result.status)) {
        return setStatus("Access denied. Reconnect to Toolroll and try again.");
      } else if (!result.ok || reply?.ok !== true) return setStatus(failed);
      else setStatus("");
      window.dispatchEvent(new Event("toolroll-queue-changed"));
    } catch { setStatus(failed); }
  }
  return <span className="lc-delivery-move" draggable onDragStart={event => event.dataTransfer.setData(kind, String(id))}
    onDragOver={event => { if (event.dataTransfer.types.includes(kind)) event.preventDefault(); }}
    onDrop={event => {
      event.preventDefault();
      void reorder(order.indexOf(Number(event.dataTransfer.getData(kind))), index);
    }}>
    <span className="lc-delivery-words">{words}</span>
    <button type="button" className="lc-delivery-act" disabled={index === 0} onClick={() => void reorder(index, index - 1)}>Earlier</button>
    <button type="button" className="lc-delivery-act" disabled={index === order.length - 1} onClick={() => void reorder(index, index + 1)}>Later</button>
    {status && <span role="status">{status}</span>}
  </span>;
}

function QueuedDelivery({ block }: { block: QueuedBlock }) {
  if (block.status === "queued") {
    const words = queuedDeliveryWords(block.detail);
    return <div className="lc-delivery" data-queued={block.messageId} data-queue-state="queued">
      {block.move
        ? <MoveQueuedQuiet id={block.messageId} move={block.move} words={words} />
        : <span className="lc-delivery-words">{words}</span>}
      {block.removeAction !== null && <PostForm action={block.removeAction} className="inline">
        {block.returnTo !== null && <input type="hidden" name="return" value={block.returnTo} />}
        <button type="submit" className="so-queued-remove lc-delivery-act">Remove</button>
      </PostForm>}
    </div>;
  }
  if (block.status === "starting") {
    return <div className="lc-delivery" data-queued={block.messageId} data-queue-state="starting">
      <span className="lc-delivery-words">Starting</span>
    </div>;
  }
  if (block.status === "cancelled" || block.status === "failed") {
    const outcome = deliveryFailureWords(block.detail);
    return <div className={outcome.notSent ? "lc-delivery lc-delivery-not-sent" : "lc-delivery"} data-queued={block.messageId} data-queue-state={block.status}>
      <span className="lc-delivery-words">{outcome.text}</span>
    </div>;
  }
  return <div className="lc-delivery" data-queued={block.messageId} data-queue-state="uncertain">
    <span className="lc-delivery-words">Not confirmed{block.detail ? ` · ${block.detail}` : ""}</span>
  </div>;
}

function YourMessage({ message, onEdit, takeBack = null, arrived = false }: {
  message: BrowserMessage;
  onEdit: (() => void) | null;
  takeBack?: TakeBackAction | null;
  arrived?: boolean;
}) {
  const attachments = (message as BrowserMessage & { attachments?: readonly ChatAttachment[] }).attachments ?? [];
  const queued = queuedBlockOf(message);
  const waiting = queued !== null && (queued.status === "queued" || queued.status === "starting");
  const contentBlocks = queued === null ? message.blocks : message.blocks.filter(block => block.kind !== "queued");
  const classes = `lc-msg lc-you${waiting ? " lc-waiting" : ""}${arrived ? " lc-new" : ""}`;
  return <article className={classes} data-message-id={message.id} data-waiting-message={waiting ? "" : undefined} aria-label="You">
    {attachments.length > 0 && <ul className="lc-msg-files" aria-label="Attachments" data-message-attachments>
      {attachments.map(one => <li key={one.id} className="lc-msg-file">
        <span className="lc-msg-file-name" title={one.filename}>{one.filename}</span>
        <span className="lc-msg-file-size">{formatAttachmentBytes(one.bytes)}</span>
      </li>)}
    </ul>}
    {contentBlocks.length > 0 && <div className="lc-bubble"><ReplyBlocks blocks={contentBlocks} /></div>}
    {queued !== null && <QueuedDelivery block={queued} />}
    {!waiting && <div className={takeBack ? "lc-meta lc-meta-undo" : "lc-meta"}><When at={message.createdAt} />
      {takeBack && <KButton variant="ghost" sm className="lc-act lc-take-back" data-take-back=""
        disabled={takeBack.busy}
        label={takeBack.busy ? "Taking back…" : `Take back`}
        title={`Take back this message (${takeBack.remainingSeconds}s left)`}
        aria-label={`Take back message (${takeBack.remainingSeconds} seconds left)`}
        onClick={takeBack.onTakeBack} />}
      {onEdit && <KButton variant="ghost" sm className="lc-act" label="Edit" aria-label="Edit: put these words back in the message box" onClick={onEdit} />}
    </div>}
    {takeBack?.error && <p className="lc-said k-err" role="alert">{takeBack.error}</p>}
  </article>;
}

function LeadMessage({ message, workspace, onChanged, took, retry, readOnly = true, arrived = false }: { readOnly?: boolean; message: BrowserMessage; workspace: BrowserWorkspace; onChanged: () => void; took: string | null; retry: (() => Promise<string | null>) | null; arrived?: boolean }) {
  const [retryError, setRetryError] = useState<string | null>(null);
  const name = workspace.leadName ?? "Toolroll";
  const { blocks: bodyBlocks, stopped } = splitStoppedNotice(message.blocks, message.text);
  const reply = <article className={arrived ? "lc-msg lc-lead lc-new" : "lc-msg lc-lead"} data-message-id={message.id} aria-label={name}>
    {message.automatic && <header className="lc-who"><ChatMark /><b>{message.updateTitle ?? "Automatic update"}</b><When at={message.createdAt} /></header>}
    {message.work && <WorkParts parts={message.work.parts} />}
    {!message.work && message.activity && <div className="lc-activity" data-activity><span>{took === null ? "Worked" : `Worked ${took}`}</span>
      <KDisclose summary="Details"><span className="lc-activity-counts">{message.activity.replace(/ · \d+% cached\b/, "").split("\n").map((line, index) => <span key={index} className="block break-words">{line}</span>)}</span></KDisclose></div>}
    {bodyBlocks.length > 0 && <div className="lc-body"><ReplyBlocks blocks={bodyBlocks} wrapCopy /></div>}
    {stopped && <p className="lc-stopped" data-stopped-answer>{STOPPED_ANSWER}</p>}
    {message.pageRefs && <ReplyPages refs={message.pageRefs} />}
    {message.cards.length > 0 && <ActionCards look="row" cards={message.cards} csrf={workspace.csrf} onChanged={onChanged} readOnly={readOnly} />}
    {message.work && message.work.parts.length > 0 && !stopped && <p className="lc-row lc-took" data-worked>Worked for {workTime(message.work.ms)}</p>}
    {(!readOnly || !message.automatic) && <div className="lc-meta">
      {!message.automatic && <When at={message.createdAt} />}
      {!readOnly && <><FaceButton label="Copy" ariaLabel={`Copy ${name}'s answer`} act={async () => (await copyText(message.text)) ? "Copied" : "Couldn't copy"} />
      {retry && <FaceButton label="Retry" ariaLabel="Retry: ask the same question again" act={async () => { const said = await retry(); setRetryError(said); return said === null ? "Sent" : null; }} />}</>}
    </div>}
    {retryError !== null && <p className="lc-said k-err" role="alert">{retryError}</p>}
  </article>;
  // A routine update is one line; its words open under it.
  if (message.work?.fold) return <article className={arrived ? "lc-msg lc-lead lc-new" : "lc-msg lc-lead"} data-message-id={message.id} data-routine-update aria-label="Automatic update">
    {message.pageRefs && <ReplyPages refs={message.pageRefs} />}
    <WorkFold label={message.work.fold} after={<When at={message.createdAt} />}><ReplyBlocks blocks={message.blocks} /></WorkFold>
  </article>;
  return message.earlierUpdate ? <KDisclose summary="Earlier updates">{reply}</KDisclose> : reply;
}

function CatchUpBrief({ catchUp }: { catchUp: BrowserCatchUpBrief }) {
  const hasAny = catchUp.brief !== null || catchUp.coordinatorProposals.length > 0;
  if (!hasAny) return null;
  return <div className="so-catch-up lc-brief">
    {catchUp.brief !== null && <section className="lead-brief" aria-label="Project catch-up" data-brief="">
      <h2>Catch up</h2>
      {catchUp.brief.groups.length === 0 ? <p className="meta">Nothing needs you right now.</p> : catchUp.brief.groups.map(group => (
        <section key={group.title}>
          <h3>{group.title}</h3>
          <ul>
            {group.entries.map(one => <li key={one.rootId}>
              <a href={`/chat?task=${encodeURIComponent(one.rootId)}`}>{one.title}</a>
              {one.chipWords !== null && <span className={`lead-brief-state lead-brief-state--${one.state}`}>{one.chipWords}</span>}
              {one.detail !== null && <span className="lead-brief-detail">{one.detail}</span>}
              {one.nextAction !== null && <a className="lead-brief-act button-link" href={one.nextAction.href} data-catch-up-action="">{one.nextAction.label}</a>}
            </li>)}
          </ul>
        </section>
      ))}
      {catchUp.brief.seeAll && <a href="/">See all tasks</a>}
    </section>}
    {catchUp.coordinatorProposals.length > 0 && <>
      <h2>Proposed by coordinators <span className="meta">{catchUp.coordinatorProposals.length}</span></h2>
      <div className="coordinator-proposals">
        {catchUp.coordinatorProposals.map(one => {
          const { card } = one;
          const stateClass = card.state === "confirmed" ? "badge-done" : card.state === "refused" ? "badge-failed" : "";
          const badgeWords = card.state.charAt(0).toUpperCase() + card.state.slice(1);
          return <article key={card.id} className={`card proposal proposal-${card.kind} ${card.state}`} data-card-kind={card.kind}>
            <header className="proposal-head">
              <span><strong>{card.label}</strong><small>proposed by {one.byName} · {one.byAgo}</small></span>
              <span className={`badge ${stateClass}`}>{badgeWords}</span>
            </header>
            <CardBody blocks={card.body} className="proposal-body" />
            <footer className="proposal-actions">
              {card.state === "pending" && !one.inert && card.primary?.kind === "confirm" && <div className="acts">
                <PostForm action={`/proposals/${card.id}/confirm`} className="inline">
                  {one.returnTo !== null && <input type="hidden" name="return" value={one.returnTo} />}
                  {card.primary.irreversible && <label className="inline-confirm"><input type="checkbox" name="confirm" value="yes" required /> I understand this cannot be undone</label>}
                  <button type="submit">{card.primary.label}</button>
                </PostForm>
                {card.dismissable && <PostForm action={`/proposals/${card.id}/dismiss`} className="inline">
                  {one.returnTo !== null && <input type="hidden" name="return" value={one.returnTo} />}
                  <button type="submit" className="quiet">Dismiss</button>
                </PostForm>}
              </div>}
              {card.state === "pending" && !one.inert && card.primary?.kind === "link" && <a className="button-link" href={card.primary.href}>{card.primary.label}</a>}
              {card.state === "pending" && one.inert && card.note !== null && <p className="meta proposal-wait">{card.note}</p>}
              {card.state === "confirmed" && <p className="done">{card.said ?? "confirmed"}{card.links.map(link => <Fragment key={link.href}> — <a href={link.href}>{link.label}</a></Fragment>)}</p>}
              {card.state === "refused" && <p className="refused">{card.said ?? "refused"}</p>}
            </footer>
          </article>;
        })}
      </div>
    </>}
  </div>;
}

function ChatControls({ controls }: { controls: BrowserChatControls }) {
  return <div className="lc-settings">
    {controls.follow !== null && <details className="lead-follow">
      <summary>Automatic crew updates{controls.follow.enabled ? " · On" : ""}</summary>
      <p className="meta">{controls.follow.detail}</p>
      <PostForm action="/chat/mate/follow">
        <input type="hidden" name="return" value={controls.returnTo} />
        <input type="hidden" name="enabled" value={controls.follow.enabled ? "no" : "yes"} />
        {!controls.follow.enabled && <p>The lead responds when results or decisions arrive. Uses this conversation’s {controls.subscription ? "membership usage, with no dollar maximum" : "remaining spend allowance"}{controls.dailyTurns > 0 ? " and daily turn limit" : ""}. Existing task approvals still apply.</p>}
        <button type="submit" className="quiet">{controls.follow.enabled ? "Pause updates" : "Enable updates"}</button>
      </PostForm>
    </details>}
    <details className="chat-limits chat-session-details">
      <summary>Conversation details<span className="meta">{controls.subscription ? "membership" : controls.provider}</span></summary>
      <div className="chat-budget">
        <span className="mono">{controls.provider} · {controls.model}</span>
        <span>{controls.dailyTurns > 0 ? `${controls.turnsToday} / ${controls.dailyTurns} turns today` : `${controls.turnsToday} turns today · no daily limit`}</span>
        {controls.subscription
          ? <span>membership login · no dollar limit</span>
          : <>
            <span>this conversation: {controls.spentWords} of {controls.ceilingWords}</span>
            <span>this week {controls.weeklySpentWords} of {controls.weeklyCeilingWords}</span>
          </>}
      </div>
      {controls.startedAt === null
        ? <p className="meta">No conversation yet. Send a message to start one.</p>
        : <>
          <p className="meta">Started {controls.startedAt}. It stays open until you end it; only bounded recent context is sent to the model.</p>
          <PostForm action="/chat/mate/end" className="inline">
            <input type="hidden" name="return" value={controls.returnTo} />
            <button type="submit" className="quiet">End the conversation and forget the thread</button>
          </PostForm>
        </>}
      {controls.recentTurns.length > 0 && <p className="meta">Recent turns: {controls.recentTurns.map((turn, index) => <Fragment key={turn.id}>
        {index > 0 && " · "}
        <span className="mono">#{turn.id}</span> {turn.state}{turn.failureReason === null ? "" : ` · ${turn.failureReason}`} · {turn.costWords}
      </Fragment>)}</p>}
    </details>
  </div>;
}

function ChatEmpty({ title, text, children }: { title: string; text: ReactNode; children?: ReactNode }) {
  return <div className="lc-empty" data-chat-empty><ChatMark /><h2>{title}</h2>{text !== "" && <p>{text}</p>}{children}</div>;
}

export function LeadChat({ controller, docked = null }: { controller: Controller; docked?: string | null }) {
  const { workspace, draft, notice, storageAvailable, sending, stale, offline } = controller;
  const chat = workspace.conversation!;
  const dock = docked === null ? null : DOCKED_SUGGESTIONS[docked] ?? DOCKED_SUGGESTIONS.task!;
  const box = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const busy = chat.pendingTurnId !== null;
  const leadName = workspace.leadName ?? "Toolroll";
  const context = docked ?? (chat.taskId ? "task" : chat.project ? "tasks" : "lead");
  // "/" opens quick starts for this conversation's context.
  const commands = CHAT_COMMANDS[context] ?? CHAT_COMMANDS.lead!;
  const commandQuery = /^\/(\w*)$/.exec(draft.text)?.[1]?.toLowerCase();
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandsClosed, setCommandsClosed] = useState(false);
  const commandMatches = commandQuery === undefined || commandsClosed ? [] : commands.filter(one => one.command.startsWith(commandQuery));
  const commandList = useId();
  // A refused send keeps the words in the box with the reason under it (DESIGN.md "Composer").
  const [refused, setRefused] = useState(false);
  // Pending attachment uploads & attachment-specific validation/upload errors.
  const [uploading, setUploading] = useState<KComposerAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const uploadSeq = useRef(0);
  const snippetSeq = useRef(0);
  const snippetLinesRef = useRef<Map<string, number>>(new Map());
  const cancelledUploads = useRef<Set<string>>(new Set());
  // 60-second Take Back state for the newest operator message.
  const [takeBackBusyId, setTakeBackBusyId] = useState<number | null>(null);
  const [takeBackError, setTakeBackError] = useState<{ messageId: number; text: string } | null>(null);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const newestYouId = newestOperatorMessageId(chat.messages);
  const newestYou = newestYouId === null ? null : chat.messages.find(one => one.id === newestYouId) ?? null;
  const newestRemainingMs = newestYou ? takeBackRemainingMs(newestYou.createdAt, clockMs) : 0;
  useEffect(() => {
    setClockMs(Date.now());
  }, [newestYouId, newestYou?.createdAt]);
  useEffect(() => {
    if (newestYou === null) return;
    const initial = takeBackRemainingMs(newestYou.createdAt, Date.now());
    if (initial <= 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setClockMs(now);
      if (takeBackRemainingMs(newestYou.createdAt, now) <= 0) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [newestYou?.id, newestYou?.createdAt]);
  // Stop: idle, on its way, or why it didn't go through.
  const [stopping, setStopping] = useState<string>("idle");
  const focusBox = () => requestAnimationFrame(() => { const node = box.current; if (node) { node.focus(); node.setSelectionRange(node.value.length, node.value.length); } });
  const edit = (text: string) => { setRefused(false); setAttachError(null); controller.edit(text); };
  const applyCommand = (one: { text: string }) => { edit(one.text); setCommandIndex(0); focusBox(); };
  // Watch once the send has returned (the server has begun the turn), or
  // while a turn is known to be running.
  const live = useLiveReply(chat, busy || (draft.pending !== null && !sending), controller.replyDone);
  const readyAttachments = draft.attachments ?? [];
  const attachmentChips: KComposerAttachment[] = [
    ...readyAttachments.map(one => {
      const lines = snippetLinesRef.current.get(one.id);
      return { id: one.id, filename: one.filename, mime: one.mime, bytes: one.bytes, ...(lines !== undefined ? { lines } : {}) };
    }),
    ...uploading,
  ];
  const attachmentIds = readyAttachments.map(one => one.id);
  const attachFile = (file: File, snippetLines?: number) => {
    setAttachError(null);
    const problem = validateAttachmentFile(file);
    if (problem !== null) { setAttachError(problem); return; }
    const tempId = `uploading-${++uploadSeq.current}`;
    setUploading(previous => [...previous, {
      id: tempId,
      filename: file.name || "attachment",
      mime: file.type,
      bytes: file.size,
      ...(snippetLines !== undefined ? { lines: snippetLines } : {}),
      uploading: true,
    }]);
    void uploadChatAttachment(file, workspace.csrf).then(result => {
      setUploading(previous => previous.filter(one => one.id !== tempId));
      if (cancelledUploads.current.delete(tempId)) return;
      if (!result.ok) { setAttachError(result.error); return; }
      if (snippetLines !== undefined) snippetLinesRef.current.set(result.attachment.id, snippetLines);
      controller.addAttachment(result.attachment);
    });
  };
  const handleLongPaste = (text: string) => {
    const nextIndex = ++snippetSeq.current;
    const { file, lines } = makePastedSnippetFile(text, nextIndex);
    attachFile(file, lines);
  };
  const removeAttachment = (id: string) => {
    setAttachError(null);
    snippetLinesRef.current.delete(id);
    if (id.startsWith("uploading-")) {
      cancelledUploads.current.add(id);
      setUploading(previous => previous.filter(one => one.id !== id));
      return;
    }
    controller.removeAttachment(id);
  };
  const performTakeBack = async (messageId: number) => {
    if (takeBackBusyId !== null) return;
    setTakeBackBusyId(messageId);
    setTakeBackError(null);
    const outcome = await takeBackMessage(workspace, messageId);
    setTakeBackBusyId(null);
    if (!outcome.ok) {
      setTakeBackError({ messageId, text: outcome.message });
      return;
    }
    edit(outcome.restoredText);
    for (const att of outcome.attachments) {
      controller.addAttachment(att);
    }
    focusBox();
    void controller.check();
  };
  // A reply in progress doesn't block sending: the next message joins or waits in the lead queue.
  const sendBlocked = sending || stale || offline || draft.pending !== null || uploading.length > 0;
  // A quick reply handing off to the main model makes the live turn newer than the pending one: Stop names the running one.
  const liveTurnId = live !== null && !live.done && live.turn !== undefined ? live.turn : null;
  const activeTurnId = chat.pendingTurnId === null ? liveTurnId : liveTurnId === null ? chat.pendingTurnId : Math.max(chat.pendingTurnId, liveTurnId);
  const working = activeTurnId !== null;
  const showingLive = busy || live !== null;
  // A desk opens ready to type; a phone waits for a tap (no keyboard over the thread), and nothing steals focus later.
  useEffect(() => {
    if (dock || window.location.hash !== "" || !matchMedia("(pointer: fine) and (min-width: 761px)").matches) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    box.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => { if (!working) setStopping("idle"); }, [working]);
  const [settingsFrom, setSettingsFrom] = useState<HTMLElement | null>(null);
  // Stop the lead's running turn through the conversation's own door (/chat/mate/stop, the one the page without script
  // posts): the conversation stays open and what was written so far is kept.
  const stop = async () => {
    if (activeTurnId === null || stopping === "busy") return;
    setStopping("busy");
    setStopping(await stopLeadTurn(workspace.csrf, activeTurnId));
    void controller.check();
  };
  useTurnEscape(working && commandMatches.length === 0, () => { void stop(); });
  const previous = !dock ? chat.previous?.messages ?? [] : [];
  const previousJoinedIds = joinedMessageIds(previous, null);
  const joinedIds = joinedMessageIds(chat.messages, live);
  const waitingMessages = showingLive ? chat.messages.filter(message => !joinedIds.has(message.id) && isWaitingMessage(message)) : [];
  const waitingIds = new Set(waitingMessages.map(message => message.id));
  const threadMessages = chat.messages.filter(message => !joinedIds.has(message.id) && !waitingIds.has(message.id));
  const normalizedNotice = notice === OLD_QUEUED_NOTICE ? (waitingMessages.length > 0 ? "" : "Will be read next") : notice;
  const delivery = offline ? "Offline. Your draft stays in this tab." : sending ? "Sending…" : stale ? notice || "Conversation changed." : draft.pending ? notice || "Checking delivery…" : refused ? "" : normalizedNotice;
  // Chat v2: the thread's non-message items (asides, the pin, decisions), earlier cursor and read mark arrive with the
  // page (SSR and live chat-message deltas). Only clicking "Show earlier" fetches GET /engine/chat/thread/<key>.
  const threadPath = chat.threadKey == null ? null : `/engine/chat/thread/${encodeURIComponent(chat.threadKey)}`;
  const threadKey = chat.threadId == null ? chat.threadKey ?? null : `lead:${chat.threadId}`;
  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;
  const extras: ThreadItem[] = dock ? [] : (chat.extras ?? []);
  const readingTop = useRef<number | null>(null);
  const [history, setHistory] = useState<ThreadHistory | null>(null);
  const earlierCursor = history ? history.older : (chat.older ?? null);
  const earlierLoading = !!history?.pending;
  // Pin the "New" divider to the read mark captured when the thread opened so the 1.5 s POST /read never yanks rows mid-read.
  const [dividerState, setDividerState] = useState<{ threadKey: string | null; mark: ReadMark }>(() => ({ threadKey, mark: chat.readMark ?? null }));
  const dividerMark: ReadMark = dividerState.threadKey === threadKey ? dividerState.mark : (chat.readMark ?? null);
  useEffect(() => {
    setDividerState(prev => prev.threadKey === threadKey ? prev : { threadKey, mark: chat.readMark ?? null });
  }, [threadKey]);
  const submit = async (event: FormEvent) => {
    setRefused(false);
    setAttachError(null);
    const outcome = await controller.send(event);
    if (outcome === "refused") setRefused(true);
    else if (outcome === "accepted" || outcome === "queued") setDividerState({ threadKey, mark: null });
  };
  const [markedRead, setMarkedRead] = useState<{ threadKey: string | null; mark: ReadMark }>(() => ({ threadKey, mark: chat.readMark ?? null }));
  const currentReadMark: ReadMark = markedRead.threadKey === threadKey ? markedRead.mark : (chat.readMark ?? null);
  useEffect(() => {
    const incoming = chat.readMark ?? null;
    setMarkedRead(prev => {
      const base = prev.threadKey === threadKey ? prev.mark : null;
      const next = incoming !== null && (base === null || incoming.at >= base.at) ? incoming : base;
      return prev.threadKey === threadKey && prev.mark?.key === next?.key && prev.mark?.at === next?.at ? prev : { threadKey, mark: next };
    });
  }, [threadKey, chat.readMark?.key, chat.readMark?.at]);
  const threadItems = history?.detached ? history.items : mergeThreadItems(threadItemsOf(threadMessages, chat.user, leadName), extras, history?.items)
    .filter(item => {
      if (item.kind !== "message" || !item.key.startsWith("lm:")) return true;
      const id = Number(item.key.slice(3));
      return !joinedIds.has(id) && !waitingIds.has(id);
    });
  // Reconcile before paint, including a switch away and back while a request is outstanding.
  if (history) {
    const next = advanceHistory(history, threadKey, chat.messages, threadItems, readingTop.current !== null);
    if (next !== history) setHistory(next);
  }
  const loadEarlier = async () => {
    if (threadKey === null || threadPath === null || earlierCursor === null || earlierLoading) return;
    const pending = { first: !history };
    setHistory({ threadKey, older: earlierCursor, items: threadItems, source: chat.messages, pending, detached: !!history?.detached });
    const page: Pick<ThreadHistory, "items" | "older"> | null = await fetch(`${threadPath}?limit=40&before=${encodeURIComponent(earlierCursor)}`, {
      credentials: "same-origin", headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000),
    })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    setHistory(previous => finishHistory(previous, pending, Array.isArray(page?.items) ? page : null));
  };
  // The newest item this person has seen: marked once it has been on screen a moment, never while the tab is hidden.
  const newest = history?.detached ? undefined : threadItems.at(-1);
  useEffect(() => {
    if (threadKey === null || threadPath === null || dock || newest === undefined || currentReadMark?.key === newest.key || document.visibilityState !== "visible") return;
    const targetKey = threadKey, mark = { key: newest.key, at: newest.at };
    const timer = window.setTimeout(() => {
      void fetch(`${threadPath}/read`, { method: "POST", credentials: "same-origin", headers: keyed({ "content-type": "application/json", "x-csrf-token": workspace.csrf, accept: "application/json" }), body: JSON.stringify(mark) })
        .then(response => {
          if (!response.ok || threadKeyRef.current !== targetKey) return;
          setMarkedRead(previous => previous.threadKey === targetKey ? { threadKey: targetKey, mark } : previous);
        }).catch(() => undefined);
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [threadKey, threadPath, dock, newest?.key, newest?.at, currentReadMark?.key, workspace.csrf]);
  const byId = new Map(chat.messages.map(message => [message.id, message] as const));
  // The messages the page opened with: only ones arriving later fade in.
  const opened = useRef<ReadonlySet<number>>(new Set(chat.messages.map(message => message.id)));
  const sentHere = chat.messages.filter(message => message.role === "operator" && !opened.current.has(message.id) && !joinedIds.has(message.id) && !waitingIds.has(message.id)).at(-1);
  const lastThreadMsg = threadMessages.at(-1);
  const lastStopped = lastThreadMsg?.role === "assistant" && splitStoppedNotice(lastThreadMsg.blocks, lastThreadMsg.text).stopped;
  const failureIsStoppedCopy = chat.failure != null && (/was stopped before it finished/i.test(chat.failure) || isStoppedText(chat.failure));
  const showFailure = !showingLive && chat.failure != null && chat.failure !== "" && !(lastStopped && failureIsStoppedCopy);
  const empty = chat.messages.length === 0 && previous.length === 0;
  const projectName = chat.project ? workspace.projects.find(one => one.path === chat.project)?.name ?? chat.project.split("/").filter(Boolean).at(-1) ?? chat.project : null;
  // New conversation (/chat/mate/new): this place's conversation moves to Earlier with its words kept. An earlier
  // conversation is read only: no composer, and a way back to the current one.
  const past = chat.past ?? null;
  const readOnly = past !== null || !!chat.blocked;
  const earlierConversations = chat.earlier ?? [];
  const openMenu = useKMenu();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    controller.history(event);
    if (commandMatches.length === 0) return;
    const current = Math.min(commandIndex, commandMatches.length - 1);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setCommandIndex((current + (event.key === "ArrowDown" ? 1 : commandMatches.length - 1)) % commandMatches.length); return; }
    if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") { event.preventDefault(); applyCommand(commandMatches[current]!); return; }
    if (event.key === "Escape") { event.preventDefault(); setCommandsClosed(true); }
  };
  const warning = !storageAvailable ? "Draft stays on this page only." : draft.text.length > chat.maxChars - 200 ? `${draft.text.length} / ${chat.maxChars}` : null;
  const suggest = (text: string) => { edit(withSuggestion(draft.text, text)); focusBox(); };
  const starters = (words: readonly string[]) => <div className="lc-sugs">{words.map(one =>
    <KButton key={one} label={dock ? pillWords(one) : one.replace(/: $/, "")} onClick={() => suggest(one)} />)}</div>;
  return <div className={dock ? "so-lead-chat lc lc-docked" : "so-lead-chat lc"} data-workspace-chat>
    {!dock && <KPageHeader title={past === null ? "Chat" : past.title} right={<>
      {earlierConversations.length > 0 && <KButton variant="ghost" sm label="Earlier" title="Earlier conversations" onClick={event => openMenu(event.currentTarget, "Earlier conversations",
        earlierConversations.map(one => ({ label: one.place === null ? one.title : `${one.title} · ${one.place}`, current: past !== null && one.href === `/chat?past=${past.id}`, act: () => window.location.assign(one.href) })))} />}
      {!readOnly && (chat.messages.length === 0 && previous.length === 0
        ? <KButton variant="ghost" sm lead="plus" label="New conversation" onClick={focusBox} />
        : <PostForm action="/chat/mate/new" className="lc-tb-form"><input type="hidden" name="return" value={chat.taskId ? `/chat?task=${encodeURIComponent(chat.taskId)}` : chat.project ? `/chat?project=${encodeURIComponent(chat.project)}` : "/chat"} />
          {chat.taskId && <input type="hidden" name="task" value={chat.taskId} />}
          {!chat.taskId && chat.project && <input type="hidden" name="project" value={chat.project} />}
          <KButton type="submit" variant="ghost" sm lead="plus" label="New conversation" disabled={busy} title={busy ? "Wait for the reply to finish, or stop it, first" : undefined} /></PostForm>)}
      {workspace.canConfigureLead && !chat.blocked && <KLinkButton variant="ghost" sm href="/settings/lead" label="Chat settings" />}
    </>} />}
    <LeadScroll key={threadKey} readingTop={readingTop} onLatest={history?.detached ? () => setHistory(null) : undefined}
      rowKeys={threadItems.map(item => item.key).join()}
      className="so-conversation lc-scroll" contentClassName="lc-thread" turnAt={sentHere === undefined ? null : `[data-message-id="${sentHere.id}"]`}>
      {!dock && workspace.firstRun && <FirstRun firstRun={workspace.firstRun} />}
      {/* The landing's Home lives in the Work panel; other conversations keep their brief here. */}
      {!dock && workspace.catchUp != null && <CatchUpBrief catchUp={workspace.catchUp} />}
      {previous.length > 0 && <>
        <section className="lc-previous" aria-label="Earlier conversation" data-previous-thread>
          {previous.filter(message => !previousJoinedIds.has(message.id)).map(message => message.role === "operator"
            ? <YourMessage key={message.id} message={message} onEdit={null} />
            : <LeadMessage key={message.id} message={message} workspace={workspace} took={null} retry={null} onChanged={() => { void controller.check(); }} />)}
        </section>
        <p className="lc-divider" role="separator" data-thread-divider><span>{REPLACED_THREAD_DIVIDER}</span></p>
      </>}
      {!readOnly && empty && (dock
        ? <ChatEmpty title={dock.title} text={dock.hint}>{starters(dock.suggestions)}</ChatEmpty>
        : workspace.firstRun
          // The first run: how it works in one sentence and first tasks to try, until the first request.
          ? !busy && <ChatEmpty title="What should we work on?" text={workspace.firstRun.intro ?? ""}>
              <FirstRequest firstRun={{ ...workspace.firstRun, intro: "" }} onDraft={suggest} /></ChatEmpty>
          : <ChatEmpty title="What should we work on?" text="Builds start after approval.">
              {starters(["What needs me?", "File a task: "])}
            </ChatEmpty>)}
<<<<<<< HEAD
      <WorkflowReviews key={readOnly ? "readonly" : threadKey}>
      <ReplyPageBatch items={threadItems} offline={offline} edit={edit}>
      <ThreadView id="chat-thread" className="lc-messages" items={threadItems} readMark={dividerMark} earlier={threadKey === null || dock ? null : { more: earlierCursor !== null, loading: earlierLoading, load: loadEarlier }} renderMessage={item => {
=======
      <ReplyPageBatch items={threadItems} offline={offline} edit={edit}>
      <ThreadView id="chat-thread" className="lc-messages" items={threadItems} readMark={dividerMark} earlier={threadKey === null || dock ? null : { more: earlierCursor !== null, loading: earlierLoading, load: () => void loadEarlier() }} renderMessage={item => {
>>>>>>> release-0.9.220
        const message = item.key.startsWith("lm:") ? byId.get(Number(item.key.slice(3))) : undefined;
        if (message === undefined) return item.pageRefs ? <><MessageRow item={item} /><ReplyPages refs={item.pageRefs} /></> : undefined;
        if (joinedIds.has(message.id) || waitingIds.has(message.id)) return null;
        const index = chat.messages.indexOf(message);
        if (message.role === "operator") {
          const canUndo = message.id === newestYouId && newestRemainingMs > 0;
          const takeBack = canUndo
            ? {
                remainingSeconds: Math.max(1, Math.ceil(newestRemainingMs / 1000)),
                busy: takeBackBusyId === message.id,
                error: takeBackError?.messageId === message.id ? takeBackError.text : null,
                onTakeBack: () => { void performTakeBack(message.id); },
              }
            : null;
          return <YourMessage message={message} arrived={!opened.current.has(message.id)} takeBack={!readOnly ? takeBack : null} onEdit={!readOnly ? () => { edit(message.text); focusBox(); } : null} />;
        }
        const asked = questionBefore(chat.messages, index);
        return <LeadMessage readOnly={readOnly || (!message.automatic && asked === null)} message={message} workspace={workspace} arrived={!opened.current.has(message.id)} took={message.automatic ? null : replyTook(message, chat.messages[index - 1])} onChanged={() => { void controller.check(); }}
          retry={message.automatic || asked === null || readOnly ? null : () => controller.steer(asked)} />;
      }}>
        {!history?.detached && <>
        {showingLive && <LiveReplyBubble look="lead" live={live} leadName={leadName} />}
        {chat.messages.map(m => m.role === "operator" && m.pageRefs && <ReplyPages key={m.id} refs={m.pageRefs} />)}
        {waitingMessages.map(message => <YourMessage key={message.id} message={message} arrived={!opened.current.has(message.id)} takeBack={null} onEdit={null} />)}
        {showFailure && (isStoppedText(chat.failure!)
          ? <p className="lc-stopped" data-stopped-answer>{STOPPED_ANSWER}</p>
          : <p className="so-live-failed" role="alert" data-lead-failed>{chat.failure}</p>)}
        </>}
      </ThreadView>
      </ReplyPageBatch>
      </WorkflowReviews>
    </LeadScroll>
    {past !== null ? <div className="so-composer-area lc-dock lc-past" data-past-conversation>
      <p className="meta">Ended {shortWhen(past.endedAt, renderNow(), renderZone())}</p>
      <KLinkButton sm href={past.current} label="Back to current conversation" />
    </div> : chat.blocked ? <div className="so-composer-area lc-dock lc-past">
      <p role="status">{chat.blocked.reason}</p>
      {chat.blocked.href && chat.blocked.label && <KLinkButton sm href={chat.blocked.href} label={chat.blocked.label} />}
    </div> : <div className="so-composer-area lc-dock">
      {delivery && <div className="lc-connection" role={stale ? "alert" : "status"}><span>{delivery}</span>
        {stale ? <KButton sm onClick={controller.reconnect} label="Reconnect" /> : !sending && <KButton variant="ghost" sm onClick={() => { void controller.check(true, false, true); }} label="Check again" />}
      </div>}
      {stopping !== "idle" && stopping !== "busy" && <p className="lc-said k-err" role="alert">{stopping}</p>}
      <PostForm ref={form} onSubmit={event => { void submit(event); }} action="/chat" data-workspace-composer data-chat-task={chat.taskId ?? ""} data-chat-user={chat.user} data-chat-version={chat.version} aria-busy={sending} className="lc-form">
        <input type="hidden" name="request" value={chat.requestId} />
        <input type="hidden" name="request-session" value={String(chat.sessionId)} />
        {chat.taskId && <input type="hidden" name="task" value={chat.taskId} />}
        {!chat.taskId && chat.project && <input type="hidden" name="project" value={chat.project} />}
        {attachmentIds.length > 0 && <input type="hidden" name="attachmentIds" value={JSON.stringify(attachmentIds)} />}
        {commandMatches.length > 0 && <ul id={commandList} role="listbox" aria-label="Commands" className="lc-slash">
          {commandMatches.map((one, index) => <li key={one.command} role="option" aria-selected={index === Math.min(commandIndex, commandMatches.length - 1)}
            onMouseDown={event => { event.preventDefault(); applyCommand(one); }}>
            <span className="lc-slash-name">/{one.command}</span><span className="lc-slash-hint">{one.hint}</span>
          </li>)}
        </ul>}
        <KComposer id="lead-chat" textareaId="lead-message" name="message" maxLength={chat.maxChars} label="Message" textareaRef={box}
          placeholder={dock?.placeholder ?? "Message…"} value={draft.text}
          onChange={value => { setCommandsClosed(false); edit(value); }} onSend={() => form.current?.requestSubmit()} submit
          sendDisabled={sendBlocked} sendLabel={working ? "Queue message" : "Send message"}
          working={working} onStop={() => { void stop(); }} stopLabel={stopping === "busy" ? "Stopping…" : "Stop"}
          attach={file => attachFile(file)} onLongPaste={handleLongPaste} accept={ATTACHMENT_ACCEPT} attachments={attachmentChips} onRemoveAttachment={removeAttachment}
          {...(!dock && !chat.taskId ? { project: { current: projectName ?? ALL_PROJECTS, sub: leadName, items: [ALL_PROJECTS, ...workspace.projects.map(one => one.name)] }, onProject: (name: string) => {
            if (name === ALL_PROJECTS) { if (chat.project) window.location.assign("/chat"); return; }
            const chosen = workspace.projects.find(one => one.name === name);
            if (chosen && chosen.path !== chat.project) window.location.assign(`/chat?project=${encodeURIComponent(chosen.path)}`);
          } } : {})}
          {...(!dock && workspace.controls != null ? { menu: [{ label: "Conversation settings", act: () => setSettingsFrom(document.querySelector<HTMLElement>('[data-k-composer="lead-chat"] .k-composer-plus')) }] } : {})}
          combobox={commandMatches.length > 0 ? { expanded: true, controls: commandList } : null}
          onKeyDown={onKeyDown} enterSends={event => returnSends() || event.metaKey || event.ctrlKey}
          note={warning} error={attachError ?? (refused && notice ? notice : null)} />
      </PostForm>
      {/* The conversation's settings (crew updates, details, End the conversation) open from the composer's + menu,
          so the box stays one object; the page without script still draws them under its form. */}
      {!dock && workspace.controls != null && settingsFrom && <KOverlay kind="popover" title="Conversation settings" trigger={settingsFrom} onClose={() => setSettingsFrom(null)}>
        <ChatControls controls={workspace.controls} /></KOverlay>}
    </div>}
  </div>;
}

/** The composer chip's choice for the conversation across every project (/chat). */
const ALL_PROJECTS = "All projects";
