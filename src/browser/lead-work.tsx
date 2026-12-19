/** The work behind a lead answer (src/lead-work.ts), drawn the same while it runs and once it is saved: the lead's own
 * sentences, each group of finished steps as one row that opens in place, and one live row for what it is doing now.
 * A step that failed shows under its group without opening anything; a finished one never carries a check mark. */
import { useEffect, useState, type ReactNode } from "react";
import type { LeadWorkCall, LeadWorkPart } from "../lead-work-read.js";
import { replyPieces } from "../reply-shape.js";
import { VOCABULARY } from "../design/vocabulary.js";
import { KIcon } from "./ui/kit/index.js";

/** "14s", "2m 5s": how long an answer took, or has taken so far. */
export function workTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Shaped text through the same pieces a saved reply is drawn from (reply-shape.ts), as React text: bold anchors, inline
 * code and labelled links; fenced code stays as written. */
export function pieces(text: string): ReactNode[] {
  return replyPieces(text).map((piece, index) =>
    piece.kind === "bold" ? <strong key={index}>{piece.text}</strong>
      : piece.kind === "code" ? <code key={index}>{piece.text}</code>
        : piece.kind === "link" ? <a key={index} href={piece.url} rel="noopener noreferrer" target="_blank">{piece.label}</a>
          : piece.text);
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
          {worked.map(call => <li key={call.id}><span>{call.label}</span>{call.found !== undefined && <span>{call.found}</span>}</li>)}</ul></WorkFold>
      : <p className="lc-row"><span className="lc-row-label">{part.summary}</span></p>)}
    {failed.map(call => <p key={call.id} className="lc-failed" data-work-failed><KIcon mark={VOCABULARY.marks.failed} /><span><span>{call.label}.</span> {call.reason}</span></p>)}
  </div>;
}

/** Everything the lead said and did before its answer. */
export function WorkParts({ parts }: { parts: readonly LeadWorkPart[] }) {
  return <>{parts.map(part => part.kind === "work" ? <WorkRow key={part.id} part={part} />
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
  return <p className="lc-row lc-now" data-live-row>
    <span className="lc-pulse" aria-hidden="true"><i /><i /><i /></span>
    <span className="lc-row-label" role="status" data-live-status><span key={label}>{label}</span></span>
    {since !== undefined && <span className="lc-row-time" aria-hidden="true">{workTime(now - since)}</span>}
  </p>;
}
