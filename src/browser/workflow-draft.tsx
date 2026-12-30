/** A workflow the Lead drafted, read and laid out as on the iPhone and Mac (WorkflowProposalCard.swift). */
import type { WorkflowDraft } from "../contracts/workflow-draft.js";
import type { KitIcon } from "../design/kit.js";
import type { WorkflowReview } from "../workflow-start.js";
import { ProviderMark } from "./components/provider-mark.js";
import { KDisclose, KIcon } from "./ui/kit/index.js";

type Card = NonNullable<WorkflowReview["workflowDraft"]>;
export type DraftReview = WorkflowReview & { drawing?: WorkflowDraft };
type Step = { id: string; title: string; kind: string; change?: string; uncappedAgents?: string[] };
type Page = { ok: true; data: WorkflowReview } | { ok: false };
export class Changed extends Error { constructor() { super("This draft changed while it was opening. Review it again."); } }

/** Reads a review to its end. Its terms come in pages, and only the last one can be approved, so nothing is shown before
 * every page is here and belongs to the same draft. */
export async function wholeReview(first: WorkflowReview, more: (cursor: { page: number; key: string }) => Promise<Page>): Promise<DraftReview | null> {
  if (first.source === undefined) return first;
  const lines: string[] = [];
  let page = first, source = "";
  for (let index = 1; ; index++) {
    if (page.digest !== first.digest || page.stamp !== first.stamp || page.source === undefined) throw new Changed();
    lines.push(...page.lines);
    source += page.source;
    if (!page.next) break;
    if (index > 128 || page.next.page !== index || page.nonce) throw new Changed();
    const reply = await more(page.next);
    if (!reply.ok) return null;
    page = reply.data;
  }
  return { ...page, ...(first.workflowDraft && { workflowDraft: first.workflowDraft }), lines, drawing: JSON.parse(source) as WorkflowDraft };
}

const PLAN = { dynamic: "Drafted workflow", preset: "Preset" }, CHAT = { crew: "Crew chat", isolated: "Separate work" };
const SIGNALS: Record<string, string> = { "shared-files": "Shared files", "unclear-scope": "Unclear scope", list: "A list to divide among agents" };
const MARKS: Record<string, KitIcon> = { removed: "x", approval: "people", choose: "people", report: "file" };
const agentName = (agent: string) => ({ openrouter: "OpenRouter", opencode: "OpenCode" })[agent] ?? agent.charAt(0).toUpperCase() + agent.slice(1);
const dollars = (micro: number | null) => micro === null ? "Cost unknown" : micro > 0 && micro < 10_000 ? "Under $0.01"
  : (micro / 1e6).toLocaleString("en-US", { style: "currency", currency: "USD" });

/** The setup and who it came from. A choice the Lead made for itself is named without a source. */
function setupLine(card: Card): string {
  const from = (by: string) => by === "person" ? ", your choice" : by === "project" ? ", project default" : "";
  const plan = PLAN[card.planning], chat = CHAT[card.communication], shared = from(card.planningBy);
  const parts = card.planningBy === card.communicationBy && shared ? [`${plan} and ${chat.toLowerCase()}${shared}`]
    : [chat + from(card.communicationBy), ...(shared ? [plan + shared] : card.planning === "preset" && card.planningBy === "lead" ? [plan] : [])];
  if (card.planningBy === "workflow" || card.communicationBy === "workflow") parts.push("From " + (card.setupFrom ?? card.requested?.from ?? "saved workflow"));
  return parts.join(" · ");
}

function Steps({ card, drawing }: { card: Card; drawing: WorkflowDraft | undefined }) {
  const removed = ("removed" in card ? card.removed ?? [] : []).map((title, i): Step => ({ id: "removed-" + i, title, kind: "removed", change: "removed" }));
  const steps: Step[] = [...card.steps.slice(0, -1), ...removed, ...card.steps.slice(-1)];
  return <ol className="wf-timeline">{steps.map(step => {
    const drawn = drawing?.steps.find(one => one.id === step.id);
    const jobs = !drawn ? [] : "jobs" in drawn ? drawn.jobs : "job" in drawn ? [drawn.job] : "agent" in drawn ? [drawn] : [];
    const { change } = step;
    const apart = card.communication === "crew" && jobs.length > 0 && !(drawn && "crew" in drawn && (drawn.crew?.post || drawn.crew?.read));
    return <li key={step.id}>
      <span className="wf-mark" aria-hidden="true">{jobs[0] ? <ProviderMark provider={jobs[0].agent} size={14} /> : <KIcon name={MARKS[step.kind] ?? "flows"} small />}</span>
      <div>
        <div className="wf-step"><span>{step.title}</span>{change && <span className="wf-secondary">{change.charAt(0).toUpperCase() + change.slice(1)}</span>}</div>
        {(step.kind === "approval" || step.kind === "choose") && <div className="wf-secondary">You decide</div>}
        {drawn?.kind === "repeat" && <div className="wf-secondary">Repeats until {drawn.until}</div>}
        {jobs.map((job, i) => <div key={i} className="wf-secondary">{agentName(job.agent)} · {job.model}</div>)}
        {apart && <div className="wf-secondary">Works separately</div>}
        {step.uncappedAgents && <div>No spending limit for {step.uncappedAgents.map(agentName).join(", ")}</div>}
      </div>
    </li>;
  })}</ol>;
}

function Price({ card, cap }: { card: Card; cap: number | undefined }) {
  const { minMicrousd: min, maxMicrousd: max } = card.costRange, change = "change" in card ? card.change : undefined;
  const known = change ? change.estimateMicrousd !== null : min > 0 && !(card.steps as Step[]).some(step => step.uncappedAgents);
  return <div className="wf-price">
    <span><strong>{change ? dollars(change.estimateMicrousd) : known ? `${dollars(min)}–${dollars(max)}` : dollars(null)}</strong>{known && <span className="wf-secondary"> estimated</span>}</span>
    {!change && <span className="wf-secondary">Stops at {dollars(cap ?? max)}</span>}
  </div>;
}

export function DraftBody({ review, card }: { review: DraftReview; card: Card }) {
  const change = "change" in card ? card.change : undefined, replan = card.kind === "replan";
  const setup = (one: { planning: "preset" | "dynamic"; communication: "crew" | "isolated" }) => `${PLAN[one.planning]} · ${CHAT[one.communication]}`;
  return <>
    <div>
      <h3 tabIndex={-1}>{change ? change.button + " crew chat?" : replan ? "Change the plan?" : review.title}</h3>
      <div className="wf-secondary">{card.kind === "draft" ? setupLine(card) : (replan ? "Work already started stays. " : "") + "Nothing changes until you approve."}</div>
    </div>
    {!change && <Steps card={card} drawing={review.drawing} />}
    <Price card={card} cap={review.drawing?.caps.spendMicrousd} />
    <div className="wf-why">
      <p>{card.reason}</p>
      {card.outside.map((line, i) => <p key={i} data-outside="">{line}</p>)}
    </div>
    {(card.kind !== "draft" || card.signals.length > 0 || card.alternatives.length > 0) && <KDisclose summary="Why and other options">
      {card.kind !== "draft" && <div>{review.title}<div className="wf-secondary">{setupLine(card)}</div></div>}
      {card.signals.length > 0 && <div><h4>Based on</h4>{card.signals.map(one => <div key={one}>{SIGNALS[one] ?? "Other task details"}</div>)}</div>}
      {card.alternatives.length > 0 && <div><h4>Other options</h4>{card.alternatives.map((one, i) => <div key={i} className="wf-price"><span>{setup(one)}</span><span className="wf-secondary">{dollars(one.estimateMicrousd)}</span></div>)}</div>}
    </KDisclose>}
    <section className="wf-terms">
      <h4>Exact steps and limits</h4>
      <div>Project: {review.project}</div>
      {review.lines.map((line, i) => <div key={i}>{line}</div>)}
    </section>
  </>;
}
