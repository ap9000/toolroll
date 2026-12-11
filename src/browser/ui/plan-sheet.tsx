/** Native React `<PlanSheet>` and `<PlanEditor>` components matching `approvalSheetParts` (`src/server/render-tasks.ts`). */
import { Fragment, type ReactNode } from "react";
import type { BrowserPlanEditor, BrowserPlanSheet, BrowserPlanTermRow } from "../../browser-workspace.js";
import { PostForm } from "./post-form.js";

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

function TermRow({ row }: { row: BrowserPlanTermRow }) {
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

/** Consent-critical terms from a `BrowserPlanSheet` (amendments, warnings, risky access, deviations, release terms,
 * and what it may do/cost), shown directly above Approve on the Decision Card so nothing consent-critical is folded. */
export function PlanConsentTerms({
  sheet,
  omitWarnings = [],
  className,
}: {
  sheet: BrowserPlanSheet;
  /** Exact warning strings already shown on the card above (e.g. `decision.unusual`), omitted here to say it once. */
  omitWarnings?: readonly string[];
  className?: string;
}) {
  const { before, mayDo } = sheet;
  const hiddenWarnings = new Set(omitWarnings);
  const summaryWarnings = before.summaryWarnings.filter(one => !hiddenWarnings.has(one));
  const hasBefore = before.amendment !== null || summaryWarnings.length > 0 || before.revisionNotes.length > 0
    || before.revisionChanges.length > 0 || before.warnings.length > 0 || before.riskyRows.length > 0
    || before.contractNote !== null;
  const hasContent = sheet.coordinator !== null || sheet.release !== null || hasBefore || mayDo.decisions.length > 0;
  if (!hasContent) return null;

  return <div className={className ? `so-decide-terms ${className}` : "so-decide-terms"} data-decide-terms="">
    {sheet.coordinator !== null && <p className="approval-note">
      An agent filed this: <span className="mono">{sheet.coordinator.label}</span>{sheet.coordinator.filedAgo === null ? "" : `, ${sheet.coordinator.filedAgo}`}. Nothing runs until you approve, and approving runs its request.
    </p>}
    {sheet.release !== null && <SheetPart title="Release" attrs={{ "data-plan-release": "" }}>
      {sheet.release.texts.map((text, index) => <p key={`rt-${index}`}>{text}</p>)}
      {sheet.release.ciRunningNote !== null && <p className="meta">{sheet.release.ciRunningNote}</p>}
      {sheet.release.asksAgain.length > 0 && <>
        <p className="plan-sheet-sub">What asks again</p>
        <ul className="plan-sheet-list">{sheet.release.asksAgain.map((line, index) => <li key={index}>{line}</li>)}</ul>
      </>}
      {sheet.release.extraLines.map((line, index) => <p key={`re-${index}`}>{line}</p>)}
    </SheetPart>}
    {hasBefore && <section className="plan-group plan-group-before" data-plan-group="before">
      <h3 className="plan-sheet-h">Before you approve</h3>
      <div className="plan-notice">
        {before.amendment !== null && <div className="approval-amendment" id="contract-amendment">
          <p><strong>{before.amendment.heading}</strong></p>
          <ul>{before.amendment.lines.map((line, index) => <li key={index}>{line.prefix}{line.mono !== null && <> <span className="mono">{line.mono}</span></>}</li>)}</ul>
          {before.amendment.why !== null && <p className="meta">Why: {before.amendment.why}</p>}
        </div>}
        {summaryWarnings.map((one, index) => <p key={`sw-${index}`} className="plan-sheet-warn" data-terms-warning="">{one}</p>)}
        {before.revisionNotes.map((one, index) => <p key={`rn-${index}`} data-plan-revision-note="">{one}</p>)}
        {before.revisionChanges.length > 0 && <dl className="approval-rows" data-plan-revision-changes="">
          {before.revisionChanges.map((row, index) => <TermRow key={index} row={row} />)}
        </dl>}
        {before.warnings.map((one, index) => <p key={`w-${index}`} className="plan-sheet-warn" data-plan-warning="">{one.charAt(0).toUpperCase()}{one.slice(1)}.</p>)}
        {before.riskyRows.length > 0 && <dl className="approval-rows" data-terms-risky="">
          {before.riskyRows.map((row, index) => <TermRow key={index} row={row} />)}
        </dl>}
        {before.contractNote !== null && <p className="meta">{before.contractNote.text}{before.contractNote.run !== null && <> · <a href={`/r/${before.contractNote.run}`}>Planner&apos;s record</a></>}</p>}
      </div>
    </section>}
    {mayDo.decisions.length > 0 && <section className="plan-group" data-plan-group="may-do">
      <h3 className="plan-sheet-h">What it may do</h3>
      <dl className="approval-rows" data-terms-summary="">
        {mayDo.decisions.map((row, index) => <TermRow key={index} row={row} />)}
      </dl>
    </section>}
  </div>;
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
    ? (before.risks.length > 0 || before.dependencies.length > 0)
    : (before.amendment !== null || before.summaryWarnings.length > 0 || before.revisionNotes.length > 0
      || before.revisionChanges.length > 0 || before.warnings.length > 0 || before.riskyRows.length > 0
      || before.risks.length > 0 || before.dependencies.length > 0 || before.contractNote !== null);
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
          {before.revisionChanges.map((row, index) => <TermRow key={index} row={row} />)}
        </dl>}
        {!omitConsentTerms && before.warnings.map((one, index) => <p key={`w-${index}`} className="plan-sheet-warn" data-plan-warning="">{one.charAt(0).toUpperCase()}{one.slice(1)}.</p>)}
        {!omitConsentTerms && before.riskyRows.length > 0 && <dl className="approval-rows" data-terms-risky="">
          {before.riskyRows.map((row, index) => <TermRow key={index} row={row} />)}
        </dl>}
        {before.risks.length > 0 && <ul className="plan-sheet-list">{before.risks.map((one, index) => <li key={index}>{one}</li>)}</ul>}
        {before.dependencies.length > 0 && <>
          <p className="plan-sheet-sub">Depends on</p>
          <ul className="plan-sheet-list">{before.dependencies.map((one, index) => <li key={index}>{one}</li>)}</ul>
        </>}
        {!omitConsentTerms && before.contractNote !== null && <p className="meta">{before.contractNote.text}{before.contractNote.run !== null && <> · <a href={`/r/${before.contractNote.run}`}>Planner&apos;s record</a></>}</p>}
      </div>
    </section>}
    {(!omitConsentTerms || hasRoutineDetails) && <section className="plan-group" data-plan-group="may-do">
      {!omitConsentTerms && <>
        <h3 className="plan-sheet-h">What it may do</h3>
        <dl className="approval-rows" data-terms-summary="">
          {mayDo.decisions.map((row, index) => <TermRow key={index} row={row} />)}
        </dl>
      </>}
      {hasRoutineDetails && <details className="approval-details terms-usual" data-terms-usual="" open={omitConsentTerms || undefined}>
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

const lineRows = (value: string, minRows: number): number =>
  Math.min(10, Math.max(minRows, value.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 80)), 0)));

/** In-place plan editor (`#plan-editor` + separate `<PostForm id="plan-editor-form">` so forms never nest). */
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
          <textarea name="goal" rows={lineRows(editor.goal, 3)} form={editForm} defaultValue={editor.goal} />
        </label>
        <label className="approval-field">
          <span className="approval-field-label">Changes</span>
          <span className="approval-field-hint">Only in these paths, one per line. Leave empty for any file.</span>
          <textarea name="touches" rows={lineRows(editor.touches, 2)} form={editForm} defaultValue={editor.touches} />
        </label>
        <label className="approval-field">
          <span className="approval-field-label">Won’t touch</span>
          <textarea name="not" rows={lineRows(editor.not, 2)} form={editForm} defaultValue={editor.not} />
        </label>
        <fieldset className="approval-field">
          <legend className="approval-field-label">Done when</legend>
          <span className="approval-field-hint">Clear a line to drop it. Beside each, how we&apos;ll know it is met.</span>
          <ul className="approval-requirements">
            {editor.requirements.map((req, index) => <li key={index}>
              <input type="text" name="requirement" defaultValue={req.value} aria-label={`Requirement ${index + 1}`} form={editForm} />
              <select name="requirement-how" defaultValue={req.how} aria-label={`How we'll know requirement ${index + 1} is met`} form={editForm} className="approval-how">
                {req.plannedEvidence !== null && req.plannedEvidence.length > 1 && (
                  <option value="keep">As planned: {req.plannedEvidence.map(kind => EVIDENCE_PLAIN[kind] ?? kind).join(", ")}</option>
                )}
                {HOW_WE_KNOW.map(one => <option key={one.value} value={one.value}>{one.words}</option>)}
              </select>
            </li>)}
            <li>
              <input type="text" name="requirement-new" defaultValue={editor.added} aria-label="Add a requirement" placeholder="Add a requirement" form={editForm} />
              <select name="requirement-new-how" defaultValue={editor.addedHow} aria-label="How we'll know the new requirement is met" form={editForm} className="approval-how">
                {HOW_WE_KNOW.map(one => <option key={one.value} value={one.value}>{one.words}</option>)}
              </select>
            </li>
          </ul>
        </fieldset>
        <div className="approval-edit-act">
          <button type="submit" form={editForm}>Save plan</button>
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
