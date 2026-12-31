/** A Lead with one crew of two agents and an agent that works alone, for the tests of what it tells them. */
import { createPersonalQueueRuntime } from "../src/lead-queue-runtime.js";
import { subscriptionCredentialKey } from "../src/converse.js";
import { CrewPostInputSchema } from "../src/contracts/crew.js";
import { Crew } from "../src/crew/board.js";
import { crewLines } from "../src/crew/change.js";
import { projectLeadCard } from "../src/engine-chat.js";
import { runLeadFollowPass, type LeadFollowInput } from "../src/lead-follow.js";
import { PersonalQueue, type LeadQueueContext } from "../src/lead-queue.js";
import { runLeadTurn } from "../src/lead.js";
import { verifyApproverStanding } from "../src/principal.js";
import { addApprover } from "../src/scope.js";
import { openStore, type ChatConfig } from "../src/store.js";
import { crewPhone, crewRun, crewSweep, leadScript, stepScript, type Call } from "./crew.js";

export const T0 = new Date("2026-12-29T10:00:00.000Z"), repo = "/repo/alpha", why = "The same check failed twice.";
export const config: ChatConfig = { provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
type TurnInput = Parameters<typeof runLeadTurn>[0];

export function leadBench() {
  const store = openStore(":memory:"), crew = new Crew(store), added = addApprover(store, "alex", T0);
  if (!added.ok) throw Error("fixture");
  const runs: Record<string, number> = Object.fromEntries((["ios", "mac", "solo"] as const).map(id => [id, crewRun(store, repo, id, id === "mac" ? "claude" : "codex", added.token, T0)]));
  const made = crewSweep(store, repo, ["ios", "mac"], T0), thread = made.thread, board = crew.register({ ...made, tasks: ["ios", "mac"], repo, owner: "alex" }, T0);
  crew.configure(board, true, T0);
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo], "personal");
  if (!standing.ok) throw Error(standing.reason);
  const who = standing.who, clock = () => T0;
  const session = store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: subscriptionCredentialKey("claude-subscription"), ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0);
  crewPhone(store, "alex", T0);
  let sent = 0;
  const request = () => (++sent).toString(16).padStart(32, "0");
  const row = (text: string, context: LeadQueueContext | null = null) => ({ approver: "alex", approverGeneration: who.generation, session, ceilingDigest: who.ceilingDigest, thread, text, requestId: request(), context });
  const drain = async (calls: Call[]) => {
    const runtime = createPersonalQueueRuntime({ store, evidenceRoot: "/nowhere", clock, provider: () => ({ config, key: null }), admittedReposFor: () => [repo],
      contextStands: () => true, names: { project: name => name, modes: {} }, subscriptionRunner: leadScript(calls) });
    try { await runtime.drain(); } finally { await runtime.close(); }
  };
  const fromMac = async (message: string, calls: Call[], extra: Partial<TurnInput> = {}) => {
    const result = await runLeadTurn({ store, who, session: store.getLeadSession(session)!, thread: store.getLeadThread(thread)!, config, key: null, message, clock, requestId: request(),
      channel: "console", person: true, subscriptionRunner: leadScript(calls), ...extra });
    if (!result.ok) throw Error(JSON.stringify(result));
  };
  return { store, crew, token: added.token, runs, thread, board, who, session, clock, request, row, drain, fromMac,
    fromQueue: async (message: string, calls: Call[], phone: boolean, context: LeadQueueContext | null = null) => {
      const queue = new PersonalQueue(store), { id: workspaceId, recoveryGeneration } = store.workspaceIdentity(), one = row(message, context);
      if (phone) queue.queueFromPhone({ ...one, origin: { deviceId: "phone", account: "alex", accountGeneration: who.generation, workspaceId, recoveryGeneration,
        idempotencyKey: `00000000-0000-4000-8000-${one.requestId.slice(-12)}`, requestHash: "h".repeat(64), session, thread, threadKey: "lead" } }, T0);
      else queue.sendOrQueue({ ...one, enqueue: true }, T0);
      await drain(calls);
    },
    /** As the follow pass starts one: it names the work it is about and reads no earlier chat. */
    update: (calls: Call[], about = ["ios", "mac", "solo"]) => fromMac("Automatic crew update: read the saved results.", calls, { automatic: true, updateTasks: about }),
    /** One pass over the Lead's open steps. */
    look: (calls: Call[] = [], more: Partial<LeadFollowInput> = {}) => runLeadFollowPass({ store, repos: () => [repo], evidenceRoot: "/nowhere", clock, provider: () => ({ config, key: null }), subscriptionRunner: stepScript(calls), ...more }),
    cards: () => { const all = store.listLeadProposals(thread); crewLines(store, all, [repo]); return all.map(one => projectLeadCard(one, false, null)); },
    notes: (task = "ios") => store.listSteerNotes(store.lookupRef(task)!.id).map(note => [note.author, note.note]),
    post: (body: string, lane = "mac", kind = "finding") => crew.post(board, { kind: "lane", lane }, CrewPostInputSchema.parse({ kind, body }), "k" + request(), T0),
    ask: (task: string, question: string, key = "q") => {
      store.handle.prepare("UPDATE run SET attempt_key='a' WHERE id=?").run(runs[task]!);
      return Number(store.handle.prepare("INSERT INTO agent_question (run,task_ref,attempt_key,key,question,asked_at) SELECT id,task_ref,'a',?,?,? FROM run WHERE id=?").run(key, question, T0.toISOString(), runs[task]!).lastInsertRowid);
    },
    lastReply: () => store.listLeadMessages(thread, 100).filter(message => message.role === "assistant").at(-1)!.text,
  };
}
export type LeadBench = ReturnType<typeof leadBench>;
export const tell = (task = "ios", note = "Use the shared parser."): Call => ["propose_steer", { task, note, why }];
export const direct = (note = "Use the shared parser."): Call => ["tell_agent", { note, why }];
