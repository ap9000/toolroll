/** What a card and its signed terms say about where a Lead-drafted workflow's words came from. The Lead reads much that
 * nobody can trace, so every draft carries the same first line. Outside tasks known by record are named after it. */
import type { WorkflowSource } from "./contracts/workflow-draft.js";
import { flowReviewLabel } from "./flows.js";
import type { Store } from "./store.js";
import { linkWords, provedWords, readSnapshot, snapshotOf, type TaskSourceSnapshot } from "./task-source.js";
import { unsafeOnPhone } from "./workflow-secrets.js";

const DRAFTED = "Written by the Lead. It may include text from outside Toolroll.";
/** How many outside tasks one draft names. */
const NAMED = 8;

function shown(source: TaskSourceSnapshot): WorkflowSource {
  const safe = (value: string | null) => value === null || unsafeOnPhone(value) ? null : value;
  return { label: safe(source.label.trim().slice(0, 120)) || "An outside item", verified: source.verified.slice(0, 80),
    external: { id: safe(source.external.id), url: safe(source.external.url) }, receipt: safe(source.receipt) };
}

/** The outside thing a task was filed from, when its record names one. */
function taskOutside(store: Store, taskId: string): WorkflowSource | null {
  const kept = store.taskSourceOf(taskId), snapshot = kept && readSnapshot(kept.sourceJson);
  return snapshot && snapshot.verified !== "roadmap:person" ? shown(snapshot) : null;
}

/** The outside thing a running job was started from. */
export function jobOutside(store: Store, card: number): WorkflowSource | null {
  const snapshot = snapshotOf(store.getFlowCard(card)?.source ?? null);
  return snapshot && shown(snapshot);
}

/** A task a message clearly points at: its link, its id after "task" or "#", or its id alone in backticks. Any other word can match
 * an id by chance. */
const MENTION = /(?:\/t\/|#|\btask\s+)([A-Za-z0-9][A-Za-z0-9._-]{0,63})|`([A-Za-z0-9][A-Za-z0-9._-]{0,63})`/gi;

/** The outside things behind the tasks a chat is about, those the person's message points at, and what a draft replaces. */
export function knownOutside(store: Store, repos: readonly string[], about: readonly string[], message: string, before: readonly (WorkflowSource | null)[]): WorkflowSource[] {
  const named = [...message.matchAll(MENTION)].map(found => (found[1] ?? found[2])!.replace(/[._-]+$/, ""));
  const tasks = [...new Set([...about, ...named])].filter(id => repos.includes(store.lookupRef(id)?.repo ?? ""));
  return outsideOf(...before, ...tasks.map(id => taskOutside(store, id)));
}

/** These, each once and in order, up to what one draft names. */
export function outsideOf(...found: readonly (WorkflowSource | readonly WorkflowSource[] | null | undefined)[]): WorkflowSource[] {
  return [...new Map(found.flatMap(one => one ?? []).map(one => [JSON.stringify(shown(one)), shown(one)] as const)).values()].slice(0, NAMED);
}

export function outsideLines(sources: readonly WorkflowSource[] = []): string[] {
  return [DRAFTED, ...sources.map(({ label, verified, external, receipt }) =>
    `From ${flowReviewLabel(label)} (${provedWords({ label, verified, external, receipt })})${external.url ? " · " + linkWords(external.url) : ""}.`)];
}
