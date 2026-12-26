/** A task's read-only facts as every view shows them: a fact's parts, the vitals strip under a title, the Details
 * drawer's groups and a sentence whose `backticked` parts are commands. Their own module, so the Work screen draws them
 * without the task page (its own chunk, lazy-views.tsx "task"). */
import type { LinkedWords as Words } from "../../for-you.js";
import type { ReactNode } from "react";
import type { BrowserTaskDetailGroup, BrowserTaskFact, BrowserTaskView } from "../../browser-workspace.js";
import type { StatusDetail } from "../../task-status.js";
import { KFacts } from "../ui/kit/index.js";
import { cn } from "../ui/kit/utils.js";
import { threadWhen, whenTitle } from "./when.js";

function FactValue({ fact }: { fact: BrowserTaskFact }) {
  return <>{fact.parts.map((part, index) => typeof part === "string"
    ? <span key={index}>{part}</span>
    : "at" in part
      ? <time key={index} dateTime={part.at} title={whenTitle(part.at)} className="k-num">{threadWhen(part.at)}</time>
    : "seal" in part
      ? <code key={index} className="k-mono">{part.seal}</code>
      : <a key={index} href={part.href}>{part.label}</a>)}</>;
}

/** Empty publication and intact files belong in Details. A closed PR or missing file still matters. */
export function routineDetail(one: StatusDetail): boolean {
  return one.key === "evidence" && one.mark === "ok" || one.key === "pull-request" && one.mark === "none" && one.text === "None";
}

/** Show only the details marked by the task read. The result may already show the pull request. */
export function TaskVitals({ details, hasPr = false, extra, className, dataAttr = "data-task-vitals" }: { details: readonly BrowserTaskDetailGroup[] | undefined; hasPr?: boolean; extra?: readonly { label: string; value: ReactNode }[]; className?: string; dataAttr?: "data-task-vitals" | "data-work-vitals" }) {
  const vitals = (details ?? []).flatMap(group => group.facts.flatMap(fact =>
    fact.vital == null || (hasPr && fact.vital === "Pull request") ? [] : [{ label: fact.vital, value: <FactValue fact={fact} /> }]));
  const extras = extra ?? [];
  if (vitals.length === 0 && extras.length === 0) return null;
  return <dl className={cn("so-task-vitals", className)} {...(dataAttr === "data-task-vitals" ? { "data-task-vitals": "" } : { "data-work-vitals": "" })}>
    {[...vitals, ...extras].map(one => <div key={one.label} className="so-task-vital" data-vital={one.label.toLowerCase().replace(/\s+/g, "-")}>
      <dt>{one.label}</dt>
      <dd>{one.value}</dd>
    </div>)}
  </dl>;
}

/** The Details drawer: the task's properties grouped Work, Links, Review and About. Read-only facts: every form lives
 * in a tab (docs/plans/one-page-task-and-agent.md). */
export function TaskDetails({ view }: { view: BrowserTaskView }) {
  const groups: BrowserTaskDetailGroup[] = (view.details ?? []).filter(group => group.facts.length > 0);
  const routine = view.status?.status.details.filter(routineDetail) ?? [];
  return <div className="k-sec" data-task-details>
    {routine.length > 0 && <KFacts rows={routine.map(one => [one.label, one.text] as const)} />}
    {groups.map(group => <section key={group.title} className="k-sec" aria-label={group.title} data-detail-group={group.title}>
      <h3>{group.title}</h3>
      <KFacts rows={group.facts.map(fact => [fact.label, <span key={fact.label} data-detail-fact={fact.label}><FactValue fact={fact} /></span>] as const)} />
    </section>)}
  </div>;
}

/** A sentence whose names are links ("Waits for Service listings"), usable in a row that is itself a link's target. */
export const LinkedWords = ({ words }: { words: Words }) => <span className="so-waits">
  {words.map((one, index) => one.href ? <a key={index} className="k-link" href={one.href}>{one.text}</a> : one.text)}
</span>;

/** A sentence whose `backticked` parts are commands to type (a sign-in's `claude auth login`): those parts as code.
 * The Work screen's rows and panel use it too, so a command never shows its backticks. */
export function WithCode({ text }: { text: string }) {
  const parts = text.split(/`([^`\n]+)`/);
  return <>{parts.map((part, index) => index % 2 === 1 ? <code key={index} className="k-mono">{part}</code> : part === "" ? null : <span key={index}>{part}</span>)}</>;
}
