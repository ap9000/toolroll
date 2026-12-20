/** The work behind a lead answer (src/lead-work.ts), drawn the same while it runs and once it is saved: the lead's own
 * sentences, each group of finished steps as one row that opens in place, joined person messages in place, and one live
 * row for what it is doing now. A step that failed shows under its group without opening anything; a finished one never
 * carries a check mark. */
import { Fragment, useEffect, useState, type ReactNode } from "react";
import type { LeadWorkCall, LeadWorkPart } from "../lead-work-read.js";
import { replyPieces } from "../reply-shape.js";
import { VOCABULARY } from "../design/vocabulary.js";
import { KIcon } from "./ui/kit/index.js";

/** "14s", "2m 5s": how long an answer took, or has taken so far. */
export function workTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Allow only safe http(s) links without embedded credentials or control characters. */
export function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") return null;
  return parsed.href;
}

/** Readable label for an external source link: explicit non-URL label, else host plus trimmed path. */
function sourceLinkLabel(href: string, explicit?: string): string {
  const clean = explicit?.trim() ?? "";
  if (clean !== "" && !/^https?:\/\//i.test(clean)) return clean;
  try {
    const parsed = new URL(href);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path === "" || path === "/") return host;
    const shown = `${host}${path}`;
    return shown.length <= 48 ? shown : `${shown.slice(0, 47)}…`;
  } catch {
    return href;
  }
}

/** Split trailing sentence punctuation (and unmatched closing parens) off a bare URL. */
function splitBareUrl(raw: string): { url: string; tail: string } {
  let url = raw;
  let tail = "";
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (/[.,;:!?'"\]]/.test(last)) {
      url = url.slice(0, -1);
      tail = last + tail;
    } else if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        tail = last + tail;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { url, tail };
}

const WORK_LINK_PATTERN = /\[([^\]\n]{1,120})\]\(([^)\s]+)\)|(https?:\/\/[^\s<>"'`]+)/g;

/** Work row text (search summaries and sources) rendered with safe external links opening in a new tab. */
export function workPieces(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  let key = 0;
  for (const match of text.matchAll(WORK_LINK_PATTERN)) {
    const start = match.index ?? 0;
    if (start > at) out.push(text.slice(at, start));
    if (match[1] !== undefined && match[2] !== undefined) {
      const safe = safeExternalUrl(match[2]);
      out.push(safe === null
        ? match[1]
        : <a key={key++} className="lc-source-link" href={safe} rel="noopener noreferrer" target="_blank">{sourceLinkLabel(safe, match[1])}</a>);
    } else if (match[3] !== undefined) {
      const { url, tail } = splitBareUrl(match[3]);
      const safe = safeExternalUrl(url);
      out.push(safe === null
        ? match[3]
        : <Fragment key={key++}><a className="lc-source-link" href={safe} rel="noopener noreferrer" target="_blank">{sourceLinkLabel(safe)}</a>{tail}</Fragment>);
    }
    at = start + match[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** Whether a work string contains at least one safe external source link. */
export function hasWorkLink(text: string): boolean {
  for (const match of text.matchAll(WORK_LINK_PATTERN)) {
    const raw = match[2] ?? (match[3] !== undefined ? splitBareUrl(match[3]).url : "");
    if (safeExternalUrl(raw) !== null) return true;
  }
  return false;
}

/** Never show the generic placeholder "Working on it" in a live row. */
export function liveStatusLabel(raw: string | null | undefined, fallback = "Thinking"): string {
  const cleaned = (raw ?? "").trim().replace(/…$/, "").trim();
  if (cleaned === "" || /^working on it\.?$/i.test(cleaned)) return fallback;
  return cleaned;
}

/** Message numbers already rendered inside a live or saved answer's work parts, so their separate rows are left out. */
export function joinedMessageIds(
  messages: readonly { work?: { parts: readonly LeadWorkPart[] } | undefined }[],
  live: { work?: { parts: readonly LeadWorkPart[] } | undefined } | null = null,
): Set<number> {
  const ids = new Set<number>();
  for (const part of live?.work?.parts ?? []) {
    if (part.kind === "message") ids.add(part.message);
  }
  for (const message of messages) {
    for (const part of message.work?.parts ?? []) {
      if (part.kind === "message") ids.add(part.message);
    }
  }
  return ids;
}

/** Shaped text through the same pieces a saved reply is drawn from (reply-shape.ts), as React text: bold anchors, inline
 * code and labelled links; fenced code stays as written. */
export function pieces(text: string): ReactNode[] {
  return replyPieces(text).map((piece, index) => {
    if (piece.kind === "bold") return <strong key={index}>{piece.text}</strong>;
    if (piece.kind === "code") return <code key={index}>{piece.text}</code>;
    if (piece.kind === "link") {
      const safe = safeExternalUrl(piece.url);
      return safe === null ? piece.label : <a key={index} href={safe} rel="noopener noreferrer" target="_blank">{piece.label}</a>;
    }
    return piece.text;
  });
}

/** A row that opens in place: its words, then a chevron. */
export function WorkFold({ label, children, after }: { label: string; children: ReactNode; after?: ReactNode }) {
  return <details className="lc-fold"><summary className="lc-row"><span className="lc-row-label">{label}</span>{after}<KIcon name="chevron" small /></summary>
    <div className="lc-fold-body">{children}</div></details>;
}

function WorkRow({ part }: { part: Extract<LeadWorkPart, { kind: "work" }> }) {
  const failed = part.calls.filter((call): call is Extract<LeadWorkCall, { state: "failed" }> => call.state === "failed");
  const worked = part.calls.filter(call => call.state !== "failed");
  // One step whose words are already the row has nothing more to open.
  const more = worked.length > 1 || worked.some(call => call.found !== undefined);
  return <div className="lc-work" data-work-row={part.id}>
    {part.summary !== "" && (more
      ? <WorkFold label={part.summary}><ul className="lc-found">
          {worked.map(call => {
            const linked = call.found !== undefined && hasWorkLink(call.found);
            return <li key={call.id} className={linked ? "lc-found-sources" : undefined}>
              <span>{workPieces(call.label)}</span>
              {call.found !== undefined && <span className={linked ? "lc-found-links" : undefined}>{workPieces(call.found)}</span>}
            </li>;
          })}</ul></WorkFold>
      : <p className="lc-row"><span className="lc-row-label">{workPieces(part.summary)}</span></p>)}
    {failed.map(call => <p key={call.id} className="lc-failed" data-work-failed><KIcon mark={VOCABULARY.marks.failed} /><span><span>{call.label}.</span> {call.reason}</span></p>)}
  </div>;
}

/** A message from the person that joined the answer in progress, drawn in place as their normal bubble. */
function JoinedMessage({ part }: { part: Extract<LeadWorkPart, { kind: "message" }> }) {
  return <article className="lc-msg lc-you lc-joined" data-joined-message={part.message} data-message-id={part.message} aria-label="You">
    <div className="lc-bubble"><p className="lc-joined-text">{part.text}</p></div>
  </article>;
}

/** Everything the lead said and did before its answer, with any joined messages in place. */
export function WorkParts({ parts }: { parts: readonly LeadWorkPart[] }) {
  return <>{parts.map(part =>
    part.kind === "work" ? <WorkRow key={part.id} part={part} />
      : part.kind === "message" ? <JoinedMessage key={`joined:${part.message}`} part={part} />
        : <p key={part.id} className="lc-say">{pieces(part.text)}</p>)}</>;
}

/** What it is doing now and for how long: the last row while it works. Only the words announce, never the clock. */
export function LiveRow({ label, since }: { label: string; since: number | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  const shown = liveStatusLabel(label);
  return <p className="lc-row lc-now" data-live-row>
    <span className="lc-pulse" aria-hidden="true"><i /><i /><i /></span>
    <span className="lc-row-label" role="status" data-live-status><span key={shown}>{shown}</span></span>
    {since !== undefined && <span className="lc-row-time" aria-hidden="true">{workTime(now - since)}</span>}
  </p>;
}
