import { useId, useState } from "react";
import type { BrowserActionCard } from "../browser-workspace.js";
import { crewAct } from "./crew-act.js";
import { ProviderMark } from "./components/provider-mark.js";
import { LeadAnswerCard } from "./lead-answer-card.js";
import { cn } from "./ui/index.js";
import { KButton, KLinkButton } from "./ui/kit/index.js";

const SENT_TITLE = { told: "Told", asked: "Asked", stopped: "Stopped", new: "New task for" };

/** What the Lead told, asked or stopped (lead-sent.ts): one line of its words, the rest and the acts on a click. */
function SentCard({ card, csrf, onChanged, readOnly }: { card: BrowserActionCard; csrf: string; onChanged: () => void; readOnly: boolean }) {
  const [shown, setShown] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const details = useId();
  const sent = card.sent!, link = card.links[0], title = `${SENT_TITLE[sent.act]} ${sent.name}`;
  const again = async () => {
    setBusy(true);
    setProblem(await crewAct(csrf, "crew.note.again", { card: card.id }));
    setBusy(false);
    onChanged();
  };
  return <div data-view="lead-sent" data-action-card={card.id} className="so-sent">
    <button type="button" className="so-sent-row" aria-expanded={shown} aria-controls={details} onClick={() => { setShown(!shown); }}>
      <span className="so-sent-head">
        {sent.provider && <ProviderMark provider={sent.provider} size={16} />}
        <strong>{title}</strong>
        <span className={cn("so-sent-state", sent.alert && "is-alert")}>{sent.status}</span>
      </span>
      {sent.text && <span className={cn("so-sent-text", shown && "is-open")}>{sent.text}</span>}
    </button>
    {(shown || sent.alert) && <div id={details} className="so-sent-more">
      {shown && <dl>
        <div><dt>Sent by</dt><dd>{sent.by}</dd></div>
        {sent.readAt && <div><dt>Read</dt><dd><time dateTime={sent.readAt}>{new Date(sent.readAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></dd></div>}
        {sent.why && <p>{sent.why}</p>}
      </dl>}
      <div className="so-sent-acts">
        {sent.again && !readOnly && <KButton variant="tinted" sm disabled={busy} busy={busy ? "Sending…" : false} onClick={() => { void again(); }} label="Send again" />}
        {link && <KLinkButton variant="ghost" sm href={link.href} label={card.crew?.stopped ? "Start again" : sent.act === "new" ? "Open task" : `Open ${sent.name}`} />}
      </div>
    </div>}
    {problem && <p role="alert">{problem}</p>}
  </div>;
}

/** At most three show at first, so a busy reply stays readable. */
export function SentCards({ cards, ...rest }: { cards: BrowserActionCard[]; csrf: string; onChanged: () => void; readOnly: boolean }) {
  const [all, setAll] = useState(false);
  return <>
    {(all ? cards : cards.slice(0, 3)).map(card => card.sent?.answer ? <LeadAnswerCard key={card.id} id={card.id} sent={card.sent} href={card.links[0]?.href} {...rest} /> : <SentCard key={card.id} card={card} {...rest} />)}
    {!all && cards.length > 3 && <div className="so-crew-line"><button type="button" onClick={() => { setAll(true); }}>{cards.length - 3} more</button></div>}
  </>;
}
