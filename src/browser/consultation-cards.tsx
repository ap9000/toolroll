import { useState } from "react";
import type { LeadConsultation } from "../contracts/lead-consultation.js";
import { chatResultHref } from "../chat-controls.js";
import { keyed } from "./mutation-key.js";
import { Button } from "./ui/button.js";
import { Textarea } from "./ui/form-controls.js";

const closed = { stale: "Details changed. Ask again.", revoked: "Access changed.", expired: "Request expired.", declined: "Request cancelled." };

function Card({ row, csrf, incoming, refresh }: { row: LeadConsultation; csrf: string; incoming: boolean; refresh: () => void }) {
  const { destination, brief, answer, status } = row;
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState("");
  const [summary, setSummary] = useState("");
  async function send(action: "confirm" | "decline" | "answer") {
    setPending(true);
    setProblem("");
    try {
      const response = await fetch("/api/consultations/" + row.id + "/" + action, { method: "POST",
        credentials: "same-origin",
        signal: AbortSignal.timeout(20_000),
        headers: keyed({ accept: "application/json", "content-type": "application/json", "x-csrf-token": csrf }),
        body: JSON.stringify(action === "answer" ? { summary, recommendations: [], candidateDigest: row.candidateDigest } : {}) });
      const value = await response.json().catch(() => null) as { ok?: boolean; message?: string } | null;
      if (!response.ok || !value?.ok) setProblem(value?.message || "Refresh and try again.");
      else if (action === "answer") setSummary("");
      if (response.ok || response.status === 409 || response.status === 403) refresh();
    } catch { setProblem("Delivery uncertain. Retry to check the saved request."); }
    finally { setPending(false); }
  }
  const name = destination.name;
  const href = destination.kind === "task" ? "/chat?task=" + encodeURIComponent(destination.taskId)
    : destination.conversationId ? "/chat?conversation=" + encodeURIComponent(destination.conversationId) : "/chat?private=1";
  const heading = status === "proposed" ? "Ask " + name + " to " + row.purpose + "?" :
    status === "dispatched" ? incoming ? "Request from " + row.source.name : "Waiting for " + name :
    status === "answered" ? answer?.author + " replied" : closed[status];
  return <article className="my-3 grid min-w-0 gap-2 rounded-lg bg-muted p-4 text-sm [overflow-wrap:anywhere]">
    <strong>{heading}</strong>
    {answer && <div>
      <time className="text-muted-foreground" dateTime={answer.answeredAt}>{answer.answeredAt.slice(0, 16).replace("T", " ") + " UTC"}</time>
      <p>{answer.summary}</p>
      {answer.recommendations.map((s, i) => <p key={i}>{s}</p>)}
    </div>}
    {!answer && <span>{brief.objective}</span>}
    {status === "proposed" && <span className="text-muted-foreground">{row.projectIds.map(p => p.split("/").pop()).join(", ")} · {row.audienceNote}</span>}
    {(status === "proposed" || status === "dispatched" || answer) && <details className="m-0! border-0! bg-transparent! p-0! shadow-none!">
      <summary className="min-h-11 cursor-pointer py-3">{status === "proposed" ? "Review shared details" : "Shared details"}</summary>
      <div className="grid gap-1">
        {answer && <p>{brief.objective}</p>}
        {destination.roomTitle && <p>Thread · {destination.roomTitle}</p>}
        {row.projectIds.map(p => <p key={p}>Project · {p}</p>)}
        {row.taskId && <p>Task · {row.taskId}{row.runId && " · Run " + row.runId}{row.resultId && " · Result " + row.resultId}</p>}
        {row.taskId && row.resultId && <a className="min-h-11 py-3 underline" href={chatResultHref(row.taskId, Number(row.resultId))}>View result</a>}
        {row.candidateDigest && <p>Version · {row.candidateDigest}</p>}
        {brief.currentState && <p>Progress · {brief.currentState}</p>}
        {brief.acceptance.map((s, i) => <p key={i}>Required · {s}</p>)}
        {brief.constraints.map((s, i) => <p key={i}>Limit · {s}</p>)}
        {brief.refs.map((s, i) => <p key={i}>Reference · {s}</p>)}
      </div>
    </details>}
    {status === "proposed" && <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" className="min-h-11 whitespace-nowrap" disabled={pending} onClick={() => void send("decline")}>Cancel</Button>
      <Button className="min-h-11 whitespace-nowrap" disabled={pending} onClick={() => void send("confirm")}>{name.length > 16 ? "Send request" : "Ask " + name}</Button>
    </div>}
    {status === "dispatched" && (incoming ? <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void send("answer"); }}>
      {row.source.shared && <p>Your reply goes to a shared thread.</p>}
      <Textarea aria-label="Reply" value={summary} onChange={event => setSummary(event.target.value)} maxLength={1000} required rows={2} />
      <Button className="min-h-11 justify-self-end whitespace-nowrap" type="submit" disabled={pending || !summary.trim()}>Send reply</Button>
    </form> : <a className="min-h-11 py-3 underline" href={href}>View conversation</a>)}
    {problem && <p role="alert">{problem}</p>}
  </article>;
}

export function ConsultationCards({ thread, csrf, rows, task, refresh }: {
  thread: string | null; csrf: string; rows: LeadConsultation[] | null; task?: string | null; refresh: () => void;
}) {
  if (!rows) return <p role="alert">Couldn’t check requests. <Button variant="ghost" className="min-h-11 whitespace-nowrap" onClick={refresh}>Retry</Button></p>;
  return <>{rows.map(row => {
    const p = row.destination;
    const incoming = p.kind === "task" ? p.taskId === task : p.conversationId === thread || (p.kind === "lead" && p.leadId === thread);
    return <Card key={row.id} row={row} incoming={incoming} csrf={csrf} refresh={refresh} />;
  })}</>;
}
