/** A task's read-only facts as every view shows them: a fact's parts, the vitals strip under a title, the Details
 * drawer's groups and a sentence whose `backticked` parts are commands. Their own module, so the Work screen draws them
 * without the task page (its own chunk, lazy-views.tsx "task"). */
import type { ReactNode } from "react";
import type { BrowserTaskDetailGroup, BrowserTaskFact, BrowserTaskView } from "../../browser-workspace.js";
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

/** Highest-signal provenance facts surfaced above the fold (Graphite/Linear pattern): Agent, Base, PR, Blockers, Usage.
 * Purely read-only; full grouped facts stay in the Details drawer. */
function taskVitalsOf(details: readonly BrowserTaskDetailGroup[] | undefined): { label: string; fact: BrowserTaskFact }[] {
  if (!details || details.length === 0) return [];
  const byGroup = (title: string) => details.find(one => one.title === title)?.facts ?? [];
  const find = (title: string, label: string) => byGroup(title).find(one => one.label === label);
  const vitals: { label: string; fact: BrowserTaskFact }[] = [];
  const agent = find("Work", "Agent");
  if (agent !== undefined) vitals.push({ label: "Agent", fact: agent });
  const reviewer = find("Work", "Reviewer");
  if (reviewer !== undefined) vitals.push({ label: "Reviewer", fact: reviewer });
  const base = find("Work", "Base");
  if (base !== undefined) vitals.push({ label: "Base", fact: base });
  const pr = find("Links", "Pull request");
  if (pr !== undefined) vitals.push({ label: "Pull request", fact: pr });
  const blocked = find("Links", "Blocked by");
  if (blocked !== undefined) vitals.push({ label: "Blocked by", fact: blocked });
  const usage = find("About", "Usage, this attempt") ?? find("About", "Usage, all attempts");
  if (usage !== undefined) vitals.push({ label: "Usage", fact: usage });
  return vitals;
}

/** Compact inline provenance strip under the task title: eliminates opening Details or scrolling for agent/base/PR/cost. */
export function TaskVitals({ details, extra, className, dataAttr = "data-task-vitals" }: { details: readonly BrowserTaskDetailGroup[] | undefined; extra?: readonly { label: string; value: ReactNode }[]; className?: string; dataAttr?: "data-task-vitals" | "data-work-vitals" }) {
  const vitals = taskVitalsOf(details);
  const extras = extra ?? [];
  if (vitals.length === 0 && extras.length === 0) return null;
  return <dl className={cn("so-task-vitals", className)} {...(dataAttr === "data-task-vitals" ? { "data-task-vitals": "" } : { "data-work-vitals": "" })}>
    {vitals.map(one => <div key={one.label} className="so-task-vital" data-vital={one.label.toLowerCase().replace(/\s+/g, "-")}>
      <dt>{one.label}</dt>
      <dd><FactValue fact={one.fact} /></dd>
    </div>)}
    {extras.map(one => <div key={one.label} className="so-task-vital" data-vital={one.label.toLowerCase().replace(/\s+/g, "-")}>
      <dt>{one.label}</dt>
      <dd>{one.value}</dd>
    </div>)}
  </dl>;
}

/** The Details drawer: the task's properties grouped Work, Links, Review and About. Read-only facts: every form lives
 * in a tab (docs/plans/one-page-task-and-agent.md). */
export function TaskDetails({ view }: { view: BrowserTaskView }) {
  const groups: BrowserTaskDetailGroup[] = (view.details ?? []).filter(group => group.facts.length > 0);
  return <div className="k-sec" data-task-details>
    {groups.map(group => <section key={group.title} className="k-sec" aria-label={group.title} data-detail-group={group.title}>
      <h3>{group.title}</h3>
      <KFacts rows={group.facts.map(fact => [fact.label, <span key={fact.label} data-detail-fact={fact.label}><FactValue fact={fact} /></span>] as const)} />
    </section>)}
  </div>;
}

/** A sentence whose `backticked` parts are commands to type (a sign-in's `claude auth login`): those parts as code.
 * The Work screen's rows and panel use it too, so a command never shows its backticks. */
export function WithCode({ text }: { text: string }) {
  const parts = text.split(/`([^`\n]+)`/);
  return <>{parts.map((part, index) => index % 2 === 1 ? <code key={index} className="k-mono">{part}</code> : part === "" ? null : <span key={index}>{part}</span>)}</>;
}
