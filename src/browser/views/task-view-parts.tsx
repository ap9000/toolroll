/**
 * Native React JSX views for TaskView's typed plan, approval, lead blocks,
 * sections, manage panels, and cancel form (replacing all remaining <Html> slots).
 */
import { Fragment, Suspense, lazy, type ReactElement } from "react";
import type {
  BrowserPlanEditor,
  BrowserScopeFormData,
  BrowserTaskAgentsCard,
  BrowserTaskApproval,
  BrowserTaskLeadBlock,
  BrowserTaskSection,
  BrowserTaskSectionContent,
  BrowserTaskView,
} from "../../browser-workspace.js";
import type { EvidencePack } from "../../evidence-pack.js";
import { fullWhen, shortWhen } from "../../when.js";
import { cn } from "../ui/kit/utils.js";
import { renderNow, renderZone } from "../render-env.js";
import { BeforeAfterProof, PlanSheet, PostForm, ReauthProof } from "../ui/index.js";
import { EvidenceRecordParts } from "./evidence-record.js";
import { KActs, KButton, KDisclose, KField, KInput, KLinkButton, KTextarea } from "../ui/kit/index.js";
import {
  CompletionReceiptCard,
  CoordinatorProposalCard,
  DecisionCard,
  ExecutionPlanBody,
  PlanRevisionLedgerCard,
  TaskControlCard,
  TaskFamilyHistory,
} from "../ui/task-parts.js";

const sentenceCase = (words: string): string => words === "" ? "" : words.charAt(0).toUpperCase() + words.slice(1);
const safeWebUrl = (url: string | null): string | null => url !== null && /^https?:\/\//i.test(url) ? url : null;

function WhenTime({ iso }: { iso: string | null }) {
  if (iso === null) return <>—</>;
  const zone = renderZone();
  return <time dateTime={iso} title={fullWhen(iso, zone)}>{shortWhen(iso, renderNow(), zone)}</time>;
}


export function TaskApprovalCard({ approval, className }: { approval: BrowserTaskApproval; className?: string }) {
  let content: ReactElement;
  switch (approval.kind) {
    case "plan-unavailable":
      content = <div className="card approve-form approve-problem">
        <p>{approval.problem}</p>
        {approval.retry && <PostForm action={approval.retry.action}>
          <input type="hidden" name="source" value={approval.retry.source} />
          <KButton type="submit" label="Plan again" />
        </PostForm>}
      </div>;
      break;
    case "revision-problem":
      content = <div className="card approve-form approve-problem">
        <p><strong>Can&apos;t approve this revision yet:</strong> {approval.problem}.</p>
      </div>;
      break;
    case "unresolved-profile":
      content = <div className="card approve-form">
        <p><strong>Filed, but it can&apos;t be approved yet</strong> — {approval.note}</p>
        <p className="ceremony-road"><a className="button-link" href={approval.editHref}>Edit the plan →</a></p>
      </div>;
      break;
    case "consent-closed":
      content = <div className="card approve-form consent-closed" id="approve">
        <p><strong>This task is waiting on you: {approval.title.toLowerCase()}.</strong></p>
        <p className="meta">{approval.why}</p>
        <p className="ceremony-road"><a className="button-link" href={approval.href}>{approval.actionLabel.toLowerCase()}</a></p>
      </div>;
      break;
    case "sheet":
      content = <div className="task-plan-review">
        <PlanSheet sheet={approval.sheet} />
      </div>;
      break;
  }
  if (!approval.leads) {
    return <details className={cn("task-secondary-approval", className)}>
      <summary>Updated approval terms</summary>
      {content}
    </details>;
  }
  return <div className={className}>{content}</div>;
}

export function TaskPlanCard({ plan, className }: { plan: NonNullable<BrowserTaskView["plan"]>; className?: string }) {
  const card = plan.card ?? null;
  const docEditor = plan.docEditor ?? null;
  return <div className={cn("so-task-plan-body", className)}>
    {card !== null && (
      card.kind === "updating" ? <div className="card plan-card">
        <span className="eyebrow">plan updating</span>
        <p className="meta">Your updated request is saved. The planner will revise the steps before any agent builds.</p>
      </div>
      : card.kind === "requested" ? <div className="card plan-card">
        <span className="eyebrow">plan</span>
        <p>{card.planAuto ? "Planning requested. Automatic approval is enabled for a verified plan that keeps your filed plan. Amendments and unanswered questions still pause." : "Planning requested — no execution plan written yet."}</p>
      </div>
      : <section className="card plan-card" id="plan">
          <div className="plan-card-head">
            <div>
              <span className="eyebrow">{card.approved ? "approved plan" : "plan"}</span>
              {card.milestoneCount !== null && <h2>{card.milestoneCount} step{card.milestoneCount === 1 ? "" : "s"}</h2>}
            </div>
            <span className="badge">{card.standing}</span>
          </div>
          {card.contract !== null && "problem" in card.contract && <p className="problem">{card.contract.problem}</p>}
          <ExecutionPlanBody parsed={card.parsed} document={card.document} />
        </section>
    )}
    {plan.sheet != null && <PlanSheet sheet={plan.sheet} />}
    {docEditor !== null && <details className="plan-edit" id="plan-edit">
      <summary>Edit steps</summary>
      <PostForm action={docEditor.action}>
        <input type="hidden" name="saw-plan" value={docEditor.sawPlan} />
        <label className="k-field">
          <span className="k-label">Plan document</span>
          <textarea className="k-textarea mono" name="plan-document" rows={16} defaultValue={docEditor.document} required />
        </label>
        <button type="submit">Save edited plan</button>
      </PostForm>
    </details>}
  </div>;
}

export function TaskCancelForm({
  cancel,
  className,
}: {
  cancel: NonNullable<BrowserTaskView["cancel"]>;
  className?: string;
}) {
  return <div className={cn("cancel-confirm", className)}>
    <p className="meta">Cancelling stops any waiting or future runs. Work already done on the branch is not deleted.</p>
    <PostForm action={cancel.action}>
      {Object.entries(cancel.fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {cancel.hasCoordinator && <label>
        Reason for cancellation
        <textarea name="reason" rows={3} maxLength={500} required defaultValue={cancel.draft ?? ""} />
      </label>}
      <button type="submit" className="danger">Confirm cancellation</button>
    </PostForm>
  </div>;
}

const LeadAnswerCard = lazy(() => import("../lead-answer-card.js").then(module => ({ default: module.LeadAnswerCard })));

export function TaskLeadCard({ block }: { block: BrowserTaskLeadBlock }) {
  const wrapClass = `so-task-lead so-task-lead--${block.key}`;
  switch (block.key) {
    case "history":
      return <div className={wrapClass}><TaskFamilyHistory history={block.history} /></div>;
    case "control":
      return <div className={wrapClass}><TaskControlCard data={block.control} /></div>;
    case "problem":
      return <div className={wrapClass}><p className="problem" role="alert">{block.text}</p></div>;
    case "questions":
      return <div className={wrapClass} id="task-questions">
        {block.cards.map(card => <DecisionCard key={card.id} card={card} />)}
      </div>;
    case "lead-answers":
      return <div className={wrapClass}><Suspense>{block.cards.map(one => <LeadAnswerCard key={one.card} id={one.card} sent={one.sent} csrf={block.csrf} readOnly={block.csrf === ""} onChanged={() => { window.location.reload(); }} />)}</Suspense></div>;
    case "plan-revisions":
      return <div className={wrapClass}><PlanRevisionLedgerCard ledger={block.ledger} /></div>;
    case "route-change":
      return <div className={wrapClass}><p className="card meta">{block.text}</p></div>;
    case "fast-grown":
      return <div className={cn("card", wrapClass)}>
        <p>{block.text}</p>
        <PostForm action={block.action} className="inline">
          <button type="submit">Keep changes and approve</button>
        </PostForm>
      </div>;
    case "pull-request": {
      const pr = block.pr;
      const taskPath = `/t/${encodeURIComponent(pr.taskId)}`;
      if (pr.view === null) {
        if (pr.offer === null) return null;
        return <section className={cn("card pull-request", wrapClass)} id="merge" data-pull-request="none">
          <div className="pull-request-head"><strong>No pull request</strong></div>
          <p className="meta">This result was completed without one.</p>
          <PostForm action={`${taskPath}/complete`} className="pull-request-act">
            <input type="hidden" name="receipt" value={pr.offer.digest} />
            <input type="hidden" name="run" value={String(pr.offer.runId)} />
            <input type="hidden" name="publish" value="1" />
            <button type="submit" className="secondary">Open a pull request</button>
          </PostForm>
        </section>;
      }
      const view = pr.view;
      const url = safeWebUrl(view.prHref);
      const tone = view.state === "ready" || view.state === "merged" ? "ok" : view.state === "failing" || view.state === "failed" ? "problem" : "waiting";
      return <section className={cn("card pull-request", `pull-request--${tone}`, wrapClass)} id="merge" data-pull-request={view.state}>
        <div className="pull-request-head">
          <strong>{view.label}</strong>
          {view.prNumber !== null && (url !== null
            ? <a href={url} className="mono" rel="noreferrer" target="_blank">PR #{view.prNumber}</a>
            : <span className="mono">PR #{view.prNumber}</span>)}
        </div>
        <p className="meta">
          {view.detail}
          {view.revisionHref !== null && <> <a href={view.revisionHref}>Open revision</a></>}
        </p>
        {view.mergeCommitShort !== null && <p className="meta">Merge commit <span className="mono">{view.mergeCommitShort}</span></p>}
        {view.canMerge && view.prNumber !== null && <PostForm action={`${taskPath}/merge`} className="pull-request-act" data-merge-form="">
          <input type="hidden" name="run" value={String(view.runId)} />
          <p className="meta">
            {view.mergeMethod === "squash" ? "Squash-merges" : view.mergeMethod === "rebase" ? "Rebase-merges" : "Merges"} PR #{view.prNumber} into {view.targetBranch} and deletes its branch.
          </p>
          <ReauthProof kind="typed-password" field="token" fastAct="pr-merge">
            <label>Password<input type="password" name="token" autoComplete="current-password" required /></label>
          </ReauthProof>
          {view.needsAnyway ? <>
            <input type="hidden" name="anyway" value="1" />
            <button type="submit" className="secondary">Merge anyway</button>
          </> : <button type="submit">Merge PR #{view.prNumber}</button>}
        </PostForm>}
      </section>;
    }
    case "landed":
    case "landing": {
      const l = block.landing;
      const taskPath = `/t/${encodeURIComponent(l.taskId)}`;
      if (l.kept !== null) {
        return <section className={cn("card", wrapClass)} id="land" data-landing="kept">
          <strong>Landing commit {l.kept.commitShort} is ready</strong>
          <p className="meta">Your project folder has {l.kept.branch} checked out, so Toolroll didn&apos;t touch it.</p>
          {l.kept.command === null ? <p>{l.kept.words}</p> : <p>To bring it in: <code className="k-mono" data-land-command="">{l.kept.command}</code></p>}
        </section>;
      }
      const title = l.landed !== null && !l.canLand ? l.landed : "Not on your branch yet";
      return <section className={cn("card", wrapClass)} id="land" data-landing={l.landed === null ? "no" : "yes"}>
        <strong>{title}</strong>
        {l.canLand && l.behind != null && <p className="meta">{l.behind.say}</p>}
        {l.canLand && l.behind?.act != null && <PostForm action={l.behind.act.action} className="inline" data-land-update="">
          <input type="hidden" name="intent" value="revise" />
          <input type="hidden" name="approve" value={l.behind.act.buildNow ? "1" : "0"} />
          <input type="hidden" name="batch" value={l.behind.act.batch} />
          <input type="hidden" name="source" value={l.behind.act.source} />
          <input type="hidden" name="request" value={l.behind.act.request} />
          <input type="hidden" name="return" value={l.behind.act.returnTo} />
          <input type="hidden" name="context" value={l.behind.act.note} />
          <input type="hidden" name="note" value="" />
          <button type="submit">Update and check again</button>
        </PostForm>}
        {l.canLand && l.behind == null && <p className="meta">You see where it lands before anything moves.</p>}
        {l.canLand && l.behind == null && <PostForm action={`${taskPath}/land`} className="inline">
          <button type="submit">Land it</button>
        </PostForm>}
        {!l.canLand && l.canUndo && <PostForm action={`${taskPath}/land`} className="inline">
          <input type="hidden" name="undo" value="1" />
          <button type="submit" className="ghost">Undo landing</button>
        </PostForm>}
      </section>;
    }
    case "needs-scope":
      return <div className={cn("card", wrapClass)}>
        <strong>No plan written yet</strong>
        <p className="meta">{block.coordinatorLabel ? `Filed by ${block.coordinatorLabel}. ` : ""}Write the plan below before approving this task.</p>
      </div>;
    case "mirror": {
      const safeLink = safeWebUrl(block.linkHref);
      return <section className={cn("card mirror-card", wrapClass)}>
        <div className="mirror-head">
          <strong>{block.label}</strong>
          {safeLink !== null && <a href={safeLink} target="_blank" rel="noreferrer">Open</a>}
        </div>
        <p className="meta">{block.stateText}</p>
        {block.reopenAction !== null && <PostForm action={block.reopenAction} className="row">
          <ReauthProof kind="step-up" field="token"><input type="password" name="token" placeholder="your password" aria-label="your password" autoComplete="current-password" /></ReauthProof>
          <button type="submit">Reopen — the approved plan stands</button>
        </PostForm>}
      </section>;
    }
    case "attempt":
      return <section className={cn("card attempt-live", wrapClass)} id="live-attempt" data-live-run={block.runId}>
        <p><strong>Build #{block.runId} · {block.runner} · running <WhenTime iso={block.startedAt} /> ({block.minutes}m)</strong></p>
        {block.degradedText !== null && <p className="meta">{block.degradedText}</p>}
        {block.peekable && <>
          <p className="meta">What is changing right now</p>
          <div id="run-peek"><p className="meta">Watching… the first look lands within 15 seconds</p></div>
          <p className="meta" id="run-peek-stamp" />
        </>}
        <p className="row"><a href={`/r/${block.runId}`}>full build view →</a></p>
      </section>;
  }
}

function AgentsCard({ agents }: { agents: BrowserTaskAgentsCard }) {
  const action = `/t/${encodeURIComponent(agents.taskId)}/route`;
  const controlsAllowed = agents.canEdit && agents.view.editable;
  const p = agents.view.projection;
  const standingBadge = agents.view.kind === "unreadable" ? "Cannot be read"
    : agents.view.source === "approved" ? "Approved"
    : agents.view.source === "proposed" ? "Awaiting approval" : "Live";
  const seenProviders = new Set<string>();
  const availLegs = p === null ? [] : p.legs.filter(leg => {
    if (seenProviders.has(leg.provider)) return false;
    seenProviders.add(leg.provider);
    return true;
  });
  const roleLabel: Record<string, string> = { plan: "Planner", build: "Builder", repair: "Repair", review: "Reviewer" };
  return <section className="card agents-card" id="agents" aria-label="agents">
    <div className="agents-head">
      <h3>Agents</h3>
      <div className="agents-badges">
        {p !== null && p.riskTitle !== "Routine" && <span className="badge">{sentenceCase(p.riskTitle)}</span>}
        {p !== null && <span className="badge">{sentenceCase(p.postureWords)}</span>}
        <span className="badge">{standingBadge}</span>
      </div>
    </div>
    <p className="agents-summary">{agents.summary}</p>
    {agents.view.kind === "unreadable" ? <>
      {agents.view.problem !== null && <p className="problem">{agents.view.problem}</p>}
      <p className="meta">Nothing runs for this task until its plan is saved again and approved.</p>
    </> : p !== null && <>
      <p className="meta agents-availability-label">Availability right now</p>
      <ul className="agents-availability">
        {availLegs.map(leg => <li key={leg.provider} className={`agents-availability-${leg.readiness}`}>
          <span className="mono">{leg.provider}</span>{" "}
          {leg.readiness === "ready" ? "ready" : leg.readiness === "unavailable" ? "unavailable" : "not yet checked"}
          {leg.readiness === "unavailable" && leg.readinessReason !== null && ` (${leg.readinessReason})`}
          {leg.readinessRunner !== null && <> <span className="meta">— {leg.readinessRunner}{leg.observedAt !== null && <>, <WhenTime iso={leg.observedAt} /></>}</span></>}
        </li>)}
      </ul>
      <details className="agents-why">
        <summary>Why these agents</summary>
        {p.demands.length > 0 && <ul className="agents-demands">{p.demands.map((one, idx) => <li key={idx}>{one}</li>)}</ul>}
        <dl className="agents-roles">
          {p.legs.map(leg => {
            const chosen = leg.chosen === "override" ? "Overridden" : leg.chosen === "pinned" ? "Pinned" : leg.tier === "strong" ? "Recommended · strong" : leg.tier === "light" ? "Recommended · fast" : "Recommended";
            return <Fragment key={leg.phase}>
              <dt>{roleLabel[leg.phase] ?? sentenceCase(leg.phase)}</dt>
              <dd>
                <span className="mono">{`${leg.provider} · ${leg.model}`}</span>{" "}
                <span className="badge">{chosen}</span>
                <ul className="agents-reasons">
                  {leg.reasons.map((reason, idx) => <li key={idx}>{reason}</li>)}
                  {leg.problem !== null && <li><strong>{leg.problem}</strong></li>}
                </ul>
              </dd>
            </Fragment>;
          })}
        </dl>
      </details>
    </>}
    {agents.overrides.length > 0 && <ul className="agents-overrides">
      {agents.overrides.map((o, idx) => <li key={idx}>
        <span>{o.roleNoun} → <span className="mono">{o.provider} · {o.model}</span> <span className="meta">by {o.by} <WhenTime iso={o.at} /></span></span>
        {controlsAllowed && <PostForm action={action} className="agents-clear">
          <input type="hidden" name="sawDigest" value={agents.view.digest ?? ""} />
          <input type="hidden" name="clear-phase" value={o.phase} />
          <button type="submit" className="secondary" aria-label={`clear the ${o.roleNoun.toLowerCase()} choice`}>Clear</button>
        </PostForm>}
      </li>)}
    </ul>}
    {agents.canEdit && !agents.view.editable && <p className="meta">{agents.view.editableWhy ?? "the agents cannot change right now"}</p>}
    {controlsAllowed && <details className="agents-change">
      <summary>Change agents</summary>
      <div className="agents-controls">
        {agents.phases.map(phase => <div key={phase.phase} className="agents-phase-row">
          <PostForm action={action} className="agents-form">
            <input type="hidden" name="sawDigest" value={agents.view.digest ?? ""} />
            <input type="hidden" name="phase" value={phase.phase} />
            <label>
              {phase.roleNoun}{" "}
              <select name="agent" aria-label={`${phase.roleNoun.toLowerCase()} agent`} defaultValue={phase.options.find(o => o.current)?.value}>
                {phase.options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
            <button type="submit" className="secondary">Use</button>
          </PostForm>
        </div>)}
        <PostForm action={action} className="inline agents-size-row">
          <input type="hidden" name="sawDigest" value={agents.view.digest ?? ""} />
          <label>
            Size{" "}
            <select name="size" aria-label="task size" defaultValue={agents.sizeOptions.find(o => o.selected)?.value}>
              {agents.sizeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          </label>
          <input type="hidden" name="risky" value="no" />
          <label className="agents-risky">
            <input type="checkbox" name="risky" value="yes" defaultChecked={agents.risky} /> Risky
          </label>
          <button type="submit">Save</button>
        </PostForm>
      </div>
    </details>}
  </section>;
}

function ScopeForm({ form }: { form: BrowserScopeFormData }) {
  return <details id="scope" open={form.open ? true : undefined}>
    <summary>{form.summary}</summary>
    {form.problem !== null && <p className="problem" id="scope-error" role="alert">{form.problem}</p>}
    <PostForm action={form.action} className="scope-form">
      <input type="hidden" name="sawDigest" value={form.sawDigest} />
      <label>
        Goal
        <textarea name="goal" rows={3} defaultValue={form.goal} autoFocus={form.autofocusGoal} aria-describedby={form.problem ? "scope-error" : undefined} />
      </label>
      <label>
        Not this
        <textarea name="not" rows={2} defaultValue={form.not} />
      </label>
      <label>
        Files <span className="meta">(one per line)</span>
        <textarea name="touches" rows={2} defaultValue={form.touches} />
      </label>
      <label>
        Done when <span className="meta">(required — one requirement per line: <code>what | how we&apos;ll know | note</code>; how we&apos;ll know is check, screenshot, changed-path or manual-review; ids number themselves)</span>
        <textarea name="acceptance" rows={3} defaultValue={form.acceptance} placeholder="The button opens the settings panel | screenshot" />
      </label>
      <label>
        Agent-reported usage cap <span className="meta">(optional — leave blank for uncapped subscription work)</span>
        <input type="number" name="budget-usd" step="0.01" min="0.01" defaultValue={form.budgetUsd} placeholder="no cap" />
      </label>
      <p className="meta">Claude expresses this limiter in API-equivalent dollars even on a membership. It does not switch the run to API billing.</p>
      <div className="permission-toggle" role="radiogroup" aria-label="agent permissions">
        <label className="permission-choice">
          <input type="radio" name="permission-mode" value="auto" defaultChecked={form.permissionMode === "auto"} />
          <span><strong>Auto</strong><small>Asks before risky actions.</small></span>
        </label>
        <label className="permission-choice">
          <input type="radio" name="permission-mode" value="bypassPermissions" defaultChecked={form.permissionMode === "bypassPermissions"} />
          <span><strong>Full access</strong><small>Never asks and can change files anywhere on this computer. Trusted repositories only.</small></span>
        </label>
      </div>
      <div className="permission-toggle" role="radiogroup" aria-label="quality mode">
        <label className="permission-choice">
          <input type="radio" name="quality-mode" value="default" defaultChecked={form.qualityMode === "default"} />
          <span><strong>Default</strong><small>Everyday agents and the repository check.</small></span>
        </label>
        <label className="permission-choice">
          <input type="radio" name="quality-mode" value="strict" defaultChecked={form.qualityMode === "strict"} />
          <span><strong>Strict / release</strong><small>Strongest agents. Release approval stays separate.</small></span>
        </label>
      </div>
      <button type="submit">Save plan</button>
    </PostForm>
  </details>;
}

/** The task page's Record section (one-workspace plan S1): the full record, read-only, with Print (the printable page)
 * and Download JSON at their own addresses. */
function RecordSection({ pack }: { pack: EvidencePack }) {
  const href = `/t/${encodeURIComponent(pack.task.id)}/evidence`;
  return <div className="h-record" data-evidence-pack={pack.task.id} data-evidence-section="">
    <p className="k-acts h-record-tools">
      <KLinkButton sm variant="ghost" href={`${href}?print=1`} data-evidence-print="" label="Print" />
      <KLinkButton sm variant="ghost" href={`${href}?format=json`} download="" label="Download JSON" />
    </p>
    <EvidenceRecordParts pack={pack} />
  </div>;
}

export function TaskSectionBody({ section, className }: { section: BrowserTaskSection; className?: string }) {
  const c: BrowserTaskSectionContent = section.content;
  switch (c.kind) {
    case "result":
      return <div className={className}><CompletionReceiptCard receipt={c.receipt} /></div>;
    case "proposals":
      return <div className={className}>
        {c.proposals.length === 0 ? <p className="meta">No proposals from coordinators.</p>
          : c.proposals.map(p => <CoordinatorProposalCard key={p.card.id} proposal={p} />)}
      </div>;
    case "decisions":
      return <div className={className}>
        {c.items.map(item => <p key={item.id} className="row">
          <a href={`/d/${item.id}`}><strong>{item.question}</strong></a> <span className="meta">{item.meta}</span>
        </p>)}
      </div>;
    case "incidents":
      return <div className={className}>
        {c.planStopped !== null && <div className="plan-stopped">
          <p>{c.planStopped.line}</p>
          {c.planStopped.problems !== null && <ul>{c.planStopped.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>}
          {c.planStopped.agentSaid !== null && <pre className="recap">{c.planStopped.agentSaid.join("\n")}</pre>}
        </div>}
        {c.items.map(item => <div key={item.id} className="incident-row">
          <p className="row">{item.words}</p>
          {item.planAgain !== null && <PostForm action={item.planAgain.action} className="inline">
            {Object.entries(item.planAgain.fields).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
            <button type="submit">Plan again</button>
          </PostForm>}
          {item.resolveAction !== null && <PostForm action={item.resolveAction} className="inline">
            <button type="submit">Resolve</button>
          </PostForm>}
          {item.resolvedBy !== null && <span className="meta">Resolved by {item.resolvedBy}</span>}
        </div>)}
      </div>;
    case "attempts":
      return <div className={cn("attempts-list", className)}>
        {c.heading && <h4>Attempts</h4>}
        {c.rows.map(row => <p key={row.id} className="row">
          <a href={`/r/${row.id}`} className="mono">{`${row.noun} #${row.id}`}</a>{" "}
          <span className={cn("badge", row.badgeClass)}>{row.badgeWord}</span>{" "}
          {row.reason !== null && <span>{row.reason} </span>}
          {row.bits.length > 0 && <span className="meta">{row.bits.join(" · ")} · </span>}
          <span className="meta"><WhenTime iso={row.startedAt} /></span>
        </p>)}
      </div>;
    case "spend":
      return <div className={className}>
        {c.rows.map((r, i) => <p key={i} className="row"><strong>{r.provider}</strong>: <span className="meta">{r.summary}</span></p>)}
      </div>;
    case "steering":
      return <div className={className}>
        {c.notes.length === 0 ? <p className="meta">No notes yet.</p>
          : c.notes.map((n, i) => <div key={i} className="steering-note">
              <p>{n.note}</p>
              <p className="meta">{n.author} · <WhenTime iso={n.createdAt} /> · {n.standingWords}{n.readAt !== null ? <> · read <WhenTime iso={n.readAt} /></> : ""}</p>
            </div>)}
        {c.form !== null && <PostForm action={c.form.action} className="steering-form">
          {c.form.run !== null && <input type="hidden" name="run" value={String(c.form.run)} />}
          {c.form.key !== null && <input type="hidden" name="key" value={c.form.key} />}
          <input type="hidden" name="return" value="task" />
          <label>
            Note ({c.form.destinationWords})
            <input type="text" name="note" placeholder="guidance for the agent" aria-label="steering note" />
          </label>
          <button type="submit">{c.form.run === null ? "Save for the next attempt" : "Send note"}</button>
        </PostForm>}
      </div>;
    case "findings":
      return <div className={cn("so-findings", className)}>
        {c.items.map(item => <div key={item.id} className="finding-row" data-finding-id={item.id} data-finding-state={item.state}>
          <p className="finding-line"><strong>{item.state}</strong>: {item.line}</p>
          <p className="meta">{item.standing} · {item.from}</p>
          {c.canAct && (item.canClose || item.canResend) && <div className="finding-actions">
            {item.canClose && <PostForm action={`${c.taskHref}/follow-through`} className="finding-close-form">
              <input type="hidden" name="act" value="close" />
              <input type="hidden" name="finding" value={String(item.id)} />
              <input type="hidden" name="round" value={String(item.round)} />
              {item.runId !== null && <input type="hidden" name="run" value={String(item.runId)} />}
              {item.head !== null && <input type="hidden" name="head" value={item.head} />}
              {item.scopeDigest !== null && <input type="hidden" name="scope_digest" value={item.scopeDigest} />}
              <p className="meta finding-close-terms">Round {item.round}{item.head === null ? " · Applies to this task" : <> · Build #{item.runId} · Commit <code>{item.head.slice(0, 8)}</code> · Scope <code className="break-all">{item.scopeDigest}</code></>}</p>
              <KField label="Why is it safe to proceed?">
                {({ id, describedBy, invalid }) => <KInput id={id} aria-describedby={describedBy || undefined} aria-invalid={invalid || undefined} type="text" name="note" required />}
              </KField>
              <KButton type="submit" label={item.closeLabel ?? "Waive issue"} />
            </PostForm>}
            {item.canResend && <PostForm action={`${c.taskHref}/follow-through`} className="finding-resend-form">
              <input type="hidden" name="act" value="resend" />
              <input type="hidden" name="finding" value={String(item.id)} />
              <KButton type="submit" label="Resend" />
            </PostForm>}
          </div>}
        </div>)}
        {c.canAct && <KDisclose summary="Send a finding">
          <PostForm action={`${c.taskHref}/follow-through`} className="finding-send-form">
            <input type="hidden" name="act" value="send" />
            <KField label="What's wrong">
              {({ id, describedBy, invalid }) => <KTextarea id={id} aria-describedby={describedBy || undefined} aria-invalid={invalid || undefined} name="note" rows={3} required />}
            </KField>
            <KActs><KButton type="submit" label="Send finding" /></KActs>
          </PostForm>
        </KDisclose>}
      </div>;
    case "repairs":
      return <div className={className}>
        {c.items.map((item, idx) => <div key={idx} className="row">
          <span className="badge">{item.state}</span> {item.words}{" "}
          {item.repairTask !== null && <a href={`/t/${encodeURIComponent(item.repairTask)}`}>Open repair →</a>}
          {" · "}<a href={`/r/${item.sourceRun}`}>Build #{item.sourceRun}</a>
          {c.canAct && item.repairTask === null && ["waiting", "parked", "with-person"].includes(item.state) && <PostForm action={`${c.taskHref}/follow-through`} className="inline">
            <input type="hidden" name="act" value="repair" />
            <input type="hidden" name="run" value={item.sourceRun} />
            <KButton type="submit" label="Start repair" sm />
          </PostForm>}
        </div>)}
      </div>;
    case "evidence":
      return <div className={className}>
        {c.pairs.map((pair, idx) => {
          const beforeId = pair.beforeScreenshots?.[0] ?? null;
          const afterId = pair.afterRun !== null ? (pair.afterScreenshots?.[0] ?? null) : null;
          if (beforeId !== null && afterId !== null && pair.afterRun !== null) {
            return <div key={idx} className="evidence-pair-visual">
              <BeforeAfterProof
                label={pair.words}
                before={{
                  src: `/r/${pair.beforeRun}/evidence/${beforeId}`,
                  href: `/r/${pair.beforeRun}/evidence/${beforeId}`,
                  caption: `Build #${pair.beforeRun}`,
                }}
                after={{
                  src: `/r/${pair.afterRun}/evidence/${afterId}`,
                  href: `/r/${pair.afterRun}/evidence/${afterId}`,
                  caption: `Build #${pair.afterRun}`,
                }}
              />
              <details className="meta">
                <summary>Details</summary>
                <p>
                  <strong>{pair.reading}</strong> ·{" "}
                  <a href={`/r/${pair.beforeRun}`}>Build #{pair.beforeRun}</a> →{" "}
                  <a href={`/r/${pair.afterRun}`}>Build #{pair.afterRun}</a>
                </p>
              </details>
            </div>;
          }
          return <p key={idx} className="row">
            <strong>{pair.reading}</strong>: {pair.words}{" "}
            <a href={`/r/${pair.beforeRun}`}>Build #{pair.beforeRun}</a>
            {pair.afterRun !== null && <> → <a href={`/r/${pair.afterRun}`}>Build #{pair.afterRun}</a></>}
            {pair.screenshots > 0 && ` (${pair.screenshots} screenshot${pair.screenshots === 1 ? "" : "s"})`}
          </p>;
        })}
        {c.stepWords !== null && <div className="meta">
          <p>{c.stepWords}</p>
          {c.stepOutput !== null && <pre className="recap">{c.stepOutput}</pre>}
        </div>}
        {c.canAct && c.hasRun && (c.latestFailedRun !== null || c.pairs.length > 0) && <div className="k-acts">
          {c.latestFailedRun !== null && <PostForm action={`${c.taskHref}/follow-through`} className="inline">
            <input type="hidden" name="act" value="save-evidence" />
            <input type="hidden" name="run" value={String(c.latestFailedRun)} />
            <button type="submit">Save the failing result</button>
          </PostForm>}
          {c.pairs.length > 0 && <PostForm action={`${c.taskHref}/follow-through`} className="inline">
            <input type="hidden" name="act" value="rerun-evidence" />
            <button type="submit">Run the same check again</button>
          </PostForm>}
        </div>}
        {c.canAct && <PostForm action={`${c.taskHref}/follow-through`} className="inline">
          <input type="hidden" name="act" value={c.failingFirst ? "failing-first-off" : "failing-first-on"} />
          <button type="submit">{c.failingFirst ? "Turn off failing test first" : "Ask for a failing test first"}</button>
        </PostForm>}
        {c.captures.map(cap => <details key={cap.id} className="capture-row">
          <summary>{cap.provider} capture (Build #{cap.run}){cap.label ? `: ${cap.label}` : ""}</summary>
          <pre className="recap">{cap.text}</pre>
        </details>)}
      </div>;
    case "handover-note":
      return <div className={className}><pre className="recap">{c.text}</pre></div>;
    case "scope":
      return <div className={className}>
        {c.noPlanNote && <p className="meta">No plan approved yet.</p>}
        {c.release !== null && <div className="card" id="release">
          {c.release.kind === "carried"
            ? <>
                <p><strong>Approved with {c.release.approver ?? "a person"}&apos;s release approval</strong></p>
                <p className="meta">{c.release.anchorTask !== null && <a href={`/t/${encodeURIComponent(c.release.anchorTask)}`}>Release {c.release.version}</a>}{c.release.pr !== null && ` · pull request #${c.release.pr}`}</p>
              </>
            : <>
                <p><strong>Release {c.release.version}</strong> · {c.release.state}</p>
                {c.release.why !== null && <p className="meta">{c.release.why}</p>}
                <p className="meta">{c.release.untilLabel}</p>
                {c.release.landed.length > 0 && <ul>{c.release.landed.map((l, i) => <li key={i} className="meta">{l.task} ({l.shaShort}) — {l.filesSummary}</li>)}</ul>}
                {c.release.obligations.length > 0 && <ul>{c.release.obligations.map((o, i) => <li key={i}>{o}</li>)}</ul>}
                {c.release.nightly !== null && <p className="meta">Nightly ({c.release.nightly.shaShort}): {c.release.nightly.outcome ?? "none"}{c.release.nightly.openMainFailures > 0 ? ` · ${c.release.nightly.openMainFailures} open main failure(s)` : ""}</p>}
                {c.release.githubNightly.map((g, i) => <p key={i} className="meta">{g}</p>)}
                {c.release.stopAction !== null && <PostForm action={c.release.stopAction} className="inline">
                  <button type="submit" className="secondary">Ask again for later commits</button>
                </PostForm>}
              </>}
        </div>}
        <p className="meta">
          <a href={c.auditHref}>Audit record</a>
          {c.reuseRecipeHref !== null && <> · <a href={c.reuseRecipeHref}>Reuse workflow</a></>}
        </p>
        {c.agents !== null && <AgentsCard agents={c.agents} />}
        {c.revision !== null && <div className="revision-card">
          {c.revision.problem !== null && <p className="problem">{c.revision.problem}</p>}
          <p className="meta">{c.revision.kindLabel} from <a href={`/r/${c.revision.sourceRun}`}>build #{c.revision.sourceRun}</a></p>
          {c.revision.comments.length > 0 && <ul>{c.revision.comments.map((cm, idx) => <li key={idx}>
            {cm.image !== null && <><a href={`/r/${cm.image.run}/evidence/${cm.image.artifact}`}>Screenshot {cm.image.artifact}</a> · </>}
            {cm.path !== null && <><span className="mono">{cm.path}{cm.line !== null ? `:${cm.line}` : ""}</span> · </>}
            {cm.note} <span className="meta">— {cm.author}</span>
          </li>)}</ul>}
          {c.revision.lineage.length > 0 && <ul className="meta revision-lineage">{c.revision.lineage.map((line, i) => <li key={i}>{line}</li>)}</ul>}
        </div>}
        {c.form !== null && <ScopeForm form={c.form} />}
      </div>;
    case "report":
      return <div className={className}>
        {c.placeholder && <p className="meta">No investigation report yet.</p>}
        {c.problem !== null && <p className="problem">Report failed on <a href={`/r/${c.problem.runId}`}>build #{c.problem.runId}</a>: {c.problem.text}</p>}
        {c.ok !== null && <div className="scout-report">
          <h4>{c.ok.title}</h4>
          <p className="meta">{c.ok.summary}</p>
          <pre className="recap">{c.ok.report}</pre>
          {c.ok.items.length > 0 && <ul>{c.ok.items.map((item, idx) => <li key={idx}>
            {safeWebUrl(item.url) !== null ? <a href={safeWebUrl(item.url)!} rel="noopener noreferrer nofollow" target="_blank">{item.title}</a> : <strong>{item.title}</strong>} — {item.why}
          </li>)}</ul>}
          {c.ok.shots.map((shot, idx) => shot.artifactId === null
            ? <p key={idx} className="meta">Screenshot unavailable: {shot.problem ?? shot.file}</p>
            : <a key={idx} className="receipt-shot" href={`/r/${c.ok!.runId}/evidence/${shot.artifactId}`}>
                <img src={`/r/${c.ok!.runId}/evidence/${shot.artifactId}`} alt={shot.caption} />
                <span>{shot.caption}</span>
              </a>)}
          {c.ok.followUps.map(one => <div key={one.index} className="follow-up">
            <p><strong>{one.title}</strong></p>
            <p className="meta">{one.goal}</p>
            {one.canFile ? <PostForm action={c.ok!.followUpAction} className="inline">
              <input type="hidden" name="index" value={String(one.index)} />
              <button type="submit">File this follow-up</button>
            </PostForm> : one.noRepo && <p className="meta">this task has no repository — file it by hand</p>}
          </div>)}
        </div>}
      </div>;
    case "waits-for": {
      const taskPath = `/t/${encodeURIComponent(c.taskId)}`;
      return <div className={className}>
        {c.waitsFor.length === 0 ? <p className="meta">Waiting on no other tasks.</p>
          : c.waitsFor.map(one => <p key={one.id} className="row">
              {one.admitted ? <a href={`/t/${encodeURIComponent(one.id)}`} className="mono">{one.id}</a> : <span className="mono">{one.id}</span>}
              {one.state !== null && <> <span className={`badge badge-${one.state}`}>{sentenceCase(one.state)}</span></>}
              {c.canAct && <PostForm action={`${taskPath}/unblock`} className="inline">
                <input type="hidden" name="on" value={one.id} />
                <button type="submit">Don&apos;t wait for this</button>
              </PostForm>}
            </p>)}
        {c.canAct && c.candidates.length > 0 && <PostForm action={`${taskPath}/block`} className="inline">
          <select name="on" aria-label="task to wait for">
            {c.candidates.map(cand => <option key={cand.id} value={cand.id}>{cand.title}</option>)}
          </select>
          <button type="submit">Wait for task</button>
        </PostForm>}
      </div>;
    }
    case "holds":
      return <div className={className}>
        {c.items.map((h, i) => <p key={i} className="row">{h.text}{h.until !== null && <> · until <WhenTime iso={h.until} /></>}</p>)}
      </div>;
    case "task-diagnostics": {
      const { identity, dispatch, actsBar } = c;
      const basePath = `/t/${encodeURIComponent(actsBar.taskId)}`;
      return <div className={className}>
        <dl className="record-dl">
          <div><dt>Task</dt><dd className="k-mono">{identity.taskId}</dd></div>
          {identity.executionTitle !== null && <div><dt>Execution</dt><dd>{identity.executionTitle}</dd></div>}
          {identity.repoName !== null && <div><dt>Repository</dt><dd>{identity.repoName}</dd></div>}
          {identity.provenance !== null && <div><dt>Filed</dt><dd>{identity.provenance}</dd></div>}
        </dl>
        {dispatch !== null && (
          dispatch.kind === "assigned-assessment" ? <div className="card">
            <p><strong>Build #{dispatch.runId} assessment</strong></p>
            {dispatch.accepted !== null && <p className="meta">Accepted by {dispatch.accepted.approver}{dispatch.accepted.note ? `: ${dispatch.accepted.note}` : ""}</p>}
            {dispatch.reasons.length > 0 && <ul>{dispatch.reasons.map((r, i) => <li key={i} className="meta">{r}</li>)}</ul>}
          </div>
          : <div className={cn("card", dispatch.tone === "problem" && "problem-box", dispatch.isFailedClass && "failed")}>
              <p><strong>{dispatch.title}</strong></p>
              <p className="meta">
                {dispatch.prefixRunLink !== null && <><a href={`/r/${dispatch.prefixRunLink}`}>Build #{dispatch.prefixRunLink}</a> · </>}
                {dispatch.detailText}
                {dispatch.strongBlockerTitle !== null && <> <strong>{dispatch.strongBlockerTitle}</strong></>}
                {dispatch.detailSuffix}
              </p>
              {dispatch.runningLink !== null && <p className="meta"><a href={`/r/${dispatch.runningLink.runId}`}>{dispatch.runningLink.runner} (#{dispatch.runningLink.runId})</a></p>}
              {dispatch.actionLink !== null && <p className="meta">{dispatch.actionLink.prefix}<a href={dispatch.actionLink.href}>{dispatch.actionLink.label}</a>{dispatch.actionLink.suffix}</p>}
              {dispatch.recoveryLink !== null && <p className="meta"><a href={dispatch.recoveryLink.href}>{dispatch.recoveryLink.label}</a></p>}
              {dispatch.reviewLink !== null && <p className="meta"><a href={dispatch.reviewLink.href}>{dispatch.reviewLink.label}</a></p>}
              {dispatch.acceptProof !== null && <PostForm action={dispatch.acceptProof.action} className="inline">
                <input type="text" name="note" maxLength={500} placeholder={dispatch.acceptProof.humanReview ? "What did you verify?" : "Why is this safe to accept?"} required={!dispatch.acceptProof.humanReview} />
                <button type="submit">{dispatch.acceptProof.humanReview ? "Accept result" : "Accept with exception"}</button>
              </PostForm>}
              {dispatch.repairDependency !== null && <div className="dependency-repair-actions" aria-label="ways to continue this task">
                <p className="meta dependency-repair-help">Choose another task that must finish first, or let this task continue without it.</p>
                {dispatch.repairDependency.canRetry && <PostForm action={dispatch.repairDependency.endpoint} className="dependency-repair-retry">
                  <input type="hidden" name="blocker" value={dispatch.repairDependency.blockerId} />
                  <input type="hidden" name="operation" value="retry" />
                  <button type="submit">Try that task again</button>
                </PostForm>}
                {dispatch.repairDependency.replacements.length > 0 && <PostForm action={dispatch.repairDependency.endpoint} className="dependency-repair-replace">
                  <input type="hidden" name="blocker" value={dispatch.repairDependency.blockerId} />
                  <input type="hidden" name="operation" value="replace" />
                  <label className="dependency-repair-label">Choose another task that must finish first
                    <select name="replacement" aria-label="another task that must finish first">
                      {dispatch.repairDependency.replacements.map(one => <option key={one.id} value={one.id}>{one.title}</option>)}
                    </select>
                  </label>
                  <button type="submit" className="quiet">Wait for selected task</button>
                </PostForm>}
                <PostForm action={dispatch.repairDependency.endpoint} className="dependency-repair-unlink">
                  <input type="hidden" name="blocker" value={dispatch.repairDependency.blockerId} />
                  <input type="hidden" name="operation" value="unlink" />
                  <button type="submit" className="quiet">Continue without it</button>
                </PostForm>
              </div>}
            </div>
        )}
        <div className="acts-bar">
          {actsBar.primary !== null && (() => {
            const form = <PostForm action={`${basePath}/${actsBar.primary.verb}`} className="inline">
              {Object.entries(actsBar.primary.hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
              <button type="submit">{actsBar.primary.label}</button>
            </PostForm>;
            return actsBar.approvalTakesPrimary ? form : <span className="primary">{form}</span>;
          })()}
          {actsBar.backToFilingOrder && <PostForm action={`${basePath}/priority`} className="inline">
            <input type="hidden" name="priority" value="0" />
            <button type="submit">Back to filing order</button>
          </PostForm>}
          {actsBar.showHold && <PostForm action={`${basePath}/hold`} className="inline">
            <input type="text" name="reason" className="inline" placeholder="reason (optional)" aria-label="hold reason" />
            <button type="submit">Hold the next attempt</button>
          </PostForm>}
          {actsBar.unholdLabel !== null && <PostForm action={`${basePath}/unhold`} className="inline">
            <button type="submit">{actsBar.unholdLabel}</button>
          </PostForm>}
          {actsBar.claimedNote !== null && <p className="meta acts-why">
            a worker is building this right now — <em>Hold the next attempt</em> stops the one after it; cancel waits for the current build to finish{actsBar.claimedNote.stalled ? "; retry becomes available after this attempt finishes" : ""}
          </p>}
        </div>
      </div>;
    }
    case "record":
      return <div className={className}><RecordSection pack={c.pack} /></div>;
  }
}

const EVIDENCE_PLAIN: Record<string, string> = {
  check: "automated check",
  "changed-path": "changed files",
  screenshot: "screenshot",
  "manual-review": "manual review",
};
const HOW_WE_KNOW: readonly { value: string; words: string }[] = [
  { value: "check", words: "By running checks" },
  { value: "changed-path", words: "By checking the changed files" },
  { value: "screenshot", words: "By taking a screenshot" },
  { value: "manual-review", words: "By checking it myself" },
];
const lineRows = (value: string, minRows: number): number =>
  Math.min(10, Math.max(minRows, value.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 80)), 0)));

/** In-place plan editor (`#plan-editor` + separate `<PostForm id="plan-editor-form">` so forms never nest).
 * Kept in the lazy `task` chunk so non-task pages never download editor markup. */
export function PlanEditor({ editor, className }: { editor: BrowserPlanEditor; className?: string }) {
  const editForm = "plan-editor-form";
  return <div className={className}>
    <details className="approval-edit" id="plan-editor" open={editor.open || undefined}>
      <summary className="approval-link">
        <span className="approval-edit-open">Request changes</span>
        <span className="approval-edit-close">Cancel</span>
      </summary>
      <div className="approval-editor">
        {editor.problem !== null && <p className="problem" role="alert">{editor.problem}</p>}
        <label className="approval-field">
          <span className="approval-field-label">Goal</span>
          <KTextarea name="goal" rows={lineRows(editor.goal, 3)} form={editForm} defaultValue={editor.goal} />
        </label>
        <label className="approval-field">
          <span className="approval-field-label">Changes</span>
          <span className="approval-field-hint">Only in these paths, one per line. Leave empty for any file.</span>
          <KTextarea name="touches" rows={lineRows(editor.touches, 2)} form={editForm} defaultValue={editor.touches} />
        </label>
        <label className="approval-field">
          <span className="approval-field-label">Won’t touch</span>
          <KTextarea name="not" rows={lineRows(editor.not, 2)} form={editForm} defaultValue={editor.not} />
        </label>
        <fieldset className="approval-field">
          <legend className="approval-field-label">Done when</legend>
          <span className="approval-field-hint">Clear a line to drop it. Beside each, how we&apos;ll know it is met.</span>
          <ul className="approval-requirements">
            {editor.requirements.map((req, index) => <li key={index}>
              <KInput type="text" name="requirement" defaultValue={req.value} aria-label={`Requirement ${index + 1}`} form={editForm} />
              <select name="requirement-how" defaultValue={req.how} aria-label={`How we'll know requirement ${index + 1} is met`} form={editForm} className="approval-how">
                {req.plannedEvidence !== null && req.plannedEvidence.length > 1 && (
                  <option value="keep">As planned: {req.plannedEvidence.map(kind => EVIDENCE_PLAIN[kind] ?? kind).join(", ")}</option>
                )}
                {HOW_WE_KNOW.map(one => <option key={one.value} value={one.value}>{one.words}</option>)}
              </select>
            </li>)}
            <li>
              <KInput type="text" name="requirement-new" defaultValue={editor.added} aria-label="Add a requirement" placeholder="Add a requirement" form={editForm} />
              <select name="requirement-new-how" defaultValue={editor.addedHow} aria-label="How we'll know the new requirement is met" form={editForm} className="approval-how">
                {HOW_WE_KNOW.map(one => <option key={one.value} value={one.value}>{one.words}</option>)}
              </select>
            </li>
          </ul>
        </fieldset>
        <div className="approval-edit-act">
          <KButton type="submit" form={editForm} label="Save plan" />
          {editor.stepsHref !== null && <a className="approval-link" href={editor.stepsHref}>Edit steps</a>}
        </div>
      </div>
    </details>
    <PostForm action={editor.action} id={editForm} className="approval-editor-form">
      <input type="hidden" name="sawDigest" value={editor.sawDigest} />
      {editor.goalBrief !== null && <input type="hidden" name="goal-brief" value={editor.goalBrief} />}
      {editor.permissionMode !== null && <input type="hidden" name="permission-mode" value={editor.permissionMode} />}
      <input type="hidden" name="quality-mode" value={editor.qualityMode} />
      <input type="hidden" name="budget-microusd" value={editor.budgetMicrousd} />
    </PostForm>
  </div>;
}
