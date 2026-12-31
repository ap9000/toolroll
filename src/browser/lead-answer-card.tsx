import { useState } from "react";
import type { BrowserActionCard } from "../browser-workspace.js";
import { crewAct } from "./crew-act.js";
import { SEND_BACK_NOTE } from "./send-back-note.js";
import { ProviderMark } from "./components/provider-mark.js";
import { cn } from "./ui/index.js";
import { KButton, KLinkButton, KTextarea } from "./ui/kit/index.js";

type Sent = NonNullable<BrowserActionCard["sent"]>;

/** A question the Lead answered from what the person had settled: the question, the answer, where it comes from, and Change.
 * The same card in the chat and on the task. It asks for nothing, so nothing here is marked as waiting. */
export function LeadAnswerCard({ id, sent, csrf, onChanged, readOnly, href }: { id: number; sent: Sent; csrf: string; onChanged: () => void; readOnly: boolean; href?: string | undefined }) {
  const [shown, setShown] = useState(false);
  const [words, setWords] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const answer = sent.answer!, title = answer.was === undefined ? "Answered by the Lead" : "Answer changed";
  const send = async () => {
    setBusy(true);
    const refused = await crewAct(csrf, "crew.answer.change", { card: id, answer: words });
    setBusy(false);
    setProblem(refused);
    if (refused === null) { setWords(null); onChanged(); }
  };
  const back = () => {
    try { sessionStorage.setItem(SEND_BACK_NOTE + sent.task, answer.sendBack!); } catch { /* The form opens without it. */ }
    window.location.assign(`/t/${encodeURIComponent(sent.task)}?tab=result#request-changes`);
  };
  return <div data-view="lead-answer" data-action-card={id} className="so-sent">
    <button type="button" className="so-sent-row" aria-expanded={shown} onClick={() => { setShown(!shown); }}>
      <span className="so-sent-head">
        {sent.provider && <ProviderMark provider={sent.provider} size={16} />}
        <strong>{title}</strong>
        <span className="so-sent-state">{sent.status}</span>
      </span>
      <span className={cn("so-sent-text", shown && "is-open")}>{sent.name} asked: {answer.asked}</span>
      <span className={cn("so-sent-text so-sent-answer", shown && "is-open")}>{sent.text}</span>
    </button>
    {answer.was === undefined ? <p className="so-sent-from">{answer.from}</p> : <p className="so-sent-from">Replaced the Lead’s answer: <s>{answer.was}</s></p>}
    {answer.sendBack !== undefined && <p>{sent.name} had finished already. Send the result back with this answer.</p>}
    {words !== null && <label className="so-sent-edit">Your answer
      <KTextarea rows={2} maxLength={1500} value={words} autoFocus onChange={event => { setWords(event.target.value); }} /></label>}
    <div className="so-sent-acts">
      {words !== null ? <>
        <KButton variant="primary" sm label={`Send to ${sent.name}`} disabled={busy || words.trim() === ""} busy={busy ? "Sending…" : false} onClick={() => { void send(); }} />
        <KButton variant="ghost" sm label="Cancel" disabled={busy} onClick={() => { setWords(null); setProblem(null); }} />
      </> : <>
        {answer.change && !readOnly && <KButton variant="tinted" sm label="Change" onClick={() => { setWords(""); }} />}
        {answer.sendBack !== undefined && !readOnly && <KButton variant="tinted" sm label="Send back" onClick={back} />}
        {href && <KLinkButton variant="ghost" sm href={href} label={`Open ${sent.name}`} />}
      </>}
    </div>
    {problem && <p role="alert">{problem}</p>}
  </div>;
}
