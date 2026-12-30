/**
 * Whose words a recipe holds, from the preview it was made on to every task it files. A preview's row keeps its source: a
 * starter, a saved recipe, a task copy, an import, and whether an agent had a hand in it. Every road reads it here.
 */
import { decidingAuthority } from "./flow-approved.js";
import type { FlowCardRow, Store } from "./store.js";
import { writtenBy, outsideSourceOf, readSnapshot, stricterSource, unnamedSource, type KeptSource, type TaskSourceSnapshot } from "./task-source.js";

/** Before the kept source of a preview an agent made, saved or started. No source a form can post has a colon. A row kept
 * before this says nothing about it and stays its person's: only the console and the apps, signed in, could make one. */
const AGENT = "agent:";
/** Whether an agent or a remote session is acting. A caller that knows better (a console request with a machine's token) says so. */
export const agentActing = () => decidingAuthority() !== "person";
export const madeBy = (source: string, agent: boolean) => agent && !source.startsWith(AGENT) ? AGENT + source : source;
/** A kept source as a form names it. */
export const postedSource = (kept: string) => kept.replace(AGENT, "");
export const keptSource = (store: Store, token: string) => String(store.handle.prepare("SELECT source FROM workflow_preview WHERE token=?").get(token)!.source);
export const keepAgent = (store: Store, token: string) => store.handle.prepare("UPDATE workflow_preview SET source=? WHERE token=?").run(madeBy(keptSource(store, token), true), token);

/** What a copy of this task starts from: its words are the copier's own only when the task's are. */
export function copySource(store: Store, task: string): "own-copy" | "task-copy" {
  return writtenBy(store, task) === "person" ? "own-copy" : "task-copy";
}

/** Where a preview's words came from when they aren't its writer's own, through every save since, or null when they are.
 * `task-copy` and `imported` are the start form's sources for them (server/flows.ts); a saved recipe's is its preview's. */
export function outsideRecipe(store: Store, repo: string, source: string): KeptSource | null {
  for (let saves = 0; saves < 20; saves++) {
    if (source.startsWith(AGENT)) return unnamedSource("agent");
    if (source === "imported") return unnamedSource("import");
    if (source === "task-copy") return unnamedSource("copy");
    if (!/^[0-9a-f]{24}$/.test(source)) return null;
    const from = store.handle.prepare("SELECT source FROM workflow_preview WHERE repo=? AND saved_id=? LIMIT 1").get(repo, source);
    if (from === undefined) break;
    source = String(from.source);
  }
  return unnamedSource("copy");
}

/** The same for a workflow: an agent or a remote session drew or changed it, it came from a file, or a recipe made it. Its steps hold those words, so every task it files does too, whoever adds the
 * card. A schedule a person approved still runs. */
export function workflowSourceOf(store: Store, flow: { id: number; repo: string }): TaskSourceSnapshot | null {
  const words = store.flowWords(flow.id);
  if (words !== "own") return readSnapshot(unnamedSource(words).sourceJson);
  const from = store.handle.prepare("SELECT source FROM workflow_preview WHERE repo=? AND flow_id=? LIMIT 1").get(flow.repo, flow.id);
  const kept = from === undefined ? null : outsideRecipe(store, flow.repo, String(from.source));
  return kept === null ? null : readSnapshot(kept.sourceJson);
}

/** Where the words of the work a card makes came from: the card's and its workflow's, or null when all of them are a person's
 * own. Every task and card a workflow makes asks here, so the two are always weighed the same way. */
export function workSourceOf(store: Store, flow: { id: number; repo: string }, card: FlowCardRow): TaskSourceSnapshot | null {
  return stricterSource(outsideSourceOf(store, card), workflowSourceOf(store, flow));
}

/** Where edited words came from: the stricter of what the form says and what the preview its editor was opened on keeps ("" for
 * none). A page that names no preview, or one this person can't read any more, isn't taken as theirs. */
export function editedSource(store: Store, actor: string, repo: string, posted: { preview: string | null; source: string }, now: Date): { source: string; agent: boolean } {
  if (posted.preview === "") return { source: posted.source, agent: false };
  const from = posted.preview === null ? undefined
    : store.handle.prepare("SELECT source FROM workflow_preview WHERE token=? AND actor=? AND repo=? AND expires_at>?").get(posted.preview, actor, repo, now.toISOString());
  const kept = from === undefined ? AGENT + posted.source : String(from.source);
  return { source: outsideRecipe(store, repo, posted.source) !== null ? posted.source : postedSource(kept), agent: kept.startsWith(AGENT) };
}
