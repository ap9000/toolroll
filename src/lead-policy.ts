import { sharedActionNeedsReview, sharedActionPayload } from "./chat-actions.js";
import { effectiveChatApproval } from "./chat-approval.js";
import { taskNeedsLive } from "./companion/phone-policy.js";
import { isThePersons } from "./lead-answer.js";
import { quotedOrPasted } from "./lead-heard.js";
import { leadTaskIdentifier, leadViewContextFor } from "./lead-tools.js";
import { leadFor, leadMay, matchesProductAddress, personSentence, taskAgent, waitsForPerson, workPaused } from "./lead-may.js";
import type { VerifiedApprover } from "./principal.js";
import type { LeadProposalKind, Store } from "./store.js";

type Payload = Record<string, unknown>;
type Tool = "tell_agent" | "answer_question" | "try_again" | "send_back" | "pause" | "resume" | "stop" | "local";
type Action = { task: string; tool: Tool; note?: string };
type Route = { path: "card" } | Action & ({ path: "now" } | { path: "step"; agent: string | null; only: boolean });
export type LeadRequest = { words: string | null; read: boolean; local: boolean; thread?: number; build?: boolean };
const card = { path: "card" } as const;

export function sameMessage(store: Store, thread: number, turn: number, words: string | null): boolean {
  const messages = store.handle.prepare("SELECT text FROM lead_message WHERE thread=? AND turn=? AND role='operator' LIMIT 2").all(thread, turn);
  return words !== null && messages.length === 1 && messages[0]!["text"] === words;
}

function targetOf(kind: LeadProposalKind, payload: Payload) {
  if (kind === "action") {
    const action = sharedActionPayload(payload);
    if (!action || !["task_archive", "task_restore"].includes(action.operation) || !action.repo || sharedActionNeedsReview(action)) return null;
    const task = action.request["task"];
    return typeof task === "string" && task ? { task, op: action.operation, repo: action.repo } : null;
  }
  const notes = payload["notes"];
  if (notes != null && (!Array.isArray(notes) || notes.length) || payload["path"] != null || payload["line"] != null || payload["image"] != null) return null;
  const task = payload["task"];
  if (!task || typeof task !== "string") return null;
  const op = payload["operation"];
  if (kind === "task_action" && (op === "stop" || op === "retry" || op === "run_checks" || op === "run_full_checks")) return { task, op };
  if (kind === "review" && op === "revise" && payload["approveNow"] !== true) return { task, op };
  if (kind === "steer") {
    const mode = payload["mode"];
    if (mode === "pause" || mode === "resume") return { task, op: mode };
    if (mode === undefined && typeof payload["note"] === "string") return { task, op: "tell" };
  }
  return kind === "hold" || kind === "next" || kind === "reserve" ? { task, op: kind } : null;
}

export const isSafeInstantLocalProposal = (kind: LeadProposalKind, payload: Payload) => targetOf(kind, payload) !== null;

function ordinary(store: Store, who: VerifiedApprover, task: string, repo: string, op: string, now: Date) {
  const ref = store.lookupRef(task);
  if (!ref || ref.repo !== repo || taskNeedsLive(store, task, repo) || waitsForPerson(store, task, ref.id)) return false;
  const retry = op === "retry" ? store.handle.prepare("SELECT i.id FROM incident i JOIN run r ON r.id=i.run WHERE r.task_ref=? AND i.resolved_at IS NULL ORDER BY i.id DESC LIMIT 1").get(ref.id) : undefined;
  return !workPaused(store, ref.id, now, retry && Number(retry["id"]), op === "resume" ? String(leadFor(who.name)) : undefined);
}

const plain = (words: string) => words.trim().toLowerCase().replace(/^please\s+/, "").replace(/[.!]+$/, "").replace(/\s+/g, " ");
const named = (task: string, name: string) => [task, "the " + task, task + " task", "the " + task + " task", "task " + task].includes(name);

export function aboutTask(store: Store, thread: number | undefined, task: string) {
  const scope = thread === undefined ? null : store.getLeadThread(thread)?.scope;
  if (scope?.kind !== "task") return false;
  if (scope.key === task) return true;
  const family = store.taskFamilyOf(task, null, false);
  return !!family && !family.problem && family.current.id === task && scope.key === family.root.id;
}

/** Decide against the actual execution and the person's message, both when routing and at the write. */
export function leadRoute(store: Store, who: VerifiedApprover, kind: LeadProposalKind, payload: Payload, request: LeadRequest, now: Date): Route {
  const target = targetOf(kind, payload);
  if (!target || request.build || store.isDemo()) return card;
  const { task, op } = target, repo = store.lookupRef(task)?.repo;
  if (!repo || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo) || !effectiveChatApproval(store, repo, who.name).ok
    || target.repo !== undefined && target.repo !== repo || payload["repo"] !== undefined && payload["repo"] !== repo) return card;
  const family = store.taskFamilyOf(task, who.repos, false);
  if (!family || family.problem || family.current.id !== task || !ordinary(store, who, task, repo, op, now)
    || kind === "action" && family.versions.some(one => !ordinary(store, who, one.id, repo, op, now))) return card;
  const { read, local, words: message } = request;
  if (!message || quotedOrPasted(message)) return card;
  const words = plain(message), id = task.toLowerCase();
  const addressedAgent = op === "tell" ? taskAgent(store, task, who.repos, now) : null;
  const step = (tool: Tool, fixed = false, note?: string): Route => {
    const recipient = addressedAgent ?? taskAgent(store, task, who.repos, now);
    if (!matchesProductAddress(message, recipient) || leadTaskIdentifier(store, leadViewContextFor(store, who), task) !== task) return card;
    const action = { task, tool, ...(note && { note }) };
    return fixed && read === false ? { path: "now", ...action } : { path: "step", ...action, agent: recipient.agent, only: recipient.only };
  };
  if (addressedAgent) {
    const may = leadMay(store, who.name, who.repos, task, now);
    if (!may.ok) return card;
    const question = payload["question"], addressed = personSentence(store, message, task, addressedAgent, may.questions.length > 0);
    if (question !== undefined) {
      const [q] = may.questions;
      if (!local || !addressed || !q || may.questions.length !== 1 || q.id !== question || isThePersons(q.question, q.key)) return card;
      const answer = addressed.match(/^(?:in reply to your question|my answer|answer)\s*:\s*(.+)$/i)?.[1];
      if (answer) return step("answer_question", false, answer);
    }
    return step("tell_agent", !!addressed, addressed ?? message);
  }
  if (op === "retry") return step("try_again");
  if (!local) return card;
  if (op === "revise") {
    const fixed = words === "send " + id + " back" || aboutTask(store, request.thread, task) && ["send this back", "send it back", "send this result back"].includes(words);
    return step("send_back", fixed, message);
  }
  if (op === "stop" || op === "pause" || op === "resume") {
    const name = words.startsWith(op + " ") ? words.slice(op.length + 1) : op === "resume" ? words.match(/^carry on (?:with )?(.+)$/)?.[1] : null;
    return step(op, !!name && named(id, name));
  }
  if (read !== false) return card;
  const exact = { hold: "hold " + id, next: "prioritize " + id, reserve: "reserve " + id + " for " + String(payload["worker"]).toLowerCase(),
    run_checks: "run checks " + id, run_full_checks: "run full checks " + id, task_archive: "archive " + id, task_restore: "restore " + id };
  return Object.hasOwn(exact, op) && words === exact[op as keyof typeof exact] ? { path: "now", task, tool: "local" } : card;
}
