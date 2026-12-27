/** A shop's workflow, one real request in it, and Claude's side of a said step played by the test (src/workflow-try.ts). */
import { setImmediate as turned } from "node:timers/promises";
import type { CommandRunner } from "../src/claude-print.js";
import { saveEmailSettings } from "../src/flow-actions.js";
import { flowDefinitionOf } from "../src/flow-engine.js";
import type { FlowStepInput } from "../src/contracts/flow.js";
import { flowFromSteps } from "../src/flows.js";
import { verifyApproverStanding, type VerifiedApprover } from "../src/principal.js";
import { addToolTo, validateToolSpec } from "../src/project-tools.js";
import { addApprover } from "../src/scope.js";
import { openStore, type Store } from "../src/store.js";
import { SUBAGENT_TEMPLATES } from "../src/subagents.js";
import { workflowProject } from "../src/workflow-edit.js";
import { workflowTries, type SaidReply } from "../src/workflow-try.js";

export const SAY_NOW = new Date("2026-12-27T09:00:00.000Z");
const REPO = "/repos/shop";

type Block = { kind: string; title?: string; set?: Record<string, string> };
type Answered = { blocks?: Block[]; question?: string; options?: string[]; app?: string; why?: string };
/** The answer as Claude's command prints it. */
export const answered = ({ blocks = [], question = "", options = [], app = "", why = "" }: Answered) => ({
  answer: blocks.length ? "blocks" : question ? "question" : app ? "app" : "cant", question, options, app, why,
  blocks: blocks.map(({ kind, title = "", set = {} }) => ({ kind, title, settings: Object.entries(set).map(([path, value]) => ({ path, value })) })),
});
export const printed = (value: unknown, cost = 0.01) => ({ code: 0, stderr: "", timedOut: false, notFound: false,
  stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: value, total_cost_usd: cost }) });
/** What a block that writes comes back with, for the example. */
export const wrote = (result: string, cost = 0.02) => ({ code: 0, stderr: "", timedOut: false, notFound: false,
  stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: cost }) });

export function sayWorld(dir: string, { title = "Refund for order 42?", description = "I was charged twice for order 42. — priya@example.com", note = null as string | null, made = {} as string | Record<string, string>, source = null as object | null, steps = [] as FlowStepInput[], write = "Reply to {{card.title}}.", email = true, phone = false } = {}) {
  let now = SAY_NOW;
  const store: Store = openStore(":memory:");
  const op = addApprover(store, "operator", now);
  if (!op.ok || !addApprover(store, "sam", now, { name: "operator", token: op.token }).ok) throw Error("approvers");
  store.upsertProject(REPO, "Shop", now);
  if (email) saveEmailSettings(dir, { host: "127.0.0.1", port: "25", secure: undefined, user: "", from: "team@shop.example", password: "" });
  for (const [name, tools] of [["slack", ["post_message", "delete_channel"]], ["trello", ["add_card"]]] as const) {
    addToolTo(store, REPO, validateToolSpec({ name, command: process.execPath, args: [name + ".mjs"], secrets: [], about: name }), "test", "sam", now, { home: dir });
    store.recordProjectToolTest(REPO, name, JSON.stringify({ ok: true, at: now.toISOString(), tools }));
  }
  store.createSubagent({ repo: REPO, handle: "maya", soul: SUBAGENT_TEMPLATES[0]!.soul, model: null, manager: "sam", by: "sam" }, now);
  const definition = flowFromSteps([
    { id: "write", title: "Write the reply", kind: "draft", instructions: write },
    ...steps,
    { id: "check", title: "Check the reply", kind: "approval", decider: "owner" },
  ]);
  const flow = store.createFlow({ repo: REPO, name: "Customer replies", definitionJson: JSON.stringify(definition), by: "sam" }, now);
  const card = store.addFlowCard({ flow, title, description, stage: "write", by: "email", byKind: "automation" }, now);
  store.updateFlowCard(card, { outputs: typeof made === "string" ? { write: made } : made }, now);
  if (source !== null) store.handle.prepare("UPDATE flow_card SET source_json = ? WHERE id = ?").run(JSON.stringify(source), card);
  if (note !== null) store.handle.prepare("UPDATE flow_card SET note = ? WHERE id = ?").run(note, card);
  const person = (name: string): VerifiedApprover => {
    const standing = verifyApproverStanding(store, name, store.accountOf(name)!.generation, [REPO], "personal");
    if (!standing.ok) throw Error("standing");
    return standing.who;
  };
  const calls: { args: readonly string[]; prompt: string; signal: AbortSignal | undefined }[] = [];
  const drafts: typeof calls = [];
  let draft: () => ReturnType<CommandRunner> = async () => wrote("Priya asks for a refund on order 42.");
  let answer: (call: number) => ReturnType<CommandRunner> = async () => printed(answered({}));
  const runner: CommandRunner = (_file, args, options) => {
    const call = { args, prompt: options?.stdin ?? "", signal: options?.signal };
    if (!args.includes("--json-schema")) { drafts.push(call); return draft(); }
    calls.push(call);
    return answer(calls.length);
  };
  const tries = workflowTries({ store, clock: () => now, setup: () => ({ dir, sortReady: true }), phone, runner });
  const workflow = (id = String(flow)) => {
    const saved = store.getFlow(flow)!, { start, stages } = flowDefinitionOf(saved)!;
    return { project: workflowProject(REPO), id, revision: saved.revision, edit: { name: saved.name, owner: saved.owner, start, stages: structuredClone(stages) as unknown[] } };
  };
  return {
    store, tries, calls, drafts, flow, card, person, workflow, repo: REPO,
    later: (ms: number) => { now = new Date(now.getTime() + ms); },
    claude: (given: Answered | ((call: number) => ReturnType<CommandRunner>)) => { answer = typeof given === "function" ? given : async () => printed(answered(given)); },
    /** What the second turn does: the one that writes for the example. */
    writes: (next: typeof draft) => { draft = next; },
    /** The two blocks of a step that writes, and then sends what it wrote. */
    writesAndSends: (instructions: string) => { answer = async () => {
      const [first] = JSON.parse(calls.at(-1)!.prompt.split("\n\ndata = ")[1]!).ids as string[];
      return printed(answered({ blocks: [{ kind: "draft", set: { instructions } }, { kind: "notify", set: { message: `{{stage.${first}}}` } }] }));
    }; },
    ask: (said: string, more: Record<string, unknown> = {}) => ({ workflow: workflow(), said, after: "write", link: "next", ...more }),
    /** Says it, and reads the answer once it is there. */
    async say(said: string, more: Record<string, unknown> = {}, who = person("sam")): Promise<SaidReply> {
      let reply = tries.say(who, this.ask(said, more));
      for (let n = 0; reply.state === "working" && n < 2_000; n++) { await turned(); reply = tries.say(who, { id: reply.id }); }
      return reply;
    },
    close: () => store.close(),
  };
}
export type SayWorld = ReturnType<typeof sayWorld>;
