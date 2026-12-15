/**
 * Earlier Lead conversations (New conversation): a person's own closed personal threads
 * whose words were kept. Each lists, and opens read only, only while its place is still theirs to see: the lead
 * conversation always; a project's while the project is managed here, visible, and in the account's (and a limited
 * token's) projects; a task's while its project is. Reads Toolroll's records only.
 */
import { projectAccessAllows } from "../project-access.js";
import { admitsHistory, personalHistory } from "../principal.js";
import { projectName } from "../project.js";
import type { LeadThread, Store } from "../store.js";

export type PastConversation = {
  id: number; title: string; at: string; endedAt: string;
  kind: "lead" | "project" | "task";
  /** The project's name or the task's title; null for the lead conversation. */
  place: string | null;
  /** The project path or task id the conversation belongs to; null for the lead conversation. */
  scopeKey: string | null;
};

export type PastConversationDeps = { visible: (repo: string) => boolean; managedRepos: () => readonly string[] };

/** Where a thread belongs, in words, or false when this person may not see it now. */
function placeOf(store: Store, deps: PastConversationDeps, approver: string, thread: LeadThread, limitedTo: readonly string[] | null): string | null | false {
  const account = store.accountOf(approver);
  if (account === null || account.revokedAt !== null) return false;
  const allows = (repo: string): boolean => projectAccessAllows(account.projects, repo) && (limitedTo === null || limitedTo.includes(repo))
    && deps.managedRepos().includes(repo) && deps.visible(repo);
  if (!admitsHistory(personalHistory(account.generation, account.projects === null && limitedTo === null ? null : deps.managedRepos().filter(allows)), thread.ceilingDigest)) return false;
  if (thread.scope.kind === "lead") return null;
  if (thread.scope.kind === "project") return allows(thread.scope.key) ? projectName(thread.scope.key) : false;
  const ref = store.lookupRef(thread.scope.key), task = store.getTask(thread.scope.key);
  return ref !== null && ref.repo !== null && task !== null && allows(ref.repo) ? task.title : false;
}

/** This person's earlier conversations they may still see, newest first. */
export function pastConversations(store: Store, deps: PastConversationDeps, approver: string, limitedTo: readonly string[] | null = null, limit = 10): PastConversation[] {
  const out: PastConversation[] = [];
  for (const thread of store.pastLeadThreads(approver, limit * 3)) {
    const place = placeOf(store, deps, approver, thread, limitedTo);
    if (place === false) continue;
    out.push({ id: thread.id, title: thread.title, at: thread.lastMessageAt, endedAt: thread.closedAt ?? thread.lastMessageAt, kind: thread.scope.kind,
      place, scopeKey: thread.scope.kind === "lead" ? null : thread.scope.key });
    if (out.length >= limit) break;
  }
  return out;
}

/** One earlier conversation of this person's, if they may see it now; null otherwise (never says why). */
export function pastConversation(store: Store, deps: PastConversationDeps, approver: string, id: number, limitedTo: readonly string[] | null = null): { thread: LeadThread; place: string | null } | null {
  const thread = store.pastLeadThreadFor(approver, id);
  if (thread === null) return null;
  const place = placeOf(store, deps, approver, thread, limitedTo);
  return place === false ? null : { thread, place };
}

/** `?past=` as a thread id, or null when it is none. */
export function pastIdOf(raw: string | null): number | null {
  return raw !== null && /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : null;
}
