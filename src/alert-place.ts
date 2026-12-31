import type { Notification, Store } from "./store.js";
import { readNotification } from "./notification-rows.js";

export const ALERT_PLACES = {
  "flow-decision": "workflow",
  "flow-card": "workflow",
  "project-unreadable": "projects",
  "git-incident": "project",
  "sync-failed": "sync",
  "github-nightly-failed": "board",
  "agent-check-failed": "checkAgent",
  "auth-expired": "providers",
  "auth-restored": "providers",
  routing: "models",
  "tool-sign-in": "integrations",
  "api-token-expiry": "sessions",
  "backup-failed": "backups",
  "protected-storage": "storage",
  "security-release": "updates",
  "harness-problem": "system",
  "lead-ask": "lead",
  "lead-update": "lead",
  "turn-finished": "lead",
  "budget-alert": "spend",
} as const;

type Place = typeof ALERT_PLACES[keyof typeof ALERT_PLACES];
export type AlertKind = keyof typeof ALERT_PLACES | "direct-chat-step" | "direct-chat-finished" | "direct-chat-failed";
export function alertPlace(kind: string): Place | null {
  return Object.hasOwn(ALERT_PLACES, kind) ? ALERT_PLACES[kind as keyof typeof ALERT_PLACES] : null;
}

type Audience = {
  store: Store;
  visible: (repo: string | null) => boolean;
  managedRepos: () => readonly string[];
  blockedProjectVisible?: (repo: string) => boolean;
  options: { configDir?: string };
};
type Target = { id: number; place: Place; flow?: number; card?: number };
type Landing = { target: Target; href: string; project: string | null };

function landing(runtime: Audience, name: string, row: Notification): Landing | null {
  const { store } = runtime;
  const { project, recipient, id, kind, link } = row;
  const place = alertPlace(kind);
  if (!place || row.taskRef !== null || row.resolvedAt !== null || (row.pushClass === null && kind !== "turn-finished")
    || (recipient !== null && recipient !== name) || (project === null ? row.scope !== "installation" : row.scope !== "project")
    || !store.accountCanAccess(name, project) || !store.pingAllowed(row, name)) return null;
  const visible = place === "projects" && project && runtime.blockedProjectVisible
    ? runtime.blockedProjectVisible(project) : runtime.visible(project);
  if (!visible) return null;

  const target: Target = { id, place };
  const open = (href: string): Landing => ({ target, href, project });
  const operator = store.isInstanceOperator(name);
  const scoped = store.accountOf(name)?.projects !== null;
  switch (place) {
    case "workflow": {
      if (!project || !runtime.managedRepos().includes(project)) return null;
      const match = /^\/flows\/([1-9]\d{0,14})(?:\?card=([1-9]\d{0,14}))?$/.exec(link ?? "");
      // A choice after a build can link to the result. The saved visit identifies the card to decide.
      const visit = /^flow-(choose|decide):([1-9]\d{0,14}):(\d{1,10})(?::ask:.+)?$/.exec(row.dedupeKey);
      const cardId = match?.[2] ?? (visit?.[1] === "choose" ? visit[2] : undefined);
      const card = cardId ? store.getFlowCard(Number(cardId)) : null;
      if (cardId && !card) return null;
      if (visit && (card?.id !== Number(visit[2]) || card.entry !== Number(visit[3]))) return null;
      const flow = match ? store.getFlow(Number(match[1])) : card && store.getFlow(card.flow);
      if (!flow || flow.state !== "active" || flow.repo !== project || (card && card.flow !== flow.id)) return null;
      if (!card && kind === "flow-decision") return null;
      target.flow = flow.id;
      if (card) target.card = card.id;
      return open(`/flows/${flow.id}${card ? "?card=" + card.id : ""}`);
    }
    case "projects": return open("/projects");
    case "project": return open(project ? "/projects" : "/agents");
    case "sync": return open(scoped ? "/projects" : "/agents#models");
    case "board": return open("/tasks?view=board");
    case "checkAgent": return open("/settings/agents#check-agent");
    case "providers": return open("/settings/agents#providers");
    case "models": return open(!scoped && project && runtime.managedRepos().includes(project)
      ? `/settings/models?scope=${encodeURIComponent(project)}#models-suggested` : "/settings/agents");
    case "integrations": return open(operator && runtime.options.configDir ? "/settings/integrations" : "/settings/projects");
    case "sessions": return open(scoped ? "/settings/access" : "/settings/sessions");
    case "backups": return open(operator && store.databaseFile() ? "/settings/backups" : "/settings/system");
    case "storage": return open(operator && store.databaseFile() ? "/settings/storage" : "/settings/system");
    case "updates": return open("/settings/system#updates");
    case "system": return open("/agents#models");
    case "lead": return open(project && runtime.managedRepos().includes(project) ? `/chat?project=${encodeURIComponent(project)}` : "/chat");
    case "spend": return open(operator && /^\/spend\?month=\d{4}-(0[1-9]|1[0-2])$/.test(link ?? "") ? link! : "/settings/agents");
  }
}

export function resolveAlert(runtime: Audience, name: string, raw: string | null): Landing | null {
  if (!raw || !/^[1-9]\d{0,14}$/.test(raw)) return null;
  const row = runtime.store.notificationById(Number(raw));
  return row && landing(runtime, name, row);
}

// Only the phone asks about a task tap. A resolved notification still names the original question.
export function resolveTaskAlert(runtime: Audience, name: string, raw: string | null) {
  if (!raw || !/^[1-9]\d{0,14}$/.test(raw)) return null;
  const { store } = runtime;
  const row = store.notificationById(Number(raw));
  if (!row || row.scope !== "task" || !row.taskRef || !row.taskId || !row.project ||
      (row.recipient !== null && row.recipient !== name) || !store.accountCanAccess(name, row.project) ||
      !runtime.visible(row.project) || !store.pingAllowed(row, name)) return null;
  const { id, kind, taskRef, taskId: task, dedupeKey } = row;
  const ref = store.lookupRef(task);
  if (!ref || ref.id !== taskRef || ref.repo !== row.project) return null;
  const run = row.run === null ? null : store.getRun(row.run);
  if (row.run !== null && run?.taskRef !== taskRef) return null;
  if (kind !== "decision" && kind !== "agent-question" && kind !== "plan-ready") return { id, task };
  if (!run) return null;

  // The phone's conversation only includes this account's own answers.
  const answered = (by: unknown) => by === name ? `Already answered by ${name}.` : "Already answered.";
  const closed = "Closed without an answer.";
  if (kind === "decision" && row.pushClass !== null) {
    const match = /^decision:([1-9]\d{0,14})$/.exec(dedupeKey);
    const decision = match && store.getDecision(Number(match[1]));
    if (!decision || decision.run !== run.id) return null;
    const settled = decision.supersededReason ? closed
      : decision.answeredAt && decision.choice !== null ? answered(decision.answeredBy)
      : decision.state === "answered" || row.resolvedAt ? closed : null;
    return { id, task, about: "question", target: decision.id, settled };
  }
  if (kind === "agent-question" && row.pushClass !== null) {
    const head = `agent-question:${run.id}:`;
    if (!dedupeKey.startsWith(head)) return null;
    const key = dedupeKey.slice(head.length);
    const batch = /^~([1-9]\d{0,14})$/.exec(key);
    const fields = "SELECT id, closed_how, closed_at, answered_by FROM agent_question WHERE run=? AND task_ref=? AND ";
    const question = batch
      ? store.handle.prepare(fields + "id=?").get(run.id, taskRef, Number(batch[1]))
      : store.handle.prepare(fields + "key=?").get(run.id, taskRef, key);
    if (!question) return null;
    // A grouped alert covers the questions through its high-water mark, never a later one.
    const pending = batch && store.handle.prepare(`SELECT id FROM agent_question WHERE run=? AND task_ref=?
      AND id<=? AND closed_at IS NULL ORDER BY id LIMIT 1`).get(run.id, taskRef, question["id"]);
    const settled = pending ? null : question["closed_how"] === "answered" ? answered(question["answered_by"])
      : question["closed_at"] || run.outcome || row.resolvedAt ? closed : null;
    return { id, task, about: "note", target: Number((pending ?? question)["id"]), settled };
  }
  if (kind === "plan-ready" && dedupeKey === `plan:${taskRef}:${run.id}` && run.role === "planner") {
    const scope = store.getScope(task);
    const settled = !scope || scope.proposedAt !== run.finishedAt || run.planningGeneration !== ref.planningGeneration
      ? "This plan is no longer current."
      : scope.approvedAt && scope.approvedDigest === scope.digest ? "Already approved."
      : ref.plan !== "drafted" || row.resolvedAt || store.getTask(task)?.state === "cancelled" ? "This plan is no longer current." : null;
    return { id, task, about: "plan", target: run.id, settled };
  }
  return null;
}

// Bound the scan itself, even when every recent notification belongs to somebody else.
export function recentAlerts(runtime: Audience, name: string, now: Date): number[] {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const rows = runtime.store.handle.prepare(`SELECT id, kind, created_at, recipient, dedupe_key, provenance_scope, project,
    task_ref, push_class, link, resolved_at FROM notification ORDER BY id DESC LIMIT 50`).all();
  return rows.flatMap(raw => {
    if (String(raw["created_at"]) < since || raw["push_class"] == null) return [];
    const result = landing(runtime, name, readNotification(raw));
    return result ? [result.target.id] : [];
  });
}
