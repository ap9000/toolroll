/**
 * Web decision card (a waiting plan's `/t/<id>` by default, option B Infinitary-style): reads the same `ApprovalDecision` data as the
 * iPhone card (`src/approval-decision.ts`) and reuses the existing approve, plan and cancel doors. Built only
 * from kit components (`src/browser/ui/kit`) and Signal tokens.
 */
import { useEffect, useId, useState, type MutableRefObject } from "react";
import type { ApprovalDecision } from "../../approval-summary.js";
import type { BrowserTaskView } from "../../browser-workspace.js";
import { TEXT_LIMITS } from "../../text-limits.js";
import { ACT_TIMEOUT_MS, sentence } from "../act.js";
import { keyed } from "../mutation-key.js";
import { PlanConsentTerms, PlanSheet, PostForm } from "../ui/index.js";
import { KApprove, KButton, KChip, KDisclose, KIcon, KLinkButton, KSlots, KTextarea } from "../ui/kit/index.js";
import { cn } from "../ui/kit/utils.js";
import type { ApprovalController } from "./approval-form.js";

export type TaskDecideData = NonNullable<BrowserTaskView["decide"]>;

const RISK_ROWS: readonly { key: keyof ApprovalDecision["risk"]; label: string }[] = [
  { key: "reach", label: "Reach" },
  { key: "undo", label: "Undo" },
  { key: "proof", label: "Checks" },
  { key: "secrets", label: "Secrets" },
];

/** Compact 4-row risk chart (Reach, Undo, Checks, Secrets), neutral ink and grey tokens only. */
function DecisionRiskChart({ risk }: { risk: ApprovalDecision["risk"] }) {
  return (
    <ul className="so-risk-chart" aria-label="Risk summary" data-risk-chart="">
      {RISK_ROWS.map(row => {
        const level = risk[row.key];
        const filled = level === "high" ? 3 : level === "medium" ? 2 : 1;
        return (
          <li key={row.key} className="so-risk-row" data-risk-key={row.key} data-risk-level={level}>
            <span className="so-risk-label">{row.label}</span>
            <span
              className="so-risk-meter"
              role="meter"
              aria-label={`${row.label} risk: ${level}`}
              aria-valuemin={1}
              aria-valuemax={3}
              aria-valuenow={filled}
              aria-valuetext={level}
            >
              {[1, 2, 3].map(step => (
                <span key={step} className={cn("so-risk-step", step <= filled && `so-risk-step--${level}`)} aria-hidden="true" />
              ))}
            </span>
            <span className="so-risk-word">{level}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Format `<build> builds → <review> reviews · ~N min` and optional step/file counts for the Plan details disclosure. */
function planDetailsMeta(decision: ApprovalDecision): string | null {
  const parts: string[] = [];
  const flow: string[] = [];
  if (decision.agents.build) flow.push(`${decision.agents.build} builds`);
  if (decision.agents.review) flow.push(`${decision.agents.review} reviews`);
  if (flow.length > 0) parts.push(flow.join(" → "));
  if (decision.estimateMinutes != null && decision.estimateMinutes > 0) parts.push(`~${decision.estimateMinutes} min`);
  if (decision.planSteps != null && decision.planSteps > 0) parts.push(decision.planSteps === 1 ? "1 step" : `${decision.planSteps} steps`);
  if (decision.planFiles != null && decision.planFiles > 0) parts.push(decision.planFiles === 1 ? "1 file" : `${decision.planFiles} files`);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** Read a server refusal from the HTML workspace response returned on 4xx by taskScreen/refuse. */
function extractRefusal(html: string, fallback: string): string {
  const match = /<script type="application\/json" id="standing-orders-workspace-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (match !== null) {
    try {
      const parsed = JSON.parse(match[1]!) as { view?: { kind?: string; body?: unknown; lead?: { key?: string; text?: unknown }[] } };
      const problem = parsed.view?.lead?.find(one => one.key === "problem")?.text;
      if (typeof problem === "string" && problem.trim() !== "") return sentence(problem);
      if (parsed.view?.kind === "notice-page" && typeof parsed.view.body === "string" && parsed.view.body.trim() !== "") {
        return sentence(parsed.view.body);
      }
    } catch { /* fall through to fallback */ }
  }
  return fallback;
}

type PostOutcome = { ok: true } | { ok: false; message: string; stale: boolean };

async function postCardForm(action: string, fields: Record<string, string>, csrf: string, fallbackError: string): Promise<PostOutcome> {
  const body = new URLSearchParams({ csrf, ...fields });
  let response: Response;
  try {
    response = await fetch(action, {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
      body,
      headers: keyed({}),
      signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, message: fallbackError, stale: false };
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400) || response.ok) {
    return { ok: true };
  }
  let text = "";
  try { text = await response.text(); } catch { /* ignore */ }
  return { ok: false, message: extractRefusal(text, fallbackError), stale: response.status === 409 };
}

export function DecisionCard({
  decide,
  controller,
  editing,
  onBackToEdit,
  noteRef,
  onApproved,
}: {
  decide: TaskDecideData;
  controller: ApprovalController;
  /** A plan editor on this page holds unsaved text: the card doesn't show what a yes would sign, so it offers no approve. */
  editing: boolean;
  onBackToEdit: () => void;
  /** Where the one-click approve reads this card's note at press time: it rides the approve post itself, so the server
   * files it in the approval's own transaction, before any builder can claim. */
  noteRef: MutableRefObject<string>;
  /** Told once the approval is kept, so the page keeps this card through the refresh that follows. */
  onApproved?: (() => void) | undefined;
}) {
  const { decision, approve, cancel, planAction, next } = decide;
  const noteId = useId();
  const [note, setNote] = useState("");
  noteRef.current = note.trim();
  const [cardError, setCardError] = useState<string | null>(null);
  // The server refused to take the plan back because the draft changed while the card was open: only a reload helps.
  const [replanStale, setReplanStale] = useState(false);
  const [busyAct, setBusyAct] = useState<"replan" | "decline" | null>(null);
  const [confirmingDecline, setConfirmingDecline] = useState(false);
  // Consent-critical terms (amendments, deviations, costs, risky access) sit openly above Approve; Plan details folds only the routine settings and full plan prose.
  const [detailsOpen, setDetailsOpen] = useState(false);

  const { formRef, csrf, answered, changed, rememberedNow, facts, terms, taskPage, approveNow } = controller;
  // Once this plan is answered, the next one waiting on this person is where the card goes: the deck advances in place.
  const afterwards = next?.href ?? taskPage;
  // Filed with the yes: clear the note only once the approval is kept. A refusal (a note that won't save, a stale form)
  // keeps it on the card to change and approve again.
  const approvedNow = answered?.done === true && answered.words === "Approved.";
  useEffect(() => { if (approvedNow) { setNote(""); onApproved?.(); } }, [approvedNow]);

  const summaryBullets = decision.summary.map(one => one.trim()).filter(Boolean).slice(0, 3);
  const waitingLine = decision.waiting.index > 0 && decision.waiting.total > 0
    ? `${decision.waiting.index} of ${decision.waiting.total} waiting`
    : null;
  const detailsMeta = planDetailsMeta(decision);
  // A refused press approved nothing: the note and the acts stay, so the person can change the note and press again.
  const retry = answered?.refused === true;
  const live = !changed && (answered === null || retry);
  const disabled = busyAct !== null;

  const doReplan = async () => {
    if (busyAct !== null) return;
    setBusyAct("replan");
    setCardError(null);
    setConfirmingDecline(false);
    const trimmed = note.trim();
    const sent = await postCardForm(
      planAction,
      // The draft this card showed: the server refuses when the current draft differs, so the note answers what was read.
      { note: trimmed === "" ? "Plan this differently." : trimmed, digest: approve.fields["digest"] ?? "" },
      csrf,
      "Couldn’t send the plan back. Nothing changed.",
    );
    if (sent.ok) {
      window.location.assign(afterwards);
      return;
    }
    setCardError(sent.message);
    setReplanStale(sent.stale);
    setBusyAct(null);
  };

  const doDecline = async () => {
    if (busyAct !== null || cancel === null) return;
    setBusyAct("decline");
    setCardError(null);
    const trimmed = note.trim();
    const sent = await postCardForm(
      cancel.action,
      { ...cancel.fields, reason: trimmed === "" ? "Declined." : trimmed },
      csrf,
      "Couldn’t decline this task. Nothing changed.",
    );
    if (sent.ok) {
      window.location.assign(afterwards);
      return;
    }
    setCardError(sent.message);
    setConfirmingDecline(false);
    setBusyAct(null);
  };

  const approveRec = decision.recommended === "approve";
  const replanRec = decision.recommended === "replan";

  const statusNode = (
    <div className="so-decide-head">
      <div className="so-decide-top">
        <KChip word="Needs you" tone="needs" />
        {waitingLine !== null && <span className="k-muted k-mono k-num so-decide-waiting" data-decide-waiting="">{waitingLine}</span>}
        {decision.from !== null && decision.from.trim() !== "" && <span className="k-muted so-decide-from">From {decision.from}</span>}
      </div>
      <h2 className="so-decide-question" data-decide-question="">{decision.question}</h2>
    </div>
  );

  const bodyNode = (
    <div className="so-decide-body">
      <div className={cn("so-decide-overview", summaryBullets.length === 0 && "so-decide-overview--risk-only")}>
        {summaryBullets.length > 0 && (
          <ul className="so-decide-summary" data-decide-summary="">
            {summaryBullets.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        )}
        <DecisionRiskChart risk={decision.risk} />
      </div>

      {decision.unusual.length > 0 && (
        <ul className="so-decide-unusual" aria-label="Before you approve" data-decide-unusual="">
          {decision.unusual.map((line, index) => (
            <li key={index}>
              <KIcon name="alert" small />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      )}

      {approve.sheet != null && (
        <PlanConsentTerms sheet={approve.sheet} omitWarnings={decision.unusual} />
      )}

      {live && (
        <div className="k-field so-decide-note">
          <label htmlFor={noteId} className="k-label">Anything to add?</label>
          {/* Named so a native (password) submit of this card's approve form carries the note; the one-click post sends
              it too. Either way the server files it in the approval's own transaction, or refuses the approval. */}
          <KTextarea
            id={noteId}
            name="note"
            rows={2}
            maxLength={TEXT_LIMITS.note}
            placeholder="Optional note"
            value={note}
            disabled={disabled}
            onChange={event => setNote(event.target.value)}
            data-decide-note=""
          />
        </div>
      )}

      {approve.sheet != null && (
        <div className="so-decide-details" data-decide-details="">
          <KDisclose summary="Plan details" open={detailsOpen} onToggle={setDetailsOpen}>
            <div className="so-decide-details-body">
              {detailsMeta !== null && <p className="k-note k-mono so-decide-meta" data-decide-plan-meta="">{detailsMeta}</p>}
              <PlanSheet sheet={approve.sheet} className="so-task-plan" omitConsentTerms />
            </div>
          </KDisclose>
        </div>
      )}
    </div>
  );

  const actsNode = answered !== null && !retry ? (
    answered.done
      ? approvedNow && next !== null ? <KLinkButton variant="primary" href={next.href} label="Next decision" data-decide-next="" /> : null
      : <KButton variant="primary" label="Reload" onClick={() => window.location.reload()} />
  ) : changed || replanStale ? (
    <KButton variant="primary" label="Reload" onClick={() => window.location.reload()} />
  ) : editing ? (
    <KButton label="Back to the edit" onClick={onBackToEdit} data-decide-back-to-edit="" />
  ) : (
    <div className="so-decide-acts" data-decide-acts="">
      <span className="so-decide-act" data-decide-act="approve" data-recommended={approveRec ? "true" : undefined}>
        <KApprove
          kind={approve.kind}
          facts={facts}
          label="Approve and build"
          terms={terms}
          text={decision.question}
          onApprove={approveNow}
        />
        {approveRec && <KChip word="Recommended" dot={false} />}
      </span>
      <span className="so-decide-act" data-decide-act="replan" data-recommended={replanRec ? "true" : undefined}>
        <KButton
          variant="outline"
          label="Plan it differently"
          busy={busyAct === "replan" ? "Sending…" : false}
          disabled={disabled}
          onClick={() => { void doReplan(); }}
          data-decide-replan=""
        />
        {replanRec && <KChip word="Recommended" dot={false} />}
      </span>
      {cancel !== null && (confirmingDecline ? (
        <div className="so-decide-confirm" role="group" aria-label="Confirm decline" data-decide-confirm="">
          <span className="so-decide-confirm-text">Decline this task?</span>
          <KButton
            variant="danger"
            label="Confirm decline"
            busy={busyAct === "decline" ? "Declining…" : false}
            disabled={disabled}
            onClick={() => { void doDecline(); }}
            data-decide-confirm-decline=""
          />
          <KButton
            variant="ghost"
            label="Cancel"
            disabled={disabled}
            onClick={() => setConfirmingDecline(false)}
            data-decide-cancel-decline=""
          />
        </div>
      ) : (
        <KButton
          variant="ghost"
          label="Decline"
          disabled={disabled}
          onClick={() => { setCardError(null); setConfirmingDecline(true); }}
          data-decide-decline=""
        />
      ))}
    </div>
  );

  const termsNode = answered !== null && !retry
    ? answered.words
    : changed
      ? "The plan changed since this page loaded. Reload to see the version you would approve."
      : editing
        ? "You have unsaved changes to the plan. Save them (it then asks for approval again) or cancel the edit to approve this version."
        : terms;

  const errNode = cardError !== null ? cardError : retry ? answered.words : null;

  return (
    <PostForm
      ref={formRef}
      action={approve.action}
      className="k-approve so-decide-card"
      data-decision-card=""
      data-approval-kind={approve.kind}
      data-task-approval=""
      data-approval-fresh={rememberedNow ? "" : undefined}
    >
      {Object.entries(approve.fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <input type="hidden" name="token" value="" />
      <KSlots
        wait={answered === null || !answered.done}
        status={statusNode}
        text=""
        body={bodyNode}
        acts={actsNode}
        terms={termsNode}
        err={errNode}
      />
    </PostForm>
  );
}
