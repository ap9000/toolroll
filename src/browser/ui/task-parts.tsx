/**
 * Shared native React components for tasks, shared by the workspace chat focus
 * card (`app.tsx`) and the full task page (`views/task-view.tsx`).
 */
import { Fragment, useEffect, useId, useRef, useState, type ReactElement } from "react";
import type { AssignmentCard } from "../../assignment-presentation.js";
import type {
  BrowserCompletionReceipt,
  BrowserCoordinatorProposal,
  BrowserDecisionCard,
  BrowserFamilyHistory,
  BrowserFocusTask,
  BrowserPlanRevisionLedger,
  BrowserTaskControl,
  BrowserTaskStatusFallback,
} from "../../browser-workspace.js";
import type { MilestoneProgressView } from "../../task-projection.js";
import type { CheckProgress } from "../../store.js";
import { pairBeforeAfterShots } from "../../card-presentation.js";
import { STATUS_MORE, type TaskStatus } from "../../task-status.js";
import { TEXT_LIMITS } from "../../text-limits.js";
import { fullWhen, shortWhen } from "../../when.js";
import { cn } from "./utils.js";
import { renderNow, renderZone } from "../render-env.js";
import { AskingFace } from "./agent-face.js";
import { BeforeAfterProof } from "./before-after-proof.js";
import { CardBody } from "./chat-card-view.js";
import { PlanSheet } from "./plan-sheet.js";
import { PostForm, ReauthProof } from "./post-form.js";

const sentenceCase = (words: string): string => words === "" ? "" : words.charAt(0).toUpperCase() + words.slice(1);
const CHAT_STOP_DETAIL = "Stops when the agent confirms. Its work is kept, and other tasks keep running.";
const safeWebUrl = (url: string | null): string | null => url !== null && /^https?:\/\//i.test(url) ? url : null;

const MILESTONE_STATE_WORDS: Record<MilestoneProgressView["state"], string> = {
  pending: "next",
  current: "running",
  completed: "done",
  blocked: "blocked",
};

function WhenTime({ iso }: { iso: string }) {
  const zone = renderZone();
  return <time dateTime={iso} title={fullWhen(iso, zone)}>{shortWhen(iso, renderNow(), zone)}</time>;
}

function StatusMarkIcon({ mark }: { mark: "ok" | "running" | "note" | "failed" | "none" }) {
  switch (mark) {
    case "ok":
      return <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M2.5 7.5 5.5 10.5 11.5 3.5" /></svg>;
    case "running":
      return <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /></svg>;
    case "failed":
      return <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3.5 3.5 10.5 10.5M10.5 3.5 3.5 10.5" /></svg>;
    case "note":
      return <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M7 5v2.5M7 9.5v.5" /></svg>;
    default:
      return <svg className="status-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M4 7h6" /></svg>;
  }
}

/** A task family's versions and their builds; `tight` (the result panel) sets the build links without spaces. */
export function TaskFamilyHistory({ history, tight = false }: { history: BrowserFamilyHistory | null; tight?: boolean }) {
  if (history === null) return null;
  return <>
    {history.problem !== null && <p className="problem" data-history-problem="">{history.problem}</p>}
    {history.versions.length >= 2 && <>
      {history.otherActive > 0 && <p className="problem" data-other-active="">
        {history.otherActive} earlier version{history.otherActive === 1 ? " is" : "s are"} still waiting or running. Review History.
      </p>}
      <details className="task-history" data-root-task={history.rootId}>
        <summary>History</summary>
        <ol>
          {history.versions.map(version => <li key={version.id} data-history-version={version.id}>
            <a href={version.href}>{version.label}</a>
            {version.current ? " · Current" : ""} · {version.statusLabel}
            {version.runs.map(run => {
              const link = <a key={run.id} href={run.href}>Build #{run.id}{run.outcomeLabel === null ? "" : ` · ${run.outcomeLabel}`}</a>;
              return tight ? link : <Fragment key={run.id}>{" "}{link}</Fragment>;
            })}
          </li>)}
        </ol>
      </details>
    </>}
  </>;
}

export function CoordinatorProposalCard({ proposal, className }: { proposal: BrowserCoordinatorProposal; className?: string }) {
  const { card } = proposal;
  const stateClass = card.state === "confirmed" ? "badge-done" : card.state === "refused" ? "badge-failed" : "";
  const badgeWords = sentenceCase(card.state);
  return <article className={cn("card proposal", `proposal-${card.kind}`, card.state, className)} data-card-kind={card.kind}>
    <header className="proposal-head">
      <span><strong>{card.label}</strong><small>proposed by {proposal.byName} · {proposal.byAgo}</small></span>
      <span className={cn("badge", stateClass)}>{badgeWords}</span>
    </header>
    <CardBody blocks={card.body} className="proposal-body" />
    <footer className="proposal-actions">
      {card.state === "pending" && !proposal.inert && card.primary?.kind === "confirm" && <div className="acts">
        <PostForm action={`/proposals/${card.id}/confirm`} className="inline">
          {proposal.returnTo !== null && <input type="hidden" name="return" value={proposal.returnTo} />}
          {card.primary.irreversible && <label className="inline-confirm"><input type="checkbox" name="confirm" value="yes" required /> I understand this cannot be undone</label>}
          <button type="submit">{card.primary.label}</button>
        </PostForm>
        {card.dismissable && <PostForm action={`/proposals/${card.id}/dismiss`} className="inline">
          {proposal.returnTo !== null && <input type="hidden" name="return" value={proposal.returnTo} />}
          <button type="submit" className="quiet">Dismiss</button>
        </PostForm>}
      </div>}
      {card.state === "pending" && !proposal.inert && card.primary?.kind === "link" && <a className="button-link" href={card.primary.href}>{card.primary.label}</a>}
      {card.state === "pending" && proposal.inert && card.note !== null && <p className="meta proposal-wait">{card.note}</p>}
      {card.state === "confirmed" && <p className="done">{card.said ?? "confirmed"}{card.links.map(link => <Fragment key={link.href}> — <a href={link.href}>{link.label}</a></Fragment>)}</p>}
      {card.state === "refused" && <p className="refused">{card.said ?? "refused"}</p>}
    </footer>
  </article>;
}

export function CompletionReceiptCard({ receipt, className }: { receipt: BrowserCompletionReceipt; className?: string }) {
  return <section className={cn("card completion-receipt", className)} data-card-kind="result-receipt" {...receipt.attributes}>
    <div className="receipt-head">
      <div><h2>{receipt.heading}</h2></div>
      {receipt.headline && <span className="status-line" data-work-status={receipt.statusToken} data-tone={receipt.statusTone}>
        <i className="status-dot" aria-hidden="true" /><span className="status-label">{receipt.statusLabel}</span>
      </span>}
    </div>
    {receipt.report !== null ? (
      receipt.report.state === "ok"
        ? <p className="receipt-report"><strong>{receipt.report.title}</strong> <span className="meta">{receipt.report.summary}</span></p>
        : <p className="receipt-report problem">The report cannot be shown: {receipt.report.problem}.</p>
    ) : receipt.screenshots.length > 0 ? (() => {
      const { pairs, rest } = pairBeforeAfterShots(receipt.screenshots.map(shot => ({
        ...shot,
        src: `/r/${receipt.runId}/evidence/${shot.artifactId}`,
        href: `/r/${receipt.runId}/evidence/${shot.artifactId}`,
      })));
      return <div className="receipt-visuals-stack">
        {pairs.map(pair => (
          <BeforeAfterProof
            key={pair.key}
            label={pair.label}
            before={{ src: pair.before.src, href: pair.before.href, caption: pair.before.caption }}
            after={{ src: pair.after.src, href: pair.after.href, caption: pair.after.caption }}
          />
        ))}
        {rest.length > 0 && <div className="receipt-visuals" aria-label="validated screenshots">
          {rest.map(shot => (
            <a key={shot.artifactId} className="receipt-shot" href={shot.href}>
              <img src={shot.src} alt={shot.caption} />
              <span>{shot.caption}</span>
            </a>
          ))}
        </div>}
      </div>;
    })() : null}
    <p className="receipt-summary">{receipt.summary}</p>
    {receipt.headline && <div className="receipt-actions">
      <a className="button-link" href={receipt.primaryHref} data-open-result="" data-primary-action="">{receipt.primaryLabel}</a>
    </div>}
    {receipt.publicationFailedNote && <p className="receipt-note"><StatusMarkIcon mark="note" /> Pull request couldn&apos;t open. The commit is safe locally.</p>}
    {receipt.caveats.length > 0 && <div className="receipt-caveats" data-result-attention={receipt.caveats.length}>
      <strong>Before you move on</strong>
      <ul>{receipt.caveats.map((line, index) => <li key={index}>{line}</li>)}</ul>
    </div>}
    {receipt.coverage !== null && (
      receipt.coverage.secondary
        ? <details className="receipt-coverage" data-semantic-coverage="secondary"><summary>Previous assessment</summary><ul>{receipt.coverage.lines.map((line, index) => <li key={index}>{line}</li>)}</ul></details>
        : <div className="receipt-coverage" data-semantic-coverage=""><strong>Previous assessment</strong><ul>{receipt.coverage.lines.map((line, index) => <li key={index}>{line}</li>)}</ul></div>
    )}
    <details className="receipt-details">
      <summary>{STATUS_MORE}</summary>
      {receipt.fullSummary !== null && <p className="recap">{receipt.fullSummary}</p>}
      <p className="receipt-publication" data-receipt-publication={receipt.publicationState}>{receipt.publicationWords}</p>
      {receipt.inReview && <details className="receipt-history">
        <summary>Review history</summary>
        <p className="receipt-review meta" data-receipt-review={receipt.statusToken}>{receipt.statusDetail}</p>
      </details>}
      <div className="receipt-facts">
        <span><strong>{receipt.criteriaWords}</strong><small>{receipt.criteriaSub === "agent-words" ? "the agent's own word — not checked" : receipt.criteriaSub === "agent-unverified" ? "the agent's own word, no project check" : "against the approved plan"}</small></span>
        <span><strong>{receipt.diffWords}</strong><small>{receipt.diffSub}</small></span>
        <span><strong>{receipt.totalScreenshots} screenshot{receipt.totalScreenshots === 1 ? "" : "s"}</strong><small>{receipt.totalScreenshots === 0 ? "none required or captured" : receipt.unavailableScreenshots === 0 ? "checked screenshots" : `${receipt.unavailableScreenshots} unavailable — not validated`}</small></span>
      </div>
      <div className="receipt-actions">
        <a href={receipt.secondaryLink.href}>{receipt.secondaryLink.label}</a>
        <a href={receipt.reviewHref}>Open result →</a>
      </div>
    </details>
  </section>;
}

export function CheckProgressLine({ progress, id = "check-progress" }: { progress: CheckProgress | null; id?: string }) {
  if (progress === null) return <p id={id} className="check-progress mono" data-check-progress="" hidden />;
  const state = !progress.final ? "live"
    : Object.values(progress.suites).some(one => one.state === "failed") ? "failed"
    : Object.values(progress.suites).every(one => one.state === "passed") ? "passed" : "unknown";
  return <p id={id} className="check-progress mono" data-check-progress="" data-final={state} role="status" aria-live="polite">{progress.line}</p>;
}

/**
 * Milestone progress: a section of the focused task (FocusTaskCard already contains it) or of a thread entry, not a
 * card of its own. A second card box here read as a copy of the task card nested inside it, so it follows the
 * DESIGN.md list rule instead: rows between hairlines under a heading, never cards.
 */
export function MilestoneProgress({ milestones, planned, className }: { milestones: readonly MilestoneProgressView[] | null | undefined; planned?: boolean; className?: string }) {
  if (milestones == null || milestones.length === 0) return null;
  const isPlanned = planned === true || milestones.every(one => one.planned === true);
  const completed = isPlanned ? 0 : milestones.filter(one => one.state === "completed").length;
  return <section className={cn("milestone-progress", isPlanned && "milestone-plan", className)} data-milestone-plan={isPlanned ? "" : undefined}>
    <div className="milestone-progress-head">
      <div>
        {!isPlanned && <span className="eyebrow">live execution</span>}
        <h2>{isPlanned ? "Plan" : "Build progress"}</h2>
      </div>
      {!isPlanned && <span className="milestone-progress-count">{completed} of {milestones.length} complete</span>}
    </div>
    {isPlanned ? (
      <ol className="milestone-plan-list">
        {milestones.map((one, index) => <li key={index}>{one.description}</li>)}
      </ol>
    ) : (
      <>
        <ul className="milestone-list">
          {milestones.map((one, index) => <li key={index} className={`milestone milestone-${one.state}`}>
            <span className="milestone-badge">{MILESTONE_STATE_WORDS[one.state]}</span> {one.description}
            {one.note !== null && <> <span className="meta">— {one.note}</span></>}
          </li>)}
        </ul>
        <p className="meta milestone-progress-note">Live checkpoints from the agent.</p>
      </>
    )}
  </section>;
}

export function ExecutionPlanBody({
  parsed,
  document,
  compact = false,
}: {
  parsed: { approach: string; milestones: string[]; dependencies: string[]; risks: string[]; proof: string[] } | null;
  document: string;
  compact?: boolean;
}) {
  if (parsed === null) return <pre className="recap plan-doc">{document}</pre>;
  return <div className={cn("execution-plan", compact && "execution-plan-compact")}>
    <div className="execution-approach"><span className="approval-label">approach</span><p>{parsed.approach}</p></div>
    <div className="execution-milestones"><span className="approval-label">milestones</span><ol>{parsed.milestones.map((value, i) => <li key={i}>{value}</li>)}</ol></div>
    <div className="execution-support">
      <div><span className="approval-label">dependencies</span><ul>{parsed.dependencies.map((value, i) => <li key={i}>{value}</li>)}</ul></div>
      <div><span className="approval-label">risks &amp; mitigations</span><ul>{parsed.risks.map((value, i) => <li key={i}>{value}</li>)}</ul></div>
    </div>
    <div className="execution-proof"><span className="approval-label">how we&apos;ll know it&apos;s done</span><ul>{parsed.proof.map((value, i) => <li key={i}>{value}</li>)}</ul></div>
  </div>;
}

export function PlanRevisionLedgerCard({ ledger, className }: { ledger: BrowserPlanRevisionLedger; className?: string }) {
  const taskPath = `/t/${encodeURIComponent(ledger.taskId)}`;
  const pending = ledger.pending;
  return <div className={cn("card plan-revision", className)} id="plan-revisions">
    <span className="eyebrow">plan updated</span>
    <h2>Using plan revision {ledger.currentRevision}</h2>
    <p className="meta">{ledger.currentReason}{ledger.currentEvidenceLink === null ? "" : ` · evidence: ${ledger.currentEvidenceLink}`}</p>
    {pending !== null && <div className="plan-revision-pending">
      <span className="eyebrow">decision needed</span>
      <h3>The agent recommends a plan change</h3>
      <p>{pending.reason}</p>
      <p className="meta">
        Revision {pending.revision}
        {pending.authorityKind === "authority-change"
          ? ` ${pending.changedAuthorityWords}`
          : " only changes the route, not the approved outcome."}
        {pending.evidenceLink === null ? "" : ` Why: ${pending.evidenceLink}.`}
      </p>
      <ExecutionPlanBody parsed={pending.parsed} document={pending.document} compact />
      {ledger.canAct && pending.id !== null && <>
        <PostForm action={`${taskPath}/accept-revision`} className="inline">
          <input type="hidden" name="revision-id" value={String(pending.id)} />
          {pending.authorityKind === "authority-change" && <ReauthProof kind="step-up" field="token">
            <input type="password" name="token" placeholder="approval password" required autoComplete="current-password" />
          </ReauthProof>}
          <button type="submit">{pending.authorityKind === "authority-change" ? "Approve changes & continue" : "Use revised plan & continue"}</button>
        </PostForm>
        <PostForm action={`${taskPath}/reject-revision`} className="inline">
          <input type="hidden" name="revision-id" value={String(pending.id)} />
          <button type="submit" className="quiet">Keep current plan</button>
        </PostForm>
      </>}
    </div>}
    {ledger.history.length > 1 && <details className="plan-revision-history">
      <summary>Revision history ({ledger.history.length})</summary>
      {ledger.history.map(one => <p key={one.revision} className="row">
        <span className="mono">rev {one.revision}</span> <span className="badge">{sentenceCase(one.status)}</span>{" "}
        <span className="meta">{one.author} · <WhenTime iso={one.createdAt} /></span> — {one.reason}
      </p>)}
    </details>}
  </div>;
}

const controlRoleWord = (role: "builder" | "planner" | "repair" | "reviewer" | "scout" | null | undefined): string =>
  role === "planner" ? "plan attempt" : role === "scout" ? "research attempt" : role === "reviewer" ? "review" : "build";

export function TaskControlCard({ data, className }: { data: BrowserTaskControl; className?: string }) {
  const { taskId, surface, inert, stopElsewhere, folded, control, livePause } = data;
  const reqScope = useId();
  if (control.kind === "none") return null;
  const taskPath = `/t/${encodeURIComponent(taskId)}`;
  const guarded = !inert;
  const roleLabel = control.kind === "review-stopped" ? "" : controlRoleWord(control.role);
  const pauseForms = !stopElsewhere && guarded && livePause !== null && control.kind === "stop" && livePause.run === control.run ? (() => {
    const paused = livePause.state === "paused";
    const until = livePause.until ?? null;
    const limitMs = livePause.limitMs ?? null;
    return <>
      {paused && <p className="meta" role="status" data-live-pause="paused">
        {until === null || limitMs === null
          ? "Paused."
          : <>Paused. It can wait until <WhenTime iso={until} /> ({Math.max(1, Math.round(limitMs / 60_000))} min) before it ends.</>}
      </p>}
      {livePause.state === null && <PostForm action={`${taskPath}/pause`} className="inline task-control-form" data-task-control="pause">
        <input type="hidden" name="run" value={String(livePause.run)} />
        <input type="hidden" name="request" value={`web-${reqScope}-pause-${livePause.run}`} />
        <input type="hidden" name="return" value="task" />
        <button type="submit" className="task-control-button">Pause</button>
      </PostForm>}
      {paused && <PostForm action={`${taskPath}/pause`} className="inline task-control-form" data-task-control="resume">
        <input type="hidden" name="run" value={String(livePause.run)} />
        <input type="hidden" name="request" value={`web-${reqScope}-resume-${livePause.run}`} />
        <input type="hidden" name="mode" value="resume" />
        <input type="hidden" name="return" value="task" />
        <button type="submit" className="task-control-button">Resume</button>
      </PostForm>}
      <PostForm action={`${taskPath}/pause`} className="inline task-control-form" data-task-control="pause-and-steer">
        <input type="hidden" name="run" value={String(livePause.run)} />
        <input type="hidden" name="request" value={`web-${reqScope}-steer-${livePause.run}`} />
        <input type="hidden" name="return" value="task" />
        <input type="text" name="note" required maxLength={TEXT_LIMITS.note} placeholder={paused ? "note to continue with" : "note for the agent"} aria-label={paused ? "note to continue with" : "note for the agent"} />
        <button type="submit" className="task-control-button">{paused ? "Continue" : "Pause and steer"}</button>
      </PostForm>
    </>;
  })() : null;

  let body: ReactElement;
  if (control.kind === "stop" && surface === "chat") {
    body = <section className={cn("card task-control so-native-region", className)} id="task-control" data-task-control="stop" data-control-run={control.run}>
      <details className="chat-stop-confirm">
        <summary>Stop task</summary>
        <p>{taskId} · {roleLabel} #{control.run}</p>
        <p>{CHAT_STOP_DETAIL}</p>
        {guarded && <PostForm action={`${taskPath}/stop`} className="task-stop-form">
          <input type="hidden" name="run" value={String(control.run)} />
          <input type="hidden" name="return" value={surface} />
          <button type="submit" className="danger">Stop task</button>
        </PostForm>}
      </details>
    </section>;
  } else if (control.kind === "stop") {
    body = <section className={cn("card task-control so-native-region", className)} id="task-control" data-task-control="stop" data-control-run={control.run} aria-label="stop this attempt">
      <div className="task-control-copy">
        <details>
          <summary>Stop details · {roleLabel} #{control.run}</summary>
          <p className="meta">Stopping ends only this attempt&apos;s own processes. Its branch, uncommitted work, saved files and decisions are kept; other tasks keep running.</p>
        </details>
      </div>
      {pauseForms}
      {!stopElsewhere && (guarded
        ? <PostForm action={`${taskPath}/stop`} className="inline task-control-form task-stop-form">
            <input type="hidden" name="run" value={String(control.run)} />
            <input type="hidden" name="return" value={surface} />
            <button type="submit" className="danger task-control-button">Stop</button>
          </PostForm>
        : <button type="button" className="danger task-control-button" disabled>Stop</button>)}
    </section>;
  } else if (control.kind === "stopping") {
    body = <section className={cn("card task-control so-native-region", className)} id="task-control" data-task-control="stopping" data-control-run={control.run} aria-label="stopping this attempt" aria-busy="true">
      <div className="task-control-copy">
        <span className="eyebrow">stop requested</span>
        <strong><span className="live-dot" aria-hidden="true" />Stopping {roleLabel} #{control.run}…</strong>
        <span className="meta">
          Asked by <span className="mono">{control.stop.requestedBy}</span> at <WhenTime iso={control.stop.requestedAt} />.{" "}
          {control.unsettledRun
            ? "Its own processes are being ended; this reads Paused once they are established gone."
            : (control.detail ?? "The run ended; a recovery pass still needs to establish that its processes exited.")}
        </span>
      </div>
      <button type="button" className="task-control-button" disabled aria-disabled="true">Stopping…</button>
    </section>;
  } else if (control.kind === "paused") {
    const settled = control.stop.settledAt === null ? null : <Fragment> · settled <WhenTime iso={control.stop.settledAt} /> ({control.stop.settlement ?? "?"})</Fragment>;
    body = <section className={cn("card task-control so-native-region", className)} id="task-control" data-task-control="paused" data-control-run={control.run} aria-label="paused attempt">
      <div className="task-control-copy">
        <span className="eyebrow">paused</span>
        <strong>This {roleLabel} was paused</strong>
        <span className="meta">
          {control.stop.settlement === "finished"
            ? `The attempt reached its own ending (${control.outcome ?? "?"}) before the stop took effect; that outcome stands.`
            : <>{control.committed ? "Its commit is saved on the branch; a" : "A"}ny uncommitted work is saved in its project copy. Resuming checks the approved plan again and needs new checks — resuming approves nothing.</>}
        </span>
        <details className="task-control-meta">
          <summary>Details</summary>
          <p className="meta">
            Build #{control.run} · stopped by <span className="mono">{control.stop.requestedBy}</span> · asked <WhenTime iso={control.stop.requestedAt} />{settled}
            {control.worktree !== null && <> · folder <span className="mono">{control.worktree}</span></>}
          </p>
        </details>
      </div>
      {guarded
        ? <PostForm action={`${taskPath}/resume-arm`} className="inline task-control-form task-resume-form">
            <input type="hidden" name="run" value={String(control.run)} />
            <input type="hidden" name="return" value={surface} />
            <button type="submit" className="task-control-button primary">Resume</button>
          </PostForm>
        : <button type="button" className="task-control-button" disabled>Resume</button>}
    </section>;
  } else {
    body = <details className={cn("card task-control so-native-region", className)} id="task-control" data-task-control="review-stopped">
      <summary>Previous assessment stopped</summary>
      <p>Build #{control.run} was stopped by {control.stop.requestedBy}. The saved result is unchanged.</p>
    </details>;
  }

  if (folded) {
    return <details id="task-control-details" className={className}>
      <summary>Stop details</summary>
      {body}
    </details>;
  }
  return body;
}

export function DecisionCard({ card, className }: { card: BrowserDecisionCard; className?: string }) {
  const retQuery = card.returnTo === null ? "" : `return=${encodeURIComponent(card.returnTo)}`;
  const fullHref = `/d/${card.id}${retQuery === "" ? "" : `?${retQuery}`}`;
  if (card.degraded) {
    return <div className={cn("decide-card", className)} data-decision-id={card.id}>
      <p className="q">{card.question}</p>
      <p className="meta">{card.recap}</p>
      <p className="meta"><a href={fullHref}>the full question →</a></p>
    </div>;
  }
  const who = card.agent ?? "The agent";
  return <QuestionCard card={card} who={who} fullHref={fullHref} retQuery={retQuery} {...(className === undefined ? {} : { className })} />;
}

function AnswerTaken({ who, told }: { who: string; told: string }) {
  return <>
    <svg width="18" height="18" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M2.5 7.5 5.5 10.5 11.5 3.5" /></svg>
    <div><strong>{who} has your answer</strong><p>{told}</p></div>
  </>;
}

/** The task page's own receipt: an answered question leaves the page with its next read, so the page keeps the words. */
export function AnswerReceipt({ open }: { open: BrowserDecisionCard | undefined }) {
  const [taken, setTaken] = useState<{ who: string; told: string } | null>(null);
  const asking = useRef(open);
  useEffect(() => { if (open !== undefined) asking.current = open; }, [open]);
  useEffect(() => {
    const heard = (event: Event): void => {
      const question = asking.current;
      const task = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-task-page]") : null;
      if (!question || task?.dataset.taskPage !== question.taskId) return;
      setTaken({ who: question.agent ?? "The agent", told: (event as CustomEvent<string>).detail });
    };
    document.addEventListener("decision-answered", heard);
    return () => document.removeEventListener("decision-answered", heard);
  }, []);
  return open !== undefined || taken === null ? null : <section className="k-sec so-question so-question-told" role="status"><AnswerTaken {...taken} /></section>;
}

/** The question leads: who asks, the question as the headline, and every answer one click away. Once an answer is
 * taken (work/answer.ts says so on the card), it says what the agent was told until the page's next read. */
function QuestionCard({ card, who, fullHref, retQuery, className }: { card: BrowserDecisionCard; who: string; fullHref: string; retQuery: string; className?: string }) {
  const box = useRef<HTMLElement>(null);
  const [told, setTold] = useState<string | null>(null);
  useEffect(() => {
    const at = box.current;
    const taken = (event: Event): void => { event.preventDefault(); setTold((event as CustomEvent<string>).detail); };
    at?.addEventListener("decision-answered", taken);
    return () => at?.removeEventListener("decision-answered", taken);
  }, []);
  const title = `question-${card.id}`;
  if (told !== null) {
    return <section ref={box} className={cn("so-question so-question-told", className)} data-decision-id={card.id} role="status"><AnswerTaken who={who} told={told} /></section>;
  }
  const words = (option: BrowserDecisionCard["options"][number]) => <>
    <strong>{option.label}</strong>
    <span>{option.recommended && "Recommended. "}{option.consequence}</span>
    {!option.reversible && <b>Can&apos;t be undone</b>}
  </>;
  return <section ref={box} className={cn("so-question", className)} data-decision-id={card.id} aria-labelledby={title}>
    <header>
      <AskingFace agent={card.agent} />
      <div>
        <strong>{who} needs your answer</strong>
        <p>{card.overdue ? "Overdue, asked " : "Asked "}<WhenTime iso={card.askedAt} />{card.project !== null && ` in ${card.project}`}</p>
      </div>
    </header>
    <div>
      <h2 id={title}>{card.question}</h2>
      {card.recap !== card.question && <p>{card.recap}</p>}
    </div>
    <PostForm action={`/d/${card.id}/answer`} className="decide-inline">
      {card.returnTo !== null && <input type="hidden" name="return" value={card.returnTo} />}
      {card.options.map(option => option.reversible
        ? <button key={option.id} type="submit" name="choice" value={option.id} className="so-answer" data-answer={option.label} data-recommended={option.recommended || undefined}>{words(option)}</button>
        : <a key={option.id} className="so-answer" data-recommended={option.recommended || undefined} href={`/d/${card.id}?choice=${encodeURIComponent(option.id)}${retQuery === "" ? "" : `&${retQuery}`}`}>{words(option)}</a>)}
      <textarea name="note" rows={1} maxLength={2000} aria-label="Add a note" placeholder="Add a note…" />
    </PostForm>
    <a className="so-question-more" href={fullHref}>What {who === "The agent" ? "the agent" : who} looked at</a>
  </section>;
}

export function TaskStatusFallbackCard({
  data,
  className,
}: {
  data: BrowserTaskStatusFallback;
  className?: string;
}) {
  return <div className={className}>
    <CheckProgressLine progress={data.checkProgress} />
    {data.receipt !== null ? <CompletionReceiptCard receipt={data.receipt} />
      : data.statusCard !== null ? <section className="card task-journey" aria-label="task progress" data-work-status={data.statusCard.token} data-task-status="">
          <h2>{data.statusCard.label}</h2>
          {data.statusCard.action !== null && <a className="button-link task-journey-action" href={data.statusCard.action.href} data-primary-action="">{data.statusCard.action.label}</a>}
          <details className="task-status-reason">
            <summary>Status details</summary>
            <p className="meta">{data.statusCard.detail}</p>
            {data.statusCard.diagnostics.map((one, idx) => <p key={idx} className="meta" data-work-diagnostic={one.token}>{one.label} · {one.detail}</p>)}
          </details>
        </section> : null}
  </div>;
}

function StatusDetailsList({ status }: { status: TaskStatus }) {
  if (status.details.length === 0) return null;
  return <ul className="status-details" aria-label="Status">
    {status.details.map(one => <li key={one.key} className={`status-detail status-detail--${one.mark}`} data-status-detail={one.key} data-mark={one.mark}>
      <StatusMarkIcon mark={one.mark} />
      <span className="status-detail-label">{one.label}</span>
      <span className="status-detail-text">
        <span>{one.href === null ? one.text : <a href={one.href}>{one.text}</a>}</span>
        {one.action !== null && (one.action.href === null
          ? <span className="status-detail-act">{one.action.label}</span>
          : <a className="status-detail-act" href={one.action.href}>{one.action.label}</a>)}
      </span>
    </li>)}
  </ul>;
}

function FocusAssignmentSummary({ assignment, sentence }: { assignment: { rootId: string; card: AssignmentCard }; sentence: string | null }) {
  const { rootId, card } = assignment;
  const whyLines = [...new Set([...card.status.details.flatMap(one => one.why === null ? [] : [`${one.label}: ${one.why}`]), ...card.status.why, ...card.reasons])];
  return <section className="card assignment-summary" aria-label="assignment progress" data-assignment={rootId} data-work-status={card.token} data-tone={card.tone} data-headline={card.status.headline} data-headline-tone={card.status.tone} data-task-status="">
    <h2 className="assignment-state status-headline"><i aria-hidden="true" />{card.label}</h2>
    <p className="meta assignment-detail status-sentence">{sentence ?? card.status.sentence}</p>
    {card.action !== null && <a className="button-link" href={card.action.href} data-open-result={card.action.openResult ? "" : undefined} data-primary-action="">{card.action.label}</a>}
    <StatusDetailsList status={card.status} />
    {(whyLines.length > 0 || card.diagnostics.length > 0) && <details className="status-why">
      <summary>{STATUS_MORE}</summary>
      {whyLines.map((line, i) => <p key={i} className="meta">{line}</p>)}
      {card.diagnostics.map((one, i) => <p key={i} className="meta" data-work-diagnostic={one.token}>{one.label} · {one.detail}</p>)}
    </details>}
    {card.notices !== null && <details className="assignment-notices">
      <summary>{card.notices.summary}</summary>
      {card.notices.lines.map((line, i) => <p key={i} className="meta">{line}</p>)}
    </details>}
    {card.attempts.length > 0 && <details className="assignment-attempts">
      <summary>Attempts ({card.attempts.length})</summary>
      <ol>
        {card.attempts.map(row => <li key={row.taskId}>
          <a href={row.href}>{row.label}</a>
          {row.runId !== null && <> <a href={`/r/${row.runId}`}>Build #{row.runId}</a></>}
          {row.detail !== null && <p className="meta">{row.detail}</p>}
        </li>)}
      </ol>
    </details>}
  </section>;
}

export function FocusTaskCard({ focus, className }: { focus: BrowserFocusTask; className?: string }) {
  const approval = focus.approval;
  const currentStep = focus.journey?.find(one => one.state === "current" || one.state === "stuck");
  const prHref = safeWebUrl(focus.publication?.prUrl ?? null);
  const taskHrefEncoded = `/t/${encodeURIComponent(focus.id)}`;
  const chatReturnHref = `/chat?task=${encodeURIComponent(focus.id)}`;

  const approvalBody = approval === null ? null : (
    approval.kind === "finish-chat" ? <section className="card chat-action-card">
      <span className="eyebrow">approval ready</span>
      <h2>Finish the current chat response first</h2>
      <p className="meta">The secure approval step appears here as soon as this response lands.</p>
    </section>
    : approval.kind === "review-link" ? <section className="card chat-action-card chat-refresh-action">
      <a className="button-link" href={approval.href} data-primary-action="">Review plan</a>
    </section>
    : approval.kind === "revision-problem" ? <section className="card chat-action-card" id="task-chat-action">
      <span className="eyebrow">approval needs attention</span>
      <h2>Can&apos;t approve this revision yet</h2>
      <p className="meta">{approval.problem}</p>
      <a href={approval.taskHref}>Review on the task page →</a>
    </section>
    : approval.kind === "consent-closed" ? <section className="card chat-action-card consent-closed" id="task-chat-action">
      <span className="eyebrow">approval needs attention</span>
      <h2>{approval.title}</h2>
      <p className="meta">{approval.why}</p>
      <a className="button-link" href={approval.href}>{approval.actionLabel}</a>
    </section>
    : approval.kind === "unresolved-profile" ? <section className="card chat-action-card" id="task-chat-action">
      <span className="eyebrow">approval needs attention</span>
      <h2>Can&apos;t approve yet</h2>
      <p className="meta">{approval.note}</p>
      <a className="button-link" href={approval.taskHref}>Edit the plan →</a>
    </section>
    : <section className="card chat-action-card" id="task-chat-action">
      <PlanSheet sheet={approval.sheet} />
      <PostForm action={approval.action} className="chat-approval-form">
        <input type="hidden" name="digest" value={approval.digest} />
        <input type="hidden" name="nonce" value={approval.nonce} />
        <input type="hidden" name="return" value={approval.returnTo} />
        {!approval.passwordless && <ReauthProof kind="step-up" field="token">
          <label className="chat-approval-password">
            <span>Approval password</span>
            <input type="password" name="token" placeholder="approval password" required autoComplete="current-password" />
          </label>
        </ReauthProof>}
        <div className="chat-approval-actions">
          <button type="submit" data-primary-action="">Approve</button>
          <a href={`${taskHrefEncoded}#approve`}>Review on task page →</a>
        </div>
      </PostForm>
    </section>
  );

  return <section
    id="task-chat-live"
    className={className}
    aria-live="polite"
    data-task={focus.id}
    data-execution={focus.executionId}
    data-approval={focus.approvalDigest}
    data-plan={focus.planState}
  >
    {focus.journey !== null && <ol className="first-task-journey" aria-label={`Where this task is${currentStep === undefined ? ": Ready" : `: ${currentStep.label}`}`} data-first-task-journey="">
      {focus.journey.map(one => <li key={one.key} data-step={one.key} data-state={one.state} aria-current={one.state === "current" || one.state === "stuck" ? "step" : undefined}>
        <span className="first-task-journey-mark" aria-hidden="true" />
        <span>{one.label}</span>
      </li>)}
    </ol>}
    <div className="task-live-summary">
      {focus.assignment !== null ? <>
        <FocusAssignmentSummary assignment={focus.assignment} sentence={focus.assignmentSentence} />
        {focus.receipt !== null && <CompletionReceiptCard receipt={focus.receipt} />}
      </> : focus.receipt !== null ? <CompletionReceiptCard receipt={focus.receipt} />
        : <section className="card task-journey" aria-label="task progress" data-work-status={focus.status.token} data-task-status="">
            <h2>{focus.status.label}</h2>
            {!focus.hideStatusAction && focus.status.action !== null && <a className="button-link task-journey-action" href={focus.status.action.kind === "open-result" ? (focus.resultHref ?? `${taskHrefEncoded}?tab=result`) : focus.status.action.kind === "open-run" && focus.liveRunId !== null ? `/r/${focus.liveRunId}` : `${taskHrefEncoded}#scope`} data-primary-action="">{focus.status.action.label}</a>}
            <details className="task-status-reason">
              <summary>Status details</summary>
              <p className="meta">{focus.status.detail}</p>
            </details>
          </section>}
      <CheckProgressLine progress={focus.checkProgress} />
      <TaskControlCard data={focus.control} />
      {focus.agentsStrip !== null && (
        focus.agentsStrip.unreadable
          ? <div className="task-chat-agents"><a href={`/t/${encodeURIComponent(focus.agentsStrip.taskId)}#agents`}>Agents: plan settings could not be read</a></div>
          : <div className="task-chat-agents"><span className="meta">{focus.agentsStrip.summary}</span> <a href={`/t/${encodeURIComponent(focus.agentsStrip.taskId)}#agents`}>Change</a></div>
      )}
    </div>
    <MilestoneProgress milestones={focus.milestoneProgress} />
    {focus.planRevisions !== null && <PlanRevisionLedgerCard ledger={focus.planRevisions} />}
    {approval !== null && (approval.folded
      ? <details className="task-secondary-approval"><summary>Updated approval terms</summary>{approvalBody}</details>
      : approvalBody)}
    <TaskFamilyHistory history={focus.history} />
    {focus.decisions.length > 0 && <section className="chat-decisions">
      <div className="chat-section-head"><h2>Needs your answer</h2></div>
      {focus.decisions.map(one => one.linkOnly || one.card === null
        ? <div key={one.id} className="decide-card">
            <p className="q">{one.question}</p>
            <p className="meta">{one.recap}</p>
            <a href={one.href ?? `/d/${one.id}?return=${encodeURIComponent(chatReturnHref)}`}>Review and answer →</a>
          </div>
        : <DecisionCard key={one.id} card={one.card} />)}
    </section>}
    {focus.previousResult !== null && <details className="task-previous-result">
      <summary>Previous result</summary>
      <CompletionReceiptCard receipt={focus.previousResult} />
    </details>}
    {focus.publication !== null && <p className="chat-publication meta">
      Published as{" "}
      {prHref === null ? <span className="mono">PR #{focus.publication.prNumber ?? "?"}</span> : <a href={prHref}>PR #{focus.publication.prNumber ?? "?"}</a>}
      {" "}· {focus.publication.state}
      {focus.publication.lastCheckState !== null && ` · CI ${focus.publication.lastCheckState}`}
    </p>}
  </section>;
}
