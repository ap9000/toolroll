import { useContext, useEffect, useId, useRef, useState } from "react";
import type { WorkflowList, WorkflowReview, WorkflowResult, WorkflowSelection, WorkflowRow } from "../workflow-start.js";
import { keyed } from "./mutation-key.js";
import { FormToken } from "./ui/post-form.js";
import { ReauthProof } from "./ui/step-up.js";
import { KButton, KDisclose, KField, KFilter, KIcon, KLinkButton, KNote, KNotice, KOverlay, KSelect, KTextarea } from "./ui/kit/index.js";
import { draftsEnded, pageRequest } from "./canvas/page-drafts.js";
import { move } from "./canvas/pane.js";
import { createLazyStyleLoader } from "./lazy-style.js";
import { Changed, wholeReview, type DraftReview } from "./workflow-pages.js";
import { whenHydrated } from "./render-env.js";

declare const __SO_WORKFLOW_PICKER_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(() => typeof __SO_WORKFLOW_PICKER_CSS__ === "string" ? __SO_WORKFLOW_PICKER_CSS__ : "", 3000);
/** For a read: in a task of its own once the page has hydrated in full, so the Workflows page never waits on it. */
const styled = () => new Promise<void>(resolve => whenHydrated(() => setTimeout(resolve, 0))).then(ensureStyles);
export { move };
/** The layout of a drafted workflow, loaded with the first draft. */
let DraftBody: typeof import("./workflow-draft.js").DraftBody | undefined;
const loadDraft = async () => { ({ DraftBody } = await import("./workflow-draft.js")); };
type Props = { trigger?: HTMLElement; project?: string | null; proposal?: number; close?: () => void; changed?: () => void };
function Review({ review }: { review: DraftReview }) {
  if (review.workflowDraft) {
    // Never the plain layout: it doesn't say what only a draft's own layout says.
    if (DraftBody === undefined) throw new Error("A draft was shown before its layout loaded.");
    return <>
      <DraftBody review={review} card={review.workflowDraft} />
      {!review.nonce && <KNote>Demo only</KNote>}
    </>;
  }
  const rows = review.rows?.every(r => ["fact", "note", "step", "branch"].includes(r.kind)) ? review.rows : [];
  const facts = rows.filter(row => row.kind === "fact");
  const steps = rows.filter(row => row.kind === "step" || row.kind === "branch");
  return <>
    <div><h3 tabIndex={-1}>{review.title}</h3><div className="wf-secondary">{review.project}</div></div>
    {facts.length ? <>
      <dl>{facts.map(({ label, text }) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}</dl>
      {rows.filter(row => row.kind === "note").map(({ text }, i) => <div key={i}>{text}</div>)}
      {steps.length > 0 && <section><h4>Steps</h4>
        <ol>{steps.map((step, i) => <li key={i}>{step.label}<div className="wf-secondary">{step.text}
          {step.kind === "branch" && <>
            {step.routes.map(({ answer, meaning, destination }, j) => <div key={j}>
              <bdi>{answer}</bdi>{meaning && <> · <bdi>{meaning}</bdi></>} → <bdi>{destination}</bdi>
            </div>)}
            {step.after}
          </>}
        </div></li>)}</ol>
      </section>}
    </> : review.lines.map((line, i) => <div key={i}>{line}</div>)}
    {!review.nonce && <KNote>Demo only</KNote>}
  </>;
}

/** Without a password yet: the way to set one, then back here. */
const SignInFully = () => <ReauthProof kind="typed-password" field="password"><KNote>Sign in fully to start a workflow.</KNote></ReauthProof>;

export default function WorkflowPicker({ trigger, project, proposal, close, changed }: Props) {
  const csrf = useContext(FormToken);
  const [list, show] = useState<WorkflowList & { canAct: boolean }>();
  const [query, search] = useState("");
  const [row, pick] = useState<WorkflowRow>();
  const [answers, edit] = useState<string[]>([]);
  const form = useId();
  const content = useRef<HTMLDivElement>(null);
  const [field, highlight] = useState<number>();
  const [dismissing, setDismissing] = useState(false);
  const [retrying, retry] = useState(false);
  const [review, present] = useState<DraftReview>();
  const [done, finish] = useState<WorkflowResult>();
  const [busy, wait] = useState(true);
  const [error, fail] = useState("");
  const request = useRef(0);
  const read = async <T,>(path: string, set: (data: T, more: (fields: Record<string, string>) => Promise<{ ok: true; data: T } | { ok: false }>) => unknown, fields?: Record<string, string>) => {
    const id = ++request.current;
    wait(true); fail(""); highlight(undefined);
    const ask = async (fields?: Record<string, string>): Promise<{ ok: true; data: T } | { ok: false }> => {
      const [response] = await Promise.all([pageRequest("/engine/workflows" + path, { cache: "no-store", headers: keyed({ accept: "application/json" }),
        ...(fields ? { method: "POST", body: new URLSearchParams({ csrf, ...fields }) } : {}) }), styled()]);
      if (response.status === 403 && !response.headers.get("content-type")?.includes("application/json")) {
        if (id === request.current) fail("Sign in fully to use workflows.");
        return { ok: false };
      }
      const data = await response.json();
      if (id !== request.current) return { ok: false };
      if (response.ok) return { ok: true, data };
      if (fields?.step === "preview" && Number.isInteger(data.field) && row?.questions[data.field] !== undefined) highlight(data.field);
      fail(data.said || "Sign in fully to use workflows.");
      return { ok: false };
    };
    try {
      const reply = await ask(fields);
      if (reply.ok) await set(reply.data, ask);
    } catch {
      await styled();
      if (id === request.current) fail(fields?.step === "confirm" ? "The reply was lost. Check Workflows before trying again." : "Couldn’t reach Toolroll. Check your connection and try again.");
    }
    finally {
      if (id === request.current) {
        if (fields?.step === "confirm") present(undefined);
        wait(false); retry(false);
      }
    }
  };
  const load = (id = project, offset = 0) => read<WorkflowList & { canAct: boolean }>("?project=" + encodeURIComponent(id ?? "") + "&offset=" + offset, page =>
    show(offset && list?.project === page.project ? { ...page, rows: [...list.rows, ...page.rows.filter(r => !list.rows.some(old => old.id === r.id))] } : page));
  const target = (item = row, values = answers): WorkflowSelection => proposal ? { proposal }
    : { project: list!.project, id: item!.id, revision: item!.revision, answers: values };
  const preview = (item = row, values = answers) => {
    const workflow = target(item, values);
    return read<WorkflowReview>("", async (first, more) => {
      const id = request.current;
      try {
        const whole = await wholeReview(first, cursor => more({ step: "preview", workflow: JSON.stringify({ ...workflow, cursor }) }));
        if (whole?.workflowDraft) await loadDraft();
        if (whole && id === request.current) present(whole);
      } catch (error) {
        if (!(error instanceof Changed)) throw error;
        if (id === request.current) fail(error.message);
      }
    }, { step: "preview", workflow: JSON.stringify(workflow) });
  };
  useEffect(() => {
    const clear = () => { ++request.current; show(undefined); pick(undefined); present(undefined); close?.(); };
    window.addEventListener(draftsEnded, clear);
    if (proposal) void preview(); else void load();
    return () => { ++request.current; window.removeEventListener(draftsEnded, clear); };
  }, [project, proposal, csrf]);
  const dismiss = async () => {
    wait(true); setDismissing(true);
    try {
      const res = await pageRequest("/chat/proposal/" + proposal + "/dismiss", { method: "POST", body: new URLSearchParams({ csrf }), headers: keyed({ accept: "application/json" }) });
      if ((await res.json()).ok) { close?.(); changed?.(); } else fail("Couldn’t dismiss this draft. Refresh the conversation.");
    } catch { fail("Check your connection and try again."); } finally { wait(false); setDismissing(false); }
  };
  const start = () => read<WorkflowResult>("", result => { finish(result); changed?.(); },
    { step: "confirm", workflow: JSON.stringify(target()), digest: review!.digest, nonce: review!.nonce });
  const useRow = (item: WorkflowRow) => {
    // A template opens on its steps, ready to change. Its name is one field there.
    if (item.template && item.href && list?.canAct) return window.location.assign(item.href);
    const values = item.questions.map((_, i) => item.defaults[i] ?? "");
    pick(item); edit(values); fail("");
    if (list?.canAct && !item.questions.length) void preview(item, values);
  };
  const back = () => { pick(undefined); highlight(undefined); present(undefined); finish(undefined); fail(""); };
  const rows = list?.rows.filter(item => [item.name, item.summary, ...item.questions].join(" ").toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  useEffect(() => {
    if (field !== undefined && !busy) {
      const input = content.current?.querySelectorAll("textarea")[field];
      input?.focus();
      input?.closest(".k-field")?.scrollIntoView({ block: "nearest" });
    }
    if (error && field === undefined) content.current?.scrollTo(0, 0);
  }, [field, busy, error]);
  useEffect(() => {
    if (review || row || done) {
      content.current?.scrollTo(0, 0);
      content.current?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
    }
  }, [review, row, done]);
  const primary = (label: string, act?: () => void, disabled = false) =>
    <KButton variant="primary" label={label} aria-label={label} disabled={busy || disabled} busy={busy && !dismissing && label}
      {...(act ? { onClick: act } : { type: "submit", form } as const)} />;
  const footer = done ? <>
    {!close && <KButton label="Workflows" onClick={() => { back(); void load(list?.project); }} />}
    {done.href && <KLinkButton variant={proposal ? "ghost" : "primary"} label="Open" href={done.href} />}
    {proposal && primary("Done", close)}
  </> : review || row ? <>
    {proposal ? <KButton variant="ghost" label="Dismiss draft" aria-label="Dismiss draft" disabled={busy} busy={dismissing && "Dismiss draft"} onClick={() => void dismiss()} />
      : <KButton variant="ghost" label="Back" disabled={busy} onClick={() => {
        if (review && row?.questions.length) { present(undefined); fail(""); } else back();
      }} />}
    {review ? primary(review.button, () => void start(), !review.nonce) : list?.canAct && primary("Review")}
  </> : !list && (error || retrying) ? primary(proposal ? "Review again" : "Try again", () => {
    retry(true);
    if (proposal) void preview(); else void load();
  }) : null;
  const body = <div data-kit-page="" data-workflow-picker="" aria-busy={busy}>
    <div className="wf-content" ref={content}>
      {error && field === undefined && <KNotice>{error}</KNotice>}
      {done ? <h3 tabIndex={-1} role="status">{done.said}</h3>
      : review ? <Review review={review} />
      : row ? <form id={form} onSubmit={e => { e.preventDefault(); if (!busy && list?.canAct) void preview(); }}>
        <h3 tabIndex={-1}>{row.name}</h3>
        {list?.canAct ? row.questions.map((q, i) =>
          <KField key={i} label={q} error={field === i ? error : null}>{({ id, describedBy, invalid }) =>
            <KTextarea id={id} aria-required={!i} aria-invalid={invalid} aria-describedby={describedBy}
              rows={2} disabled={busy} value={answers[i]} onChange={e => {
                if (field === i) { fail(""); highlight(undefined); }
                edit(answers.map((v, j) => j === i ? e.target.value : v));
              }} />}</KField>)
          : <SignInFully />}
        <KDisclose summary="About this workflow">
          <div>{row.detail ?? row.summary}</div>
          {!row.template && <KNote>{row.state}</KNote>}
          {row.href && <KLinkButton variant="ghost" label="Open workflow" href={row.href} />}
        </KDisclose>
      </form>
      : !list ? busy && !retrying && <span role="status" aria-label="Loading workflows" className="k-spin" />
      : <>
        {list.projects.length > 1 && <KSelect aria-label="Project" disabled={busy} value={list.project} items={list.projects.map(p => [p.id, p.name] as const)} onChange={e => void load(e.target.value)} />}
        {!list.canAct && <SignInFully />}
        {!list.rows.length ? <KNote>No workflows yet. Describe one to the Lead.</KNote> : <div className="wf-search">
          <KFilter label="Search workflows" value={query} onChange={search} />
          {query && <KButton variant="ghost" iconOnly="x" label="Clear search" onClick={() => {
            search(""); content.current?.querySelector("input")?.focus();
          }} />}
        </div>}
        {!rows.length && query && <KNote>No matching workflows.</KNote>}
        {[false, true].map(template => {
          const group = rows.filter(item => item.template === template);
          return group.length ? <section key={String(template)}>
            {template && <h4>Templates</h4>}
            {group.map(item => <div key={item.id} className="wf-line">
              <button data-flow={item.href?.split("/").pop()} className="wf-row" type="button" disabled={busy} onClick={() => useRow(item)}>
                <span>{item.name}<span className="wf-secondary">{item.summary}</span></span>
                <KIcon name="chevron" small />
              </button>
              {!close && list.canAct && !template && item.href && <KLinkButton variant="ghost" sm label="Edit" aria-label={"Edit " + item.name} href={item.href + "?edit=1"} />}
            </div>)}
          </section> : null;
        })}
        {list.more && <KButton disabled={busy} busy={busy && "More workflows"} label="More workflows" aria-label="More workflows" onClick={() => void load(list.project, list.offset)} />}
      </>}
    </div>
    {footer && <footer>{footer}</footer>}
  </div>;
  return close ? <KOverlay id="workflow-review" kind="drawer" title={proposal ? "Workflow" : "Workflows"} trigger={trigger ?? null} onClose={close}>{body}</KOverlay> : body;
}
