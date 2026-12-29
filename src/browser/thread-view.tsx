/** One timeline for every chat (chat-v2.md V2-A2): the lead's thread and a shared thread draw their items through this
 * list. An item is what the thread window sends (`GET /engine/chat/thread/<key>`, src/server/chat-thread.ts): a message
 * with its sender named, a person's aside, the lead's pin (its living status, edited in place) or a decision under the
 * message that asked. The page's own messages come in as items too (threadItemsOf), so a chat keeps its interactive
 * rows (Edit, Take back, Retry, queue, cards) by drawing them itself through `renderMessage`, and this list keeps the
 * order, the unread hairline, the keyboard model and the rows nothing else draws.
 *
 * Rows are kept out of layout while off screen (`content-visibility: auto`, lead-chat.css): the list holds the window
 * the page opened with and what "Show earlier" added, never the whole thread, so no list library is needed (the plan's
 * byte check: 0 bytes).
 *
 * Keyboard: the log takes focus; j and k move between rows, Enter opens the focused decision. The log is `role="log"`;
 * only decisions announce (`aria-live="polite"`), so a long reply never reads itself out. */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatThreadItem } from "../contracts/engine-api.js";
import type { BrowserMessage, BrowserReplyBlock } from "../browser-workspace.js";
import { fullWhen, shortWhen } from "../when.js";
import { ChatMark } from "./live-reply.js";
import { renderNow, renderZone } from "./render-env.js";
import { ReplyBlocks } from "./ui/index.js";
import { KButton, KOverlay } from "./ui/kit/index.js";
import { formatAttachmentBytes } from "./chat-attachments.js";

export type ThreadItem = ChatThreadItem;
export type ThreadMessage = Extract<ThreadItem, { kind: "message" }>;
export type ReadMark = { key: string; at: string } | null;

/** Where an item sits among items of one second: what was said first, then asides, the pin, then a decision. */
const RANK: Record<ThreadItem["kind"], number> = { message: 0, aside: 2, pin: 3, decision: 4 };
/** Keys of one kind (`lm:9`, `lm:10`) by their sequence number, as the server pages them; others as text. */
const compareKeys = (a: string, b: string): number => {
  const [pa, na] = [a.slice(0, a.lastIndexOf(":") + 1), Number(a.slice(a.lastIndexOf(":") + 1))];
  const [pb, nb] = [b.slice(0, b.lastIndexOf(":") + 1), Number(b.slice(b.lastIndexOf(":") + 1))];
  if (pa === pb && Number.isSafeInteger(na) && Number.isSafeInteger(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
};
const compare = (a: ThreadItem, b: ThreadItem): number => a.at !== b.at ? (a.at < b.at ? -1 : 1) : RANK[a.kind] !== RANK[b.kind] ? RANK[a.kind] - RANK[b.kind] : compareKeys(a.key, b.key);

/** `base` and `extras` as one ordered list, each key once (the page's own copy of a message wins). */
export function mergeThreadItems(base: readonly ThreadItem[], extras: readonly ThreadItem[], history: readonly ThreadItem[] = []): ThreadItem[] {
  const seen = new Map<string, ThreadItem>();
  // Only retain the prefix before the live window. Rows removed within it stay removed.
  if (history.length && base.length) {
    const first = base.reduce((a, b) => compare(a, b) < 0 ? a : b);
    for (const one of history) if (compare(one, first) < 0) seen.set(one.key, one);
  }
  for (const one of extras) seen.set(one.key, one);
  for (const one of base) seen.set(one.key, one);
  return [...seen.values()].sort(compare);
}

// Four earlier pages. Drop back to the live cursor at the end, or keep a contiguous
// older slice with its server cursor while reading back. Never splice across an eviction.
const HISTORY_LIMIT = 160;
type HistoryPage = { items: ThreadItem[]; older: string | null };
type PageRequest = { first: boolean };
export type ThreadHistory = HistoryPage & {
  threadKey: string;
  source: BrowserMessage[];
  pending: PageRequest | null;
  detached: boolean;
};

export function advanceHistory(history: ThreadHistory, threadKey: string | null, source: BrowserMessage[], items: ThreadItem[], reading: boolean): ThreadHistory | null {
  if (history.threadKey !== threadKey) return null;
  if (history.source === source) return history;
  if (history.detached) return { ...history, source };
  if (!source.some(message => history.source.some(old => old.id === message.id))) return null;
  if (items.length > HISTORY_LIMIT) return reading ? { ...history, source, detached: true } : null;
  return { ...history, source, items };
}

export function finishHistory(history: ThreadHistory | null, pending: PageRequest, page: HistoryPage | null): ThreadHistory | null {
  // Request identity also rules out a response from a previous visit to the same conversation.
  if (history?.pending !== pending) return history;
  if (!page) return pending.first ? null : { ...history, pending: null };
  const items = [...page.items, ...history.items];
  return { ...history, older: page.older, items: items.slice(0, HISTORY_LIMIT), detached: history.detached || items.length > HISTORY_LIMIT, pending: null };
}

/** The page's own messages as items (`lm:<id>`), so one list orders them with the rest. The page's order wins: the server
 * places a queued message where it will run (Earlier and Later move it), so each item takes the time of its slot and
 * the page's own row still shows the message's own time. */
export function threadItemsOf(messages: readonly BrowserMessage[], viewer: string, leadName: string): ThreadMessage[] {
  const slots = messages.map(message => message.createdAt).sort();
  return messages.map((message, index) => ({
    kind: "message", key: `lm:${message.id}`, text: message.text, at: slots[index]!, origin: "toolroll",
    sender: message.role === "operator" ? { kind: "person", name: viewer } : { kind: "lead", leadId: null, name: message.automatic ? "Automatic update" : leadName },
    // The page's blocks carry more kinds (a queued state, a question with buttons); its own row draws those.
    blocks: message.blocks.filter(block => block.kind === "paragraph" || block.kind === "list" || block.kind === "code" || block.kind === "steer") as ThreadMessage["blocks"],
    cards: [], attachments: [], ...(message.pageRefs ? { pageRefs: message.pageRefs } : {}),
  }));
}

export function atReadMark(item: ThreadItem, mark: ReadMark): boolean {
  return mark !== null && item.key === mark.key && item.at <= mark.at;
}

/** The index of the first item after where this person has read to, or -1 when nothing is new (or nothing was marked). */
export function unreadStartsAt(items: readonly ThreadItem[], mark: ReadMark): number {
  if (mark === null || items.length === 0) return -1;
  const at = items.findIndex(one => one.key === mark.key);
  const item = items[at];
  if (item && atReadMark(item, mark)) return at + 1 < items.length ? at + 1 : -1;
  // A queued question can move past an update posted in the same millisecond as its old position.
  const prior = item && { ...item, at: mark.at };
  return items.findIndex(one => prior ? compare(one, prior) > 0 : one.at > mark.at);
}

function When({ at }: { at: string }) {
  const zone = renderZone();
  return <time className="lc-time" dateTime={at} title={fullWhen(at, zone)}>{shortWhen(at, renderNow(), zone)}</time>;
}

/** A sender's mark: the lead's own mark, a person's or agent's initial on a tile. */
function Mark({ sender }: { sender: ThreadMessage["sender"] }) {
  if (sender.kind === "lead") return <ChatMark />;
  const word = sender.kind === "person" ? sender.name : sender.provider;
  return <span className="tv-tile" aria-hidden="true">{word.slice(0, 1).toUpperCase()}</span>;
}

const senderName = (sender: ThreadMessage["sender"]): string => sender.kind === "agent" ? (sender.model ? `${sender.provider} · ${sender.model}` : sender.provider) : sender.name;

/** A message the page did not open with (shown earlier, or another person's in a shared thread): named, with its words,
 * files and what the lead proposed in it, read-only. */
export function MessageRow({ item }: { item: ThreadMessage }) {
  const name = senderName(item.sender);
  return <article className="lc-msg lc-lead tv-msg" data-message-key={item.key} aria-label={name}>
    <header className="lc-who"><Mark sender={item.sender} /><b>{name}</b><When at={item.at} />{item.pending && <span className="tv-pending">Queued</span>}</header>
    {item.attachments.length > 0 && <ul className="lc-msg-files" aria-label="Attachments">
      {item.attachments.map(one => <li key={one.id} className="lc-msg-file"><span className="lc-msg-file-name" title={one.filename}>{one.filename}</span><span className="lc-msg-file-size">{formatAttachmentBytes(one.bytes)}</span></li>)}
    </ul>}
    <div className="lc-body"><ReplyBlocks blocks={item.blocks as BrowserReplyBlock[]} wrapCopy /></div>
    {item.cards.length > 0 && <ul className="tv-cards" aria-label="Proposed">
      {item.cards.map(card => <li key={card.id} className="tv-card"><span>{card.label}</span><span className="tv-card-state">{card.taskHeadline ?? cardState(card.state)}</span></li>)}
    </ul>}
  </article>;
}

const cardState = (state: string): string => ({ pending: "Waiting on you", confirmed: "Confirmed", refused: "Refused", dismissed: "Dismissed", expired: "Expired" })[state] ?? state;

function AsideRow({ item }: { item: Extract<ThreadItem, { kind: "aside" }> }) {
  return <article className="tv-aside" data-aside-key={item.key} aria-label={`Aside from ${senderName(item.sender)}`}>
    <header className="lc-who"><span className="tv-aside-tag">Aside</span><b>{senderName(item.sender)}</b><When at={item.at} /></header>
    <p className="tv-aside-text">{item.text}</p>
  </article>;
}

const DECISION_WORDS: Record<Extract<ThreadItem, { kind: "decision" }>["state"], string> = { open: "Needs you", answered: "Answered", dismissed: "Dismissed", overtaken: "No longer applies" };

function DecisionRow({ item }: { item: Extract<ThreadItem, { kind: "decision" }> }) {
  const words = DECISION_WORDS[item.state];
  return <article className={`tv-decision tv-decision-${item.state}`} data-decision-key={item.key} aria-label={`${words}: ${item.question}`}>
    <header className="lc-who"><b className={item.state === "open" ? "tv-needs" : undefined}>{words}</b>{item.answeredBy !== null && <span className="tv-by">by {item.answeredBy}</span>}<When at={item.at} /></header>
    <p className="tv-question">{item.question}</p>
    {item.options.length > 0 && <p className="tv-options">{item.options.join(" · ")}</p>}
    {item.href !== null && <a className="tv-open" href={item.href} data-decision-open>{item.state === "open" ? "Answer" : "Open"}</a>}
  </article>;
}

function PinRow({ item, onHistory }: { item: Extract<ThreadItem, { kind: "pin" }>; onHistory: (from: HTMLElement) => void }) {
  const edits = item.revision - 1;
  return <article className="tv-pin" data-pin-key={item.key} aria-label={`${item.pinKind === "digest" ? "Digest" : "Status"} from ${senderName(item.sender)}`}>
    <header className="lc-who"><ChatMark /><b>{senderName(item.sender)}</b><span className="tv-pin-kind">{item.pinKind === "digest" ? "Digest" : "Status"}</span>
      {edits > 0 && <KButton variant="ghost" sm className="lc-act" label={`Edited ${edits === 1 ? "once" : `${edits} times`}`} aria-label="History of this status" onClick={event => onHistory(event.currentTarget)} />}
      <When at={item.editedAt} /></header>
    <p className="tv-pin-text">{item.text}</p>
  </article>;
}

export function ThreadView({ items, readMark, renderMessage, earlier = null, children, id, className }: {
  items: readonly ThreadItem[];
  readMark: ReadMark;
  /** The page's own row for a message it holds; undefined draws the plain named row. */
  renderMessage?: (item: ThreadMessage) => ReactNode | undefined;
  /** "Show earlier": more items before the first, when the thread has them. */
  earlier?: { more: boolean; loading: boolean; load: () => void } | null;
  children?: ReactNode;
  id?: string;
  className?: string;
}) {
  const log = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState<{ pin: Extract<ThreadItem, { kind: "pin" }>; from: HTMLElement } | null>(null);
  const firstNew = unreadStartsAt(items, readMark);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable]") !== null || event.metaKey || event.ctrlKey || event.altKey) return;
    const rows = [...(log.current?.querySelectorAll<HTMLElement>("[data-item]") ?? [])];
    const current = rows.findIndex(row => row === target || row.contains(target));
    if (event.key === "j" || event.key === "k") {
      event.preventDefault();
      const next = event.key === "j" ? Math.min(rows.length - 1, current + 1) : Math.max(0, current < 0 ? rows.length - 1 : current - 1);
      rows[next]?.focus();
    } else if (event.key === "Enter" && current >= 0) {
      const open = rows[current]!.querySelector<HTMLAnchorElement>("[data-decision-open]");
      if (open !== null && target === rows[current]) { event.preventDefault(); open.click(); }
    }
  };
  useEffect(() => { if (history !== null && !items.some(one => one.key === history.pin.key)) setHistory(null); }, [items, history]);
  return <div ref={log} id={id} className={className === undefined ? "tv" : `tv ${className}`} role="log" aria-label="Thread" tabIndex={0} onKeyDown={onKeyDown} data-chat-region="thread">
    {earlier !== null && earlier.more && <div className="tv-earlier"><KButton variant="ghost" sm label={earlier.loading ? "Loading…" : "Show earlier"} disabled={earlier.loading} onClick={earlier.load} data-show-earlier="" /></div>}
    {items.map((item, index) => {
      const rendered = item.kind === "message" ? renderMessage?.(item) : undefined;
      if (rendered === null) return null;
      const row = item.kind === "message" ? rendered ?? <MessageRow item={item} />
        : item.kind === "aside" ? <AsideRow item={item} />
        : item.kind === "pin" ? <PinRow item={item} onHistory={from => setHistory({ pin: item, from })} />
        : <div aria-live="polite"><DecisionRow item={item} /></div>;
      return <div key={item.key} className="tv-row" data-item={item.key} tabIndex={-1}>
        {index === firstNew && <p className="tv-new" role="separator" aria-label="New since you last read" data-unread><span>New</span></p>}
        {row}
      </div>;
    })}
    {children}
    {history !== null && <KOverlay kind="sheet" title={history.pin.pinKind === "digest" ? "Digest history" : "Status history"} trigger={history.from} onClose={() => setHistory(null)}>
      <div className="tv-history">
        <p className="meta">Edited {history.pin.revision - 1 === 1 ? "once" : `${history.pin.revision - 1} times`}, last <When at={history.pin.editedAt} />. Earlier versions are not kept yet.</p>
        <p className="tv-pin-text">{history.pin.text}</p>
      </div>
    </KOverlay>}
  </div>;
}
