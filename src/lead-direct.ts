import { executeLocalInstantProposal, localActFor } from "./lead-doors.js";
import type { LeadHeard } from "./lead-heard.js";
import { buildingRun, leadMay, tellAgent } from "./lead-may.js";
import { teamRoomOf } from "./lead-people.js";
import { leadRoute, sameMessage } from "./lead-policy.js";
import { askStep, openStep } from "./lead-step.js";
import { reproveApprover, type VerifiedApprover } from "./principal.js";
import { LEAD_FOLLOW_MESSAGE, type Store } from "./store.js";

type Turn = { thread: number; id: number; update: readonly string[] | null; own: boolean; build?: boolean;
  instant?: Parameters<typeof executeLocalInstantProposal>[4];
  heard: Pick<LeadHeard, "ownWords"> & Partial<Pick<LeadHeard, "read">>;
  words: string | null };
export type LeadDirection = { said: string } | { later: { task: string; next: string } } | "card";

const LATER = "Nothing was sent yet. Right after this reply Toolroll has you look at that task alone, and what you do there shows in this chat too. Say in one line that you're looking at it. Don't say what you would tell its agent.";

export function leadDirects(store: Store, who: VerifiedApprover, turn: Turn, proposalId: number, now: Date): LeadDirection {
  const request = { words: turn.update === null ? turn.words : LEAD_FOLLOW_MESSAGE, thread: turn.thread, build: turn.build === true, read: turn.heard.read !== false, local: !!turn.instant && turn.update === null };
  const routed = store.transact((): LeadDirection | "now" => {
    const draft = store.getLeadProposal(proposalId), live = store.getLeadTurn(turn.id), thread = store.getLeadThread(turn.thread);
    if (!draft || draft.state !== "drafting" || draft.turn !== turn.id || draft.thread !== turn.thread || !who.acceptsCeiling(draft.ceilingDigest)
      || !turn.own || !turn.heard.ownWords || !reproveApprover(store, who).ok || live?.state !== "running" || live.thread !== turn.thread || live.approver !== who.name || live.deadlineAt <= now.toISOString()
      || !thread || thread.closedAt || thread.approver !== who.name || !who.acceptsHistory(thread.ceilingDigest) || teamRoomOf(store, turn.thread) !== null) return "card";
    const { kind, payload } = draft;
    if (turn.update === null && !sameMessage(store, turn.thread, turn.id, turn.words)) return "card";
    const route = leadRoute(store, who, kind, payload, request, now);
    if (route.path === "card") return "card";
    const { task, tool } = route, later = { later: { task, next: LATER } };
    if (tool === "tell_agent" && payload["question"] !== undefined)
      store.handle.prepare("UPDATE lead_proposal SET payload_json=json_remove(payload_json,'$.question','$.questionKey') WHERE id=?").run(proposalId);
    if (kind === "steer" && payload["mode"] === undefined) {
      const may = leadMay(store, who.name, who.repos, task, now);
      if (!may.ok || buildingRun(store, task, may.ref, now) === null) return "card";
      if (turn.update !== null) {
        const root = store.revisionAncestryStatus(task).chain.at(-1) ?? task;
        if (!turn.update.includes(task) && !turn.update.includes(root)) return "card";
        openStep(store, who, { session: live.session, thread: turn.thread, task }, { from: "update", key: `turn:${turn.id}:${task}`, fact: "An automatic update named this task." }, now);
        store.handle.prepare("DELETE FROM lead_proposal WHERE id=? AND state='drafting'").run(proposalId);
        return later;
      }
      if (route.path === "now" && route.note) {
        const why = "You asked for this.", note = route.note;
        const told = tellAgent(store, who.name, may, { task, turn: turn.id, draft: proposalId, note, why, words: "person" }, now);
        if (!told.ok) return "card";
        store.handle.prepare("UPDATE lead_proposal SET payload_json=json_set(payload_json,'$.note',?,'$.why',?) WHERE id=?").run(note, why, proposalId);
        return { said: told.said };
      }
    }
    if (turn.update !== null || turn.instant && tool !== "try_again" && !localActFor(store, who, draft, turn.instant).ok) return "card";
    if (route.path === "now") return "now";
    return askStep(store, who, turn.id, task, proposalId, now, request.local) ? later : "card";
  });
  if (routed !== "now") return routed;
  if (!turn.instant) return "card";
  const applied = executeLocalInstantProposal(store, who, proposalId, now, turn.instant, request);
  return applied.ok ? { said: applied.said } : "card";
}
