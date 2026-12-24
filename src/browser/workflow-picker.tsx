import { useContext, useEffect, useRef, useState } from "react";
import type { WorkflowList, WorkflowReview, WorkflowResult, WorkflowSelection, WorkflowRow } from "../workflow-start.js";
import { keyed } from "./mutation-key.js";
import { FormToken } from "./ui/post-form.js";
import { KButton, KField, KInput, KLinkButton, KNote, KNotice, KOverlay, KSelect, KTextarea } from "./ui/kit/index.js";
import { draftsEnded, pageRequest } from "./canvas/page-drafts.js";
import { move } from "./canvas/pane.js";

export { move };
type Props = { trigger?: HTMLElement; project?: string | null; proposal?: number; close?: () => void; changed?: () => void };
export default function WorkflowPicker({ trigger, project, proposal, close, changed }: Props) {
  const csrf = useContext(FormToken);
  const [list, show] = useState<WorkflowList & { canAct: boolean }>();
  const [query, search] = useState("");
  const [row, pick] = useState<WorkflowRow>();
  const [answers, edit] = useState<string[]>([]);
  const [details, inspect] = useState<WorkflowRow>();
  const [review, present] = useState<WorkflowReview>();
  const [done, finish] = useState<WorkflowResult>();
  const [busy, wait] = useState(true);
  const [error, fail] = useState("");
  const request = useRef(0);
  const read = async <T,>(path: string, set: (data: T) => void, fields?: Record<string, string>) => {
    const id = ++request.current;
    wait(true); fail("");
    try {
      const response = await pageRequest("/engine/workflows" + path, { cache: "no-store", headers: keyed({ accept: "application/json" }),
        ...(fields ? { method: "POST", body: new URLSearchParams({ csrf, ...fields }) } : {}) });
      if (response.status === 403 && !response.headers.get("content-type")?.includes("application/json")) {
        if (id === request.current) fail("Sign in fully to use workflows.");
        return;
      }
      const data = await response.json();
      if (id !== request.current) return;
      if (response.ok) set(data);
      else fail(data.said || "Sign in fully to use workflows.");
    } catch {
      if (id === request.current) fail(fields?.step === "confirm" ? "The reply was lost. Check Workflows before trying again." : "Couldn’t reach Toolroll. Check your connection and try again.");
    }
    finally {
      if (id === request.current) {
        if (fields?.step === "confirm") present(undefined);
        wait(false);
      }
    }
  };
  const load = (id = project, offset = 0) => read<WorkflowList & { canAct: boolean }>("?project=" + encodeURIComponent(id ?? "") + "&offset=" + offset, page =>
    show(offset && list?.project === page.project ? { ...page, rows: [...list.rows, ...page.rows.filter(r => !list.rows.some(old => old.id === r.id))] } : page));
  const target = (item = row, values = answers): WorkflowSelection => proposal ? { proposal }
    : { project: list!.project, id: item!.id, revision: item!.revision, answers: values };
  const preview = (item = row, values = answers) => read("", present, { step: "preview", workflow: JSON.stringify(target(item, values)) });
  useEffect(() => {
    const clear = () => { ++request.current; show(undefined); pick(undefined); present(undefined); close?.(); };
    window.addEventListener(draftsEnded, clear);
    if (proposal) void preview(); else void load();
    return () => { ++request.current; window.removeEventListener(draftsEnded, clear); };
  }, [project, proposal, csrf]);
  const dismiss = async () => {
    wait(true);
    try {
      const res = await pageRequest("/chat/proposal/" + proposal + "/dismiss", { method: "POST", body: new URLSearchParams({ csrf }), headers: keyed({ accept: "application/json" }) });
      if ((await res.json()).ok) { close?.(); changed?.(); } else fail("Couldn’t dismiss this draft. Refresh the conversation.");
    } catch { fail("Check your connection and try again."); } finally { wait(false); }
  };
  const start = () => read<WorkflowResult>("", result => { finish(result); changed?.(); },
    { step: "confirm", workflow: JSON.stringify(target()), digest: review!.digest, nonce: review!.nonce });
  const useRow = (item: WorkflowRow) => {
    const values = item.questions.map((_, i) => item.defaults[i] ?? "");
    inspect(undefined); pick(item); edit(values); fail("");
    if (!item.questions.length) void preview(item, values);
  };
  const back = () => { pick(undefined); inspect(undefined); present(undefined); finish(undefined); fail(""); };
  const rows = list?.rows.filter(item => (item.name + " " + item.summary).toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const body = <div data-kit-page="" data-workflow-picker="" className="grid gap-4 min-w-0" style={{ overflowWrap: "anywhere", gridTemplateColumns: "minmax(0, 1fr)" }}>
    {error && <KNotice>{error}</KNotice>}
    {done ? <><strong role="status">{done.said}</strong>{done.href && <KLinkButton label="Open" href={done.href} />}
      {!close && <KButton label="Workflows" onClick={() => { back(); void load(list?.project); }} />}</>
    : review ? <>
      <h3>{review.title} · {review.project}</h3>
      {review.lines.map((line, i) => <p key={i} className="whitespace-pre-wrap">{line}</p>)}
      <div className="k-acts">{!proposal && <KButton variant="ghost" disabled={busy} label="Back" onClick={() => { if (row?.questions.length) present(undefined); else back(); fail(""); }} />}
        {proposal && <KButton variant="ghost" label="Dismiss draft" disabled={busy} onClick={() => void dismiss()} />}
        <KButton variant="primary" label={review.button} disabled={busy || !review.nonce} onClick={() => void start()} /></div>
      {!review.nonce && <KNote>Demo only</KNote>}
    </> : proposal ? !busy && <KButton variant="primary" label="Review again" onClick={() => void preview()} />
    : row ? <form className="grid gap-4" onSubmit={e => { e.preventDefault(); void preview(); }}>
      <h3>{row.name}</h3>
      {row.questions.map((q, i) => <KField key={i} label={q}>{({ id }) => <KTextarea id={id} required={!i} rows={2} disabled={busy} value={answers[i]}
        onChange={e => edit(answers.map((v, j) => j === i ? e.target.value : v))} />}</KField>)}
      <div className="k-acts"><KButton label="Back" variant="ghost" disabled={busy} onClick={back} /><KButton type="submit" variant="primary" disabled={busy} label="Review" /></div>
    </form> : details ? <><h3>{details.name}</h3><p>{details.detail ?? details.summary} · {details.state}</p>{details.questions.map((q, i) => <p key={i}>{q}</p>)}
      <div className="k-acts"><KButton label="Back" variant="ghost" onClick={back} /><KButton label="Use workflow" disabled={!list?.canAct} onClick={() => useRow(details)} /></div></>
    : !list ? !busy && <KButton label="Try again" onClick={() => void load()} /> : <>
      {list.projects.length > 1 && <KSelect aria-label="Project" disabled={busy} value={list.project} items={list.projects.map(p => [p.id, p.name] as const)} onChange={e => void load(e.target.value)} />}
      {!list.canAct && <KNote>Sign in fully to start a workflow.</KNote>}
      {!list.rows.length ? <KNote>No workflows yet. Describe one to the Lead.</KNote> : <KInput type="search" aria-label="Search workflows" placeholder="Search workflows" value={query} onChange={e => search(e.target.value)} />}
      {!rows.length && query && <KNote>No matching workflows.</KNote>}
      {rows.map((item, i) => <div key={item.id}>
        {item.template && !rows[i - 1]?.template && <h3 className="k-label">Templates</h3>}
        <div className="flex items-center gap-2" data-flow={item.href?.split("/").pop()}>
          <button className="grow min-w-0 text-left py-2" type="button" disabled={busy || !list.canAct} onClick={() => useRow(item)}>
            <strong>{item.name}</strong><div className="k-note truncate">{item.summary}</div><span className="k-note">{item.state}</span>
          </button>
          {item.href ? <KLinkButton variant="ghost" style={{ minHeight: 44 }} label="Details" href={item.href} /> : <KButton variant="ghost" style={{ minHeight: 44 }} label="Details" onClick={() => inspect(item)} />}
        </div>
      </div>)}
      {list.more && <KButton disabled={busy} label="More workflows" onClick={() => void load(list.project, list.offset)} />}
    </>}
    {busy && <p role="status" className="k-note">{review ? "Confirming…" : "Loading…"}</p>}
  </div>;
  return close ? <KOverlay id="workflow-review" kind="drawer" title={proposal ? "Workflow" : "Workflows"} trigger={trigger ?? null} onClose={close}>{body}</KOverlay> : body;
}
