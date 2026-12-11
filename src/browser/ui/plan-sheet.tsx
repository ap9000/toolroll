/** Native React `<PlanSheet>` component matching `approvalSheetParts` (`src/server/render-tasks.ts`). */
import { Fragment, type ReactNode } from "react";
import type { BrowserPlanSheet, BrowserPlanTermRow } from "../../browser-workspace.js";

export function PlanTermRow({ row }: { row: BrowserPlanTermRow }) {
  return <div className="approval-row">
    <dt>{row.label}</dt>
    <dd>
      {row.criteria !== undefined ? (
        row.criteria.length === 0 ? <p>You decide when you review the result.</p> : <ul className="approval-done">
          {row.criteria.map((one, index) => <li key={index}>{one.statement} <span className="meta">{one.evidence}</span></li>)}
        </ul>
      ) : row.touchPaths !== undefined && row.touchPaths.length > 0 ? (
        <p>Only {row.touchPaths.map((path, index) => <Fragment key={path}>{index > 0 && ", "}<code className="approval-path">{path}</code></Fragment>)}</p>
      ) : <>
        <p>{row.words}</p>
        {row.lines.length > 0 && <ul>{row.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>}
      </>}
    </dd>
  </div>;
}

function SheetPart({ title, attrs, children }: { title: string; attrs?: Record<string, string>; children: ReactNode }) {
  return <section className="plan-sheet-part" {...attrs}>
    <h3 className="plan-sheet-h">{title}</h3>
    {children}
  </section>;
}

/** Read-only plan sheet rendered natively from `BrowserPlanSheet` (no form controls, no HTML injection). */
export function PlanSheet({ sheet, className, omitConsentTerms = false }: { sheet: BrowserPlanSheet; className?: string; omitConsentTerms?: boolean }) {
  const leadNode = <>
    <p className={sheet.lead.length > 180 ? "plan-sheet-lead plan-sheet-lead-long" : "plan-sheet-lead"}>{sheet.lead}</p>
    {sheet.approachRest !== "" && <p className="plan-sheet-text">{sheet.approachRest}</p>}
  </>;
  const stepsNode = sheet.steps.length === 0 ? null : (
    <SheetPart title="Steps">
      <ol className="plan-sheet-steps">{sheet.steps.map((one, index) => <li key={index}><span>{one}</span></li>)}</ol>
    </SheetPart>
  );
  const { before, mayDo } = sheet;
  const hasBefore = omitConsentTerms
    ? (before.risks.length > 0 || before.dependencies.length > 0 || (before.committee?.drafts.length ?? 0) > 0)
    : (before.amendment !== null || before.summaryWarnings.length > 0 || before.revisionNotes.length > 0
      || before.revisionChanges.length > 0 || before.warnings.length > 0 || before.riskyRows.length > 0
      || before.risks.length > 0 || before.dependencies.length > 0 || before.contractNote !== null
      || before.committee != null);
  const hasRoutineDetails = mayDo.usual.length > 0 || mayDo.whyModel !== null || (mayDo.routingReason ?? null) !== null || mayDo.versionShort !== "" || mayDo.record !== null;

  return <article className={className ? `plan-sheet ${className}` : "plan-sheet"} data-plan-sheet="" aria-label={sheet.deliverable === "report" ? "The investigation" : "The plan"}>
    {!omitConsentTerms && sheet.coordinator !== null && <p className="approval-note">
      An agent filed this: <span className="mono">{sheet.coordinator.label}</span>{sheet.coordinator.filedAgo === null ? "" : `, ${sheet.coordinator.filedAgo}`}. Nothing runs until you approve, and approving runs its request.
    </p>}
    {sheet.reportNote && <p className="approval-note">Read-only: it reports back and changes nothing in the repository.</p>}
    {sheet.originNote !== null && <p className="approval-note" data-plan-origin="">{sheet.originNote}</p>}
    <section className="plan-group" data-plan-group="plan">
      {sheet.revisionLead !== null && <p className="approval-revision plan-sheet-revision" data-plan-revision="">{sheet.revisionLead}</p>}
      {!sheet.revising && leadNode}
      {sheet.unparsedDocument !== null && <section className="plan-sheet-part" data-plan-unparsed="">
        <p className="plan-sheet-sub">This plan couldn’t be read as steps, so it is shown as written.</p>
        <pre className="recap plan-doc">{sheet.unparsedDocument}</pre>
      </section>}
      {(sheet.goalShown !== null || sheet.briefShown !== null) && <SheetPart title="Goal">
        {sheet.goalShown !== null && <p className="approval-goal">{sheet.goalShown}</p>}
        {sheet.briefShown !== null && <p className="approval-goal plan-sheet-brief" data-plan-brief="">{sheet.briefShown}</p>}
      </SheetPart>}
      {sheet.revisionCard !== null && sheet.revisionCard.comments.length > 0 && <SheetPart title="Asked for changes">
        <div className="revision-card" data-revision-feedback="">
          <p><a href={sheet.revisionCard.sourceHref}>build #{sheet.revisionCard.sourceRun}</a></p>
          <ul>
            {sheet.revisionCard.comments.map((one, index) => <li key={index}>
              {one.image !== null && <><a href={`/r/${one.image.run}/evidence/${one.image.artifact}`}>Screenshot {one.image.artifact}</a> · </>}
              {one.path !== null && <><span className="mono">{one.path}{one.line === null ? "" : `:${one.line}`}</span> · </>}
              {one.note} <span className="meta">— {one.author}</span>
            </li>)}
          </ul>
        </div>
      </SheetPart>}
      {!omitConsentTerms && sheet.release !== null && <SheetPart title="Release" attrs={{ "data-plan-release": "" }}>
        {sheet.release.texts.map((text, index) => <p key={`rt-${index}`}>{text}</p>)}
        {sheet.release.ciRunningNote !== null && <p className="meta">{sheet.release.ciRunningNote}</p>}
        {sheet.release.asksAgain.length > 0 && <>
          <p className="plan-sheet-sub">What asks again</p>
          <ul className="plan-sheet-list">{sheet.release.asksAgain.map((line, index) => <li key={index}>{line}</li>)}</ul>
        </>}
        {sheet.release.extraLines.map((line, index) => <p key={`re-${index}`}>{line}</p>)}
      </SheetPart>}
      {!sheet.revising && stepsNode}
      <SheetPart title="Done when">
        {sheet.doneWhen.criteria.length === 0
          ? <p>You decide when you review the result.</p>
          : <ul className="plan-sheet-done">
              {sheet.doneWhen.criteria.map((one, index) => <li key={index}><span>{one.statement}</span><span className="plan-sheet-how">{one.evidence}</span></li>)}
            </ul>}
        {sheet.doneWhen.extraProof.length > 0 && <ul className="plan-sheet-done plan-sheet-proof">
          {sheet.doneWhen.extraProof.map((line, index) => <li key={index}><span>{line}</span><span className="plan-sheet-how">From the plan</span></li>)}
        </ul>}
      </SheetPart>
      {sheet.revising && sheet.unparsedDocument === null && (sheet.lead !== "" || sheet.approachRest !== "" || stepsNode !== null) && (
        <details className="plan-sheet-full" data-plan-full=""><summary>Full plan</summary>{leadNode}{stepsNode}</details>
      )}
    </section>
    {hasBefore && <section className="plan-group plan-group-before" data-plan-group="before">
      <h3 className="plan-sheet-h">Before you approve</h3>
      <div className="plan-notice">
        {!omitConsentTerms && before.amendment !== null && <div className="approval-amendment" id="contract-amendment">
          <p><strong>{before.amendment.heading}</strong></p>
          <ul>{before.amendment.lines.map((line, index) => <li key={index}>{line.prefix}{line.mono !== null && <> <span className="mono">{line.mono}</span></>}</li>)}</ul>
          {before.amendment.why !== null && <p className="meta">Why: {before.amendment.why}</p>}
        </div>}
        {!omitConsentTerms && before.summaryWarnings.map((one, index) => <p key={`sw-${index}`} className="plan-sheet-warn" data-terms-warning="">{one}</p>)}
        {!omitConsentTerms && before.revisionNotes.map((one, index) => <p key={`rn-${index}`} data-plan-revision-note="">{one}</p>)}
        {!omitConsentTerms && before.revisionChanges.length > 0 && <dl className="approval-rows" data-plan-revision-changes="">
          {before.revisionChanges.map((row, index) => <PlanTermRow key={index} row={row} />)}
        </dl>}
        {!omitConsentTerms && before.warnings.map((one, index) => <p key={`w-${index}`} className="plan-sheet-warn" data-plan-warning="">{one.charAt(0).toUpperCase()}{one.slice(1)}.</p>)}
        {!omitConsentTerms && before.riskyRows.length > 0 && <dl className="approval-rows" data-terms-risky="">
          {before.riskyRows.map((row, index) => <PlanTermRow key={index} row={row} />)}
        </dl>}
        {before.risks.length > 0 && <ul className="plan-sheet-list">{before.risks.map((one, index) => <li key={index}>{one}</li>)}</ul>}
        {before.dependencies.length > 0 && <>
          <p className="plan-sheet-sub">Depends on</p>
          <ul className="plan-sheet-list">{before.dependencies.map((one, index) => <li key={index}>{one}</li>)}</ul>
        </>}
        {!omitConsentTerms && before.committee != null && <div className="approval-amendment" data-plan-committee="">
          <p><strong>{before.committee.disagreements.length > 0 ? "Committee disagreement" : "Committee plan"}</strong> — {before.committee.agreementSummary}</p>
          {before.committee.disagreements.length > 0 && <ul>
            {before.committee.disagreements.map((one, index) => <li key={index}>
              <strong>{one.topic}:</strong> Drafter A proposed {one.drafterA} · Drafter B proposed {one.drafterB} · Resolution: {one.resolution}
            </li>)}
          </ul>}
        </div>}
        {before.committee != null && before.committee.drafts.length > 0 && <details className="plan-sheet-full" data-committee-drafts="">
          <summary>See both drafts</summary>
          <dl className="approval-rows">
            {before.committee.drafts.map((draft, index) => <div key={index} className="approval-row">
              <dt>{draft.label} ({draft.agent})</dt>
              <dd><p>{draft.approach}</p></dd>
            </div>)}
          </dl>
        </details>}
        {!omitConsentTerms && before.contractNote !== null && <p className="meta">{before.contractNote.text}{before.contractNote.run !== null && <> · <a href={`/r/${before.contractNote.run}`}>Planner&apos;s record</a></>}</p>}
      </div>
    </section>}
    {(!omitConsentTerms || hasRoutineDetails) && <section className="plan-group" data-plan-group="may-do">
      {!omitConsentTerms && <>
        <h3 className="plan-sheet-h">What it may do</h3>
        <dl className="approval-rows" data-terms-summary="">
          {mayDo.decisions.map((row, index) => <PlanTermRow key={index} row={row} />)}
        </dl>
      </>}
      {hasRoutineDetails && <details className="approval-details terms-usual" data-terms-usual="">
        <summary>{mayDo.usualSummary !== "" ? `Details · ${mayDo.usualSummary}` : "Details"}</summary>
        {(mayDo.usual.length > 0 || mayDo.whyModel !== null || (mayDo.routingReason ?? null) !== null) && <dl className="approval-rows">
          {mayDo.whyModel !== null && <div className="approval-row"><dt>Why this model</dt><dd><p>{mayDo.whyModel}</p></dd></div>}
          {mayDo.routingReason != null && mayDo.routingReason !== "" && <div className="approval-row" data-routing-reason=""><dt>Model routing</dt><dd><p>{mayDo.routingReason}</p></dd></div>}
          {mayDo.usual.map((one, index) => <div key={index} className="approval-row"><dt>{one.label}</dt><dd><p>{one.words}</p></dd></div>)}
        </dl>}
        {(mayDo.versionShort !== "" || mayDo.record !== null) && <p className="plan-sheet-foot" data-plan-version="">
          {mayDo.record !== null && <>{mayDo.record.words} </>}
          {mayDo.versionShort !== "" && <>Plan version <span className="mono">{mayDo.versionShort}</span></>}
          {mayDo.record !== null && <> · <a href={`/r/${mayDo.record.run}`}>Planner’s record</a></>}
        </p>}
      </details>}
    </section>}
  </article>;
}
