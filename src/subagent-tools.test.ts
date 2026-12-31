/**
 * Subagents that act (v94): a subagent uses the project tools its manager let
 * it use, within a rule per action — do it, ask first, never, or do it up to
 * a limit. A real MCP server over stdio answers; only the model's turns are
 * scripted. Every call is a receipt, an ask-first call waits for its person,
 * and Approve makes exactly the call they saw.
 */
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store, type SubagentRow } from "./store.js";
import { addApprover } from "./scope.js";
import { run as exec } from "./exec.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";
import { addToolTo, listProjectToolActions, projectToolsOf, readToolSecrets, setToolSecrets, toolServerFor, validateToolSpec } from "./project-tools.js";
import { answerSubagentQuestion } from "./subagent-work.js";
import { grantTool, refreshGrants, revokeTool, ruleFor, setToolRules } from "./subagent-tools.js";
import { SUBAGENT_TEMPLATES, type TurnRequest, type TurnRunner } from "./subagents.js";
import { NO_OS_FENCE } from "../test/inside-fence.js";

const PROVED = { widening: "proved" } as const;
const T0 = new Date("2026-09-26T09:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
let root: string, dir: string, repo: string, store: Store, flow: number, mate: SubagentRow, calls: string;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-subagent-tools-")));
  dir = join(root, "state");
  repo = join(root, "shop");
  calls = join(root, "calls.log");
  store = openStore(join(dir, "orders.db"));
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  if (process.platform === "win32" && NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", T0);
  const server = join(root, "shop-mcp.mjs");
  writeFileSync(server, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "shop", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [
    { name: "lookup_order", description: "Look an order up", inputSchema: { type: "object", properties: { order: { type: "string" } }, required: ["order"] }, annotations: { readOnlyHint: true } },
    { name: "refund_order", description: "Refund an order", inputSchema: { type: "object", properties: { order: { type: "string" }, amount: { type: "number" } }, required: ["order", "amount"] } },
    { name: "get_or_create_customer", description: "Find a customer, or make one", inputSchema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] } },
    { name: "delete_customer", description: "Delete a customer", inputSchema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] } },
  ] });
  else if (message.method === "tools/call") {
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(message.params) + "\\n");
    const args = message.params.arguments;
    reply(message.id, { content: [{ type: "text", text: message.params.name === "lookup_order" ? "Order " + args.order + ": delivered, $30, paid by card with key " + process.env.SHOP_KEY : "Refunded $" + args.amount + " on order " + args.order }] });
  }
});
`);
  const key = ["sk", "live", "shopfixture", "0123456789abcdef"].join("_");
  if (!addToolTo(store, repo, validateToolSpec({ name: "shop", command: process.execPath, args: [server], secrets: [{ name: "SHOP_KEY", optional: false }], about: "The shop" }), "test", "alex", T0, { values: { SHOP_KEY: key }, home: dir }).ok) throw new Error("tool");
  const stage = (id: string, kind: string, rest: Record<string, unknown> = {}) => ({ id, title: id, kind, zone: {}, instructions: null, next: null, onFail: null, ...rest });
  flow = store.createFlow({ repo, name: "Support", by: "alex", definitionJson: JSON.stringify({ version: 1, start: "maya", stages: [
    stage("maya", "subagent", { subagent: "maya", instructions: "Handle refund requests.", routes: [{ answer: "Refunded", to: "done" }, { answer: "Needs a person", to: "inbox" }] }),
    stage("inbox", "inbox"), stage("done", "done"),
  ] }) }, T0);
  store.createSubagent({ repo, handle: "maya", soul: SUBAGENT_TEMPLATES[0]!.soul, model: null, manager: "alex", by: "alex" }, T0);
  mate = store.subagentByHandle(repo, "maya")!;
  // Without the person's proof a grant is refused; with it, made.
  expect(await grantTool(store, mate, "shop", "alex", T0, { toolHome: dir })).toMatchObject({ ok: false, said: expect.stringContaining("takes your password") });
  expect(await grantTool(store, mate, "shop", "alex", T0, { toolHome: dir }, PROVED)).toEqual({ ok: true, said: expect.any(String) });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const blank = { answer: "", text: "", note: "", question: "", options: [], reason: "", tool: "", input: "", remember: "" };
/** Scripted turns: each gets the prompt it was sent; tests read them afterwards. */
function turns(...answers: Record<string, unknown>[]): TurnRunner & { prompts: string[] } {
  const prompts: string[] = [];
  const runner = (async (request: TurnRequest) => {
    prompts.push(request.prompt);
    const next = answers.shift();
    if (next === undefined) throw new Error("no more turns scripted");
    return { ok: true as const, value: { ...blank, ...next }, ms: 10 };
  }) as TurnRunner & { prompts: string[] };
  runner.prompts = prompts;
  return runner;
}
const io = (subagent: TurnRunner): StepIo => ({ gh: exec, git: exec, shell: exec, fetch, dir, scratch: join(dir, "scratch"), base: "main", toolHome: dir, subagent });
const made = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as { name: string; arguments: Record<string, unknown> }) : [];
const cardFor = (title: string) => store.addFlowCard({ flow, title, description: "From priya@example.com", stage: "maya", by: "alex", byKind: "person" }, T0);

test("a tool that can't be listed says why, never with its secret", async () => {
  revokeTool(store, mate, "shop", "alex", T0);
  const [tool] = projectToolsOf(store, repo);
  writeFileSync(tool!.spec.args[0]!, `process.stderr.write("No such shop: " + process.env.SHOP_KEY, () => process.exit(3));`);
  const { said } = await grantTool(store, mate, "shop", "alex", T0, { toolHome: dir }, PROVED);
  expect(said).toMatch(/^shop didn't say what it can do\. It stopped before listing its tools \(exit 3\): No such shop: \[secret\]\. Test it on the Tools page/);

  // However much it prints, a secret cut in half where the kept text starts, or where the shown line ends, shows nothing.
  const key = readToolSecrets(repo, "shop", dir)["SHOP_KEY"]!;
  const other = ["ghp", "Zz9".repeat(12)].join("_"), short = key.slice(-4);
  const says = async (words: string) => {
    writeFileSync(tool!.spec.args[0]!, `process.stderr.write(${JSON.stringify(words)}, () => process.exit(3));`);
    return (await grantTool(store, mate, "shop", "alex", T0, { toolHome: dir }, PROVED)).said;
  };
  const partsOf = (secret: string) => Array.from({ length: secret.length - 5 }, (_, at) => secret.slice(at, at + 6));
  for (const secret of [key, other]) for (const words of [
    `${"a ".repeat(25)}${secret}${" b".repeat((2_000 + key.length - 10) / 2)}`,
    `${"a ".repeat(25)}${secret}${" b".repeat(995)}`,
    `${"a ".repeat(95)}${secret}`,
  ]) {
    const said = await says(words);
    expect(said).toMatch(/\(exit 3\): (a a|b b|\[secret\]|\(its message was withheld)/);
    expect(partsOf(secret).filter(part => said.includes(part))).toEqual([]);
  }
  setToolSecrets(repo, "shop", { SHOP_KEY: short }, dir);
  expect(await says(`${short} `.repeat(3))).toContain("(exit 3): [secret] [secret] [secret].");
});

test("hiding a tool's short secret never brings the end of a longer one back into its error", async () => {
  const spec = validateToolSpec({ name: "two", command: process.execPath, args: ["two.mjs"], secrets: [], about: "Two" });
  // The kept text starts inside the longer secret, wherever that is. Its spaces mean dropping one cut word is not enough.
  await Promise.all([2_001, 2_004, 2_008, 2_012].map(async after => {
    const file = join(root, `two-${after}.mjs`);
    writeFileSync(file, `process.stderr.write("aa " + process.env.LONG + "b ".repeat(1_100).slice(0, ${after}), () => process.exit(3));`);
    const answer = await listProjectToolActions({ ...spec, args: [file] }, { SHORT: "1234", LONG: "x1234 1234 SECRET" }, { server: toolServerFor(store, repo) });
    expect(answer).toMatchObject({ ok: false, problem: expect.stringContaining("b b") });
    expect(JSON.stringify(answer)).not.toMatch(/1234|SEC|RET/);
  }));
});

test("a tool that stops listening once it has started is a problem said, not an error nobody catches", async () => {
  const spec = validateToolSpec({ name: "deaf", command: "/bin/sh", args: ["-c", "exec 0<&-; echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}'; sleep 0.3; exit 4"], secrets: [], about: "Deaf" });
  expect(await listProjectToolActions(spec, {}, { server: { fence: null } })).toMatchObject({ ok: false, problem: expect.stringContaining("(exit 4)") });
});

test("reading is free and the rest asks first, until its manager says otherwise; a limit holds in code", () => {
  const grant = store.subagentGrant(mate.id, "shop")!;
  expect(grant.rules).toEqual({ lookup_order: { use: "free" }, refund_order: { use: "ask" }, get_or_create_customer: { use: "free" }, delete_customer: { use: "ask" } });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "order", over: 50 } } }, "alex", T0)).toMatchObject({ ok: false, said: "refund_order has no number called order." });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: -1 } } }, "alex", T0)).toMatchObject({ ok: false });
  expect(setToolRules(store, mate, "shop", { wire_money: { use: "free" } }, "alex", T0)).toMatchObject({ ok: false, said: "shop has no action called wire_money. Its actions: lookup_order, refund_order, get_or_create_customer, delete_customer." });
  // Loosening (ask first → on its own up to a limit) takes the person's proof (chat-management.md §0a.3).
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } }, delete_customer: { use: "never" } }, "alex", T0)).toMatchObject({ ok: false, said: expect.stringContaining("takes your password") });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } }, delete_customer: { use: "never" } }, "alex", T0, PROVED)).toMatchObject({ ok: true });
  // Tightening never asks; loosening again (a higher limit, another number, on its own) does.
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 20 } } }, "alex", T0)).toMatchObject({ ok: true });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 30 } } }, "alex", T0)).toMatchObject({ ok: false });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free" } }, "alex", T0)).toMatchObject({ ok: false });
  expect(setToolRules(store, mate, "shop", { delete_customer: { use: "ask" } }, "alex", T0)).toMatchObject({ ok: false });
  expect(setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED)).toMatchObject({ ok: true });
  const rules = store.subagentGrant(mate.id, "shop")!;
  expect(ruleFor(rules, "refund_order", { order: "1", amount: 30 }).use).toBe("free");
  expect(ruleFor(rules, "refund_order", { order: "1", amount: "$50" }).use).toBe("free");
  expect(ruleFor(rules, "refund_order", { order: "1", amount: 50.01 })).toEqual({ use: "ask", why: "amount 50.01 is over the limit of 50." });
  expect(ruleFor(rules, "refund_order", { order: "1" }).use).toBe("ask");
  expect(ruleFor(rules, "delete_customer", { email: "a@b.c" }).use).toBe("never");
  expect(ruleFor(rules, "wire_money", {}).use).toBe("never");
});

test("a subagent looks an order up and refunds it within its limit, reads both answers, then decides; secrets never reach it", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } }, delete_customer: { use: "never" } }, "alex", T0, PROVED);
  const card = cardFor("Refund my $30 order 1043, it arrived broken");
  const maya = turns(
    { action: "use_tool", tool: "shop.lookup_order", input: '{"order": "1043"}', reason: "Check the order." },
    { action: "use_tool", tool: "shop.refund_order", input: '{"order": "1043", "amount": 30}', reason: "Within my $50 limit." },
    { action: "route", answer: "Refunded", text: "Hi Priya, we've refunded $30.", reason: "Refunded within my limit." },
  );
  await runFlowSteps(store, repo, at(1), io(maya));
  expect(made()).toEqual([{ name: "lookup_order", arguments: { order: "1043" } }, { name: "refund_order", arguments: { order: "1043", amount: 30 } }]);
  expect(store.getFlowCard(card)).toMatchObject({ stage: "done", outputs: { maya: "Hi Priya, we've refunded $30." } });
  expect(store.subagentCallsOn(card).map(one => [one.action, one.rule, one.state])).toEqual([["lookup_order", "free", "done"], ["refund_order", "free", "done"]]);
  // It is offered its actions with their rules, never the one it may never use, and reads what the tool said — without the key.
  expect(maya.prompts[0]).toContain("- shop.lookup_order (use freely): Look an order up");
  expect(maya.prompts[0]).toContain("- shop.refund_order (use freely up to amount 50; above that, a person approves first)");
  expect(maya.prompts[0]).not.toContain("delete_customer");
  expect(maya.prompts[2]).toContain('2. shop.refund_order {"order":"1043","amount":30} → done:\nRefunded $30 on order 1043');
  expect(maya.prompts[2]).toContain("Order 1043: delivered, $30, paid by card with key [secret]");
  expect(maya.prompts.join("\n")).not.toContain("shopfixture");
});

test("a call over its limit waits for its person; Approve makes exactly that call, and Deny with words doesn't", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED);
  const card = cardFor("Refund my $400 order 1044");
  const maya = turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1044", "amount": 400}', reason: "Damaged on arrival." });
  await runFlowSteps(store, repo, at(1), io(maya));
  const [call] = store.subagentCallsOn(card);
  expect(call).toMatchObject({ state: "asked", rule: "ask", result: "amount 400 is over the limit of 50." });
  expect(made()).toEqual([]);
  const question = store.subagentQuestionForCall(call!.id)!;
  expect(question).toMatchObject({ state: "open", question: "Use shop → refund_order · order 1044 · amount 400?", askedOf: "alex", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] });
  expect(store.handle.prepare("SELECT subject FROM notification WHERE dedupe_key LIKE ?").get(`%teammate-q:${question.id}:%`)?.subject).toBe("Support: Maya · Support asks to use refund_order on “Refund my $400 order 1044”");
  expect(store.getFlowCard(card)?.waiting).toBe("Maya asked alex to approve: shop → refund_order · order 1044 · amount 400");
  // Nothing more happens while it waits.
  await runFlowSteps(store, repo, at(2), io(maya));
  expect(maya.prompts).toHaveLength(1);
  expect(answerSubagentQuestion(store, question.id, { choice: "approve", text: null, by: "sam", via: "web" }, at(3))).toMatchObject({ ok: false });
  expect(answerSubagentQuestion(store, question.id, { choice: "approve", text: null, by: "alex", via: "telegram" }, at(3))).toMatchObject({ ok: true, said: "Approved. The call is made now, exactly as shown." });
  expect(answerSubagentQuestion(store, question.id, { choice: "deny", text: null, by: "alex", via: "web" }, at(3))).toMatchObject({ ok: false });
  const after = turns({ action: "route", answer: "Refunded", text: "Refunded $400.", reason: "alex approved it." });
  await runFlowSteps(store, repo, at(4), io(after));
  expect(made()).toEqual([{ name: "refund_order", arguments: { order: "1044", amount: 400 } }]);
  expect(store.subagentCall(call!.id)).toMatchObject({ state: "done", decidedBy: "alex", result: "Refunded $400 on order 1044" });
  expect(after.prompts[0]).toContain('1. shop.refund_order {"order":"1044","amount":400} → alex approved it; done:\nRefunded $400 on order 1044');
  expect(store.getFlowCard(card)?.stage).toBe("done");

  const other = cardFor("Refund my $300 order 1045");
  await runFlowSteps(store, repo, at(5), io(turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1045", "amount": 300}', reason: "Late." })));
  const denied = store.openSubagentQuestionOn(other, 1)!;
  expect(answerSubagentQuestion(store, denied.id, { choice: null, text: "Offer a $50 credit instead.", by: "alex", via: "slack" }, at(6))).toMatchObject({ ok: true, said: "It won't make that call. It picks the card up again now." });
  const again = turns({ action: "route", answer: "Needs a person", text: "Offer a $50 credit.", reason: "alex said to offer a credit." });
  await runFlowSteps(store, repo, at(7), io(again));
  expect(again.prompts[0]).toContain('1. shop.refund_order {"order":"1045","amount":300} → alex denied it:\nOffer a $50 credit instead.');
  expect(made()).toHaveLength(1);
  expect(store.getFlowCard(other)?.stage).toBe("inbox");
});

test("a call outside its rules is refused and read back; a card that moved on is never acted on; tools run out", async () => {
  setToolRules(store, mate, "shop", { delete_customer: { use: "never" } }, "alex", T0);
  const card = cardFor("Delete my account");
  const maya = turns(
    { action: "use_tool", tool: "shop.delete_customer", input: '{"email": "priya@example.com"}', reason: "They asked." },
    { action: "use_tool", tool: "shop.lookup_order", input: "{}", reason: "Check." },
    { action: "use_tool", tool: "shop.lookup_order", input: "not json", reason: "Check." },
    { action: "route", answer: "Needs a person", text: "", reason: "I can't delete accounts." },
  );
  await runFlowSteps(store, repo, at(1), io(maya));
  expect(made()).toEqual([]);
  expect(store.subagentCallsOn(card).map(one => [one.action, one.state, one.result])).toEqual([
    ["delete_customer", "refused", "There's no shop.delete_customer among the tools you may use."],
    ["lookup_order", "refused", "It needs order."],
    ["lookup_order", "refused", "Its input wasn't a JSON object."],
  ]);
  expect(maya.prompts[3]).toContain("3. shop.lookup_order {} → not made:\nIts input wasn't a JSON object.");
  expect(store.getFlowCard(card)?.stage).toBe("inbox");

  // Approved after the card moved on: nothing is done.
  const moved = cardFor("Refund my $80 order 1046");
  await runFlowSteps(store, repo, at(2), io(turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1046", "amount": 80}', reason: "Late." })));
  const question = store.openSubagentQuestionOn(moved, 1)!;
  store.moveFlowCard(moved, { to: "inbox", outcome: "ok", actor: "alex" }, at(3));
  expect(answerSubagentQuestion(store, question.id, { choice: "approve", text: null, by: "alex", via: "web" }, at(4))).toMatchObject({ ok: false, said: "That card has moved on, so nothing was done." });
  expect(store.subagentCallsOn(moved)[0]).toMatchObject({ state: "refused", result: "The card moved on before anyone approved it." });
  expect(made()).toEqual([]);

  // A turn that only ever reaches for tools is told to decide once a visit's calls run out.
  const busy = cardFor("Where is order 1047?");
  const lookups = Array.from({ length: 8 }, () => ({ action: "use_tool", tool: "shop.lookup_order", input: '{"order": "1047"}', reason: "Check again." }));
  const eager = turns(...lookups, { action: "route", answer: "Needs a person", text: "", reason: "Out of lookups." });
  await runFlowSteps(store, repo, at(5), io(eager));
  expect(eager.prompts).toHaveLength(9);
  expect(eager.prompts[8]).not.toContain("YOUR TOOLS");
  expect(eager.prompts[8]).toContain("You've used your tools as much as one visit allows.");
  expect(store.getFlowCard(busy)?.stage).toBe("inbox");
});

test("an answer that comes while the turn that asked is still ending is picked up on the next pass", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED);
  const card = cardFor("Refund my $400 order 1049");
  let answered = 0;
  // The question is out and its step not parked yet: the person's tap lands here, from the console's own process.
  const clock = () => {
    const question = store.openSubagentQuestionOn(card, 1);
    if (question !== null && answerSubagentQuestion(store, question.id, { choice: "approve", text: null, by: "alex", via: "web" }, at(1)).ok) answered++;
    return at(1);
  };
  await runFlowSteps(store, repo, at(1), { ...io(turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1049", "amount": 400}', reason: "Damaged." })), clock });
  expect(answered).toBe(1);
  await runFlowSteps(store, repo, at(2), io(turns({ action: "route", answer: "Refunded", text: "Refunded $400.", reason: "alex approved it." })));
  expect(made()).toEqual([{ name: "refund_order", arguments: { order: "1049", amount: 400 } }]);
  expect(store.getFlowCard(card)?.stage).toBe("done");
});

test("Toolroll stops while a subagent's call is being made: a look-up is made again, a call that may have acted never is, and its person is asked", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free" } }, "alex", T0, PROVED);
  const asks = (tool: string) => turns({ action: "use_tool", tool: `shop.${tool}`, input: '{"order": "1050", "amount": 5}', reason: "Asked." });
  const asked: string[] = [];
  const stoppedIn = async (title: string, tool: string, minute: number): Promise<number> => {
    const card = cardFor(title);
    // The worker never comes back from the call: what a killed one leaves in the database.
    await new Promise<void>(called => { void runFlowSteps(store, repo, at(minute), { ...io(asks(tool)), callTool: (_spec, _secrets, name) => { asked.push(name); called(); return new Promise(() => {}); } }); });
    return card;
  };
  const refund = await stoppedIn("Refund $5 on order 1050", "refund_order", 1);
  const never = turns();
  await runFlowSteps(store, repo, at(4), io(never));
  expect(never.prompts).toEqual([]);
  expect(store.subagentCallsOn(refund)[0]).toMatchObject({ state: "failed", result: "Toolroll stopped while making this call. Nobody can tell whether it went through." });
  expect(store.getFlowCard(refund)).toMatchObject({ stage: "maya", waiting: expect.stringMatching(/^Toolroll stopped while .*refund.* was being used\. Toolroll can't tell whether it went through\./i) });
  store.updateFlowCard(refund, { state: "cancelled" }, at(4));

  const lookup = await stoppedIn("Where is order 1050?", "lookup_order", 5);
  await runFlowSteps(store, repo, at(8), io(turns({ action: "route", answer: "Needs a person", text: "Delivered.", reason: "Looked it up." })));
  expect(store.getFlowCard(lookup)!.stage).toBe("inbox");
  expect(asked).toEqual(["refund_order", "lookup_order"]);
  expect(made()).toEqual([]);
});

test("a database too busy to save how a subagent's call ended: a call that may have acted is never made again, and its person is asked", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free" } }, "alex", T0, PROVED);
  const use = { action: "use_tool", tool: "shop.refund_order", input: '{"order": "1052", "amount": 5}', reason: "Damaged." };
  const move = store.moveSubagentCall.bind(store), asked: string[] = [];
  // SQLite's own SQLITE_BUSY, as node:sqlite throws it, each time the end of the call is written: `busy` of them are left,
  // and each comes after a minute, longer than the write is tried for. The last try is past that.
  const real = performance.now.bind(performance), clock = vi.spyOn(performance, "now");
  onTestFinished(() => { clock.mockRestore(); });
  let busy = 1, ahead = 0;
  clock.mockImplementation(() => real() + ahead);
  store.moveSubagentCall = (...given) => { if (asked.length > 0 && busy-- > 0) { ahead += 60_000; throw Object.assign(new Error("database is locked"), { errcode: 5 }); } return move(...given); };
  const callTool: NonNullable<StepIo["callTool"]> = async (_spec, _secrets, name) => { asked.push(name); return { ok: true, text: "Refunded.", isError: false }; };
  const saved = cardFor("Refund $5 on order 1052");
  await runFlowSteps(store, repo, at(1), { ...io(turns(use, { action: "route", answer: "Refunded", text: "Refunded $5.", reason: "Done." })), callTool });
  // Busy once: waited out, and the turn goes on with its answer.
  expect([asked, store.getFlowCard(saved)!.stage]).toEqual([["refund_order"], "done"]);
  busy = 2;
  const lost = cardFor("Refund $5 on order 1052 too"), again = turns(use, use);
  await runFlowSteps(store, repo, at(2), { ...io(again), callTool });
  await runFlowSteps(store, repo, at(5), { ...io(again), callTool });
  expect(asked).toEqual(["refund_order", "refund_order"]);
  expect(store.getFlowCard(lost)!.waiting).toMatch(/refund.* was being used.*Toolroll can't tell whether it went through\./i);
});

test("once a call got no answer, the same action asks its person on that card, though its rule lets it act alone; reading stays free", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free" } }, "alex", T0, PROVED);
  const card = cardFor("Refund $5 on order 1051"), asked: string[] = [];
  const use = (tool: string) => ({ action: "use_tool", tool: `shop.${tool}`, input: '{"order": "1051", "amount": 5}', reason: "Asked." });
  const silent = async (_spec: unknown, _secrets: unknown, name: string) => { asked.push(name); return { ok: false as const, problem: "It did not answer within 120 seconds.", unanswered: true as const }; };
  await runFlowSteps(store, repo, at(1), { ...io(turns(use("refund_order"), use("lookup_order"), use("lookup_order"), use("refund_order"))), callTool: silent });
  expect(asked).toEqual(["refund_order", "lookup_order", "lookup_order"]);
  expect(store.subagentCallsOn(card).map(one => [one.action, one.state, one.result])).toEqual([
    ["refund_order", "failed", "It did not answer within 120 seconds. Nobody can tell whether it went through."],
    ...Array.from({ length: 2 }, () => ["lookup_order", "failed", "It did not answer within 120 seconds. Nobody can tell whether it went through."]),
    ["refund_order", "asked", "This very call was made on this card before and got no answer, so it may have gone through already."]]);
  expect(store.openSubagentQuestionOn(card, 1)).toMatchObject({ askedOf: "alex" });
  // A name isn't a promise: one that doesn't say it only reads is asked about too.
  const made = { action: "use_tool", tool: "shop.get_or_create_customer", input: '{"email": "priya@example.com"}', reason: "Asked." }, named = cardFor("Who is priya@example.com?");
  await runFlowSteps(store, repo, at(2), { ...io(turns(made, made)), callTool: silent });
  expect(store.subagentCallsOn(named).map(one => one.state)).toEqual(["failed", "asked"]);
  // On another card it acts alone, as its rule says.
  const other = cardFor("Refund $5 on order 1052");
  await runFlowSteps(store, repo, at(3), { ...io(turns(use("refund_order"), { action: "route", answer: "Refunded", text: "", reason: "Done." })), callTool: async (_spec, _secrets, name) => { asked.push(name); return { ok: true, text: "Refunded", isError: false }; } });
  expect(store.subagentCallsOn(other).map(one => one.state)).toEqual(["done"]);
});

test("a call that asks first anyway: its person is told that one like it may have gone through, on this visit and on a later one", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED);
  const card = cardFor("Refund order 1060");
  const use = (amount: number) => turns({ action: "use_tool", tool: "shop.refund_order", input: JSON.stringify({ order: "1060", amount }), reason: "Asked." });
  const silent = async () => ({ ok: false as const, problem: "It did not answer within 120 seconds.", unanswered: true as const });
  const told = () => String(store.handle.prepare("SELECT body FROM notification WHERE dedupe_key LIKE '%teammate-q:%' ORDER BY id DESC LIMIT 1").get()?.["body"]);
  await runFlowSteps(store, repo, at(1), io(use(400)));
  expect(told()).toContain("(amount 400 is over the limit of 50.)");
  answerSubagentQuestion(store, store.openSubagentQuestionOn(card, 1)!.id, { choice: "approve", text: null, by: "alex", via: "web" }, at(2));
  await runFlowSteps(store, repo, at(3), { ...io(use(400)), callTool: silent });
  expect(told()).toContain("(amount 400 is over the limit of 50. This very call was made on this card before and got no answer, so it may have gone through already.)");
  // Moved away and back: a new visit, the same card, and what may have happened to it still counts.
  for (const to of ["inbox", "maya"]) store.moveFlowCard(card, { to, outcome: "moved", actor: "alex" }, at(4));
  await runFlowSteps(store, repo, at(5), io(use(300)));
  expect(told()).toContain("(amount 300 is over the limit of 50. An earlier refund_order call on this card was made and got no answer, so it may have gone through already.)");
  await runFlowSteps(store, repo, at(6), io(use(20)));
  expect(made()).toEqual([]);
});

test("a subagent whose worker lost the step while it was thinking calls nothing: the worker that took it up does", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free" } }, "alex", T0, PROVED);
  const card = cardFor("Refund $5 on order 1053"), refund = { action: "use_tool", tool: "shop.refund_order", input: '{"order": "1053", "amount": 5}', reason: "Asked." };
  const next = turns(refund, { action: "route", answer: "Refunded", text: "", reason: "Done." }), slow = turns(refund, refund);
  // This computer slept while the turn was taken; meanwhile another worker did the whole step.
  await runFlowSteps(store, repo, at(1), io((async request => { if (slow.prompts.length === 0) await runFlowSteps(store, repo, at(20), io(next)); return slow(request); }) as TurnRunner));
  expect(made()).toEqual([{ name: "refund_order", arguments: { order: "1053", amount: 5 } }]);
  expect(store.subagentCallsOn(card).map(one => [one.state, one.result])).toEqual([["done", "Refunded $5 on order 1053"], ["refused", "Another worker had this step by then."]]);
  expect(store.getFlowCard(card)!.stage).toBe("done");
});

test("a turn that meets a busy database as it is saved is kept: the model isn't asked again and the card goes on at once", async () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED);
  /** SQLite's own SQLITE_BUSY, as node:sqlite throws it, once. */
  const busy = (name: "addSubagentTurn" | "openSubagentQuestion" | "moveFlowCard") => {
    const real = (store[name] as (...given: unknown[]) => unknown).bind(store);
    let left = 1;
    (store as unknown as Record<string, unknown>)[name] = (...given: unknown[]) => {
      if (left-- > 0) throw Object.assign(new Error("database is locked"), { errcode: 5 });
      return real(...given);
    };
  };
  for (const name of ["addSubagentTurn", "openSubagentQuestion", "moveFlowCard"] as const) {
    const card = cardFor(`Refund my $400 order for ${name}`);
    const runner = turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1050", "amount": 400}', reason: "Damaged." }, { action: "route", answer: "Refunded", text: "Refunded $400.", reason: "alex approved it." });
    busy(name);
    expect(await runFlowSteps(store, repo, at(1), io(runner)), name).toEqual({ ran: 1, problems: [] });
    expect(answerSubagentQuestion(store, store.openSubagentQuestionOn(card, 1)!.id, { choice: "approve", text: null, by: "alex", via: "web" }, at(1)).ok, name).toBe(true);
    expect(await runFlowSteps(store, repo, at(1), io(runner)), name).toEqual({ ran: 1, problems: [] });
    expect(store.getFlowCard(card)?.stage, name).toBe("done");
    expect(runner.prompts, name).toHaveLength(2);
  }
  expect(made()).toHaveLength(3);
  expect(store.subagentTurnsSince(mate.id, T0.toISOString())).toBe(6);
});

test("an approved call is made only if its rules still allow it when it's made", async () => {
  const card = cardFor("Refund my $90 order 1048");
  await runFlowSteps(store, repo, at(1), io(turns({ action: "use_tool", tool: "shop.refund_order", input: '{"order": "1048", "amount": 90}', reason: "Late." })));
  const question = store.openSubagentQuestionOn(card, 1)!;
  expect(answerSubagentQuestion(store, question.id, { choice: "approve", text: null, by: "alex", via: "web" }, at(2))).toMatchObject({ ok: true });
  setToolRules(store, mate, "shop", { refund_order: { use: "never" } }, "alex", at(3));
  const after = turns({ action: "route", answer: "Needs a person", text: "", reason: "The refund wasn't made." });
  await runFlowSteps(store, repo, at(4), io(after));
  expect(made()).toEqual([]);
  expect(store.subagentCallsOn(card)[0]).toMatchObject({ state: "refused", result: "Its rules changed before the call was made." });
  expect(after.prompts[0]).toContain("→ not made:\nIts rules changed before the call was made.");
});

test("approving the same call five times in a row, none denied, makes it suggest the rule that fits; its manager's answer is the only one that counts", () => {
  setToolRules(store, mate, "shop", { refund_order: { use: "free", limit: { field: "amount", over: 50 } } }, "alex", T0, PROVED);
  let minute = 0;
  const decide = (amount: number, choice: "approve" | "deny" | null = "approve", text: string | null = null) => {
    minute++;
    const card = cardFor(`Refund my $${amount} order ${minute}`);
    const call = store.addSubagentCall({ subagent: mate.id, card, entry: 1, tool: "shop", action: "refund_order", input: { order: String(minute), amount }, rule: "ask", why: "Over my limit.", state: "asked" }, at(minute));
    const question = store.openSubagentQuestion({ subagent: mate.id, card, entry: 1, question: "Use it?", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }], askedOf: "alex", toolCall: call }, at(minute))!;
    expect(answerSubagentQuestion(store, question, { choice, text, by: "alex", via: "telegram" }, at(minute))).toMatchObject({ ok: true });
    return card;
  };
  const open = () => store.subagentSuggestions(mate.id).filter(one => one.state === "open");
  for (const amount of [55, 60]) decide(amount);
  decide(90, "deny");
  for (const amount of [58, 62, 66, 70]) decide(amount);
  expect(open()).toEqual([]);
  const last = decide(72);
  const [suggested] = open();
  expect(suggested).toMatchObject({ tool: "shop", action: "refund_order", rule: { use: "free", limit: { field: "amount", over: 75 } }, was: { use: "free", limit: { field: "amount", over: 50 } },
    said: "You approved my last 5 refund_order calls on shop (amount 58 to 72). May I make them on my own up to amount 75, and ask you above that?" });
  const question = store.subagentQuestionForSuggestion(suggested!.id)!;
  expect(question).toMatchObject({ askedOf: "alex", card: last, options: [{ id: "accept", label: "Yes, change it" }, { id: "dismiss", label: "Not now" }] });
  expect(store.handle.prepare("SELECT subject FROM notification WHERE dedupe_key LIKE ?").get(`%teammate-q:${question.id}:%`)?.subject).toBe("Support: Maya · Support suggests a rule change");
  // It never holds up a card.
  expect(store.openSubagentQuestionOn(last, 1)).toBeNull();
  expect(answerSubagentQuestion(store, question.id, { choice: "accept", text: null, by: "sam", via: "web" }, at(20))).toMatchObject({ ok: false });
  // Accepting a looser rule takes the person's proof: a chat tap alone is refused, and nothing changes.
  expect(answerSubagentQuestion(store, question.id, { choice: "accept", text: null, by: "alex", via: "slack" }, at(20))).toMatchObject({ ok: false, said: expect.stringContaining("takes your password") });
  expect(answerSubagentQuestion(store, question.id, { choice: "accept", text: null, by: "alex", via: "web", widening: "proved" }, at(20))).toMatchObject({ ok: true, said: "Changed. Maya makes refund_order calls on its own up to amount 75." });
  expect(store.subagentGrant(mate.id, "shop")?.rules["refund_order"]).toEqual({ use: "free", limit: { field: "amount", over: 75 } });
  // Five more over the new limit: it suggests again; "not now" in words is remembered.
  minute = 30;
  for (const amount of [80, 85, 90, 95]) decide(amount);
  decide(120);
  const again = open()[0]!;
  expect(again.rule).toEqual({ use: "free", limit: { field: "amount", over: 125 } });
  expect(answerSubagentQuestion(store, store.subagentQuestionForSuggestion(again.id)!.id, { choice: null, text: "Keep it at 75 until October.", by: "alex", via: "web" }, at(50))).toMatchObject({ ok: true, said: "Left as it is." });
  expect(store.subagentSuggestion(again.id)?.state).toBe("dismissed");
  expect(store.subagentMemories(mate.id, { source: "person" }).map(one => one.text)).toEqual(["About refund_order on shop: Keep it at 75 until October."]);
  // A suggestion made before its rule changed can't be accepted.
  minute = 60;
  for (const amount of [80, 81, 82, 83, 84]) decide(amount);
  const stale = open()[0]!;
  setToolRules(store, mate, "shop", { refund_order: { use: "ask" } }, "alex", at(70));
  expect(answerSubagentQuestion(store, store.subagentQuestionForSuggestion(stale.id)!.id, { choice: "accept", text: null, by: "alex", via: "web", widening: "proved" }, at(71))).toMatchObject({ ok: false, said: "Its rules changed since it suggested this, so nothing was changed." });
  expect(store.subagentSuggestion(stale.id)?.state).toBe("stale");
  expect(store.subagentGrant(mate.id, "shop")?.rules["refund_order"]).toEqual({ use: "ask" });
});

test.each(["revoke", "tighten"] as const)("a refresh whose listing waits never undoes a %s made meanwhile (0.9.73 review round 2, finding 1)", async change => {
  expect(store.subagentGrant(mate.id, "shop")!.rules["lookup_order"]).toEqual({ use: "free" });
  // The listing is old by the next turn; it pauses until the change below is made.
  let resume: () => void = () => {};
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const actions = store.subagentGrant(mate.id, "shop")!.actions;
  const refreshing = refreshGrants(store, mate, new Date(T0.getTime() + 7 * 60 * 60_000), { toolHome: dir, listTools: async () => { await paused; return { ok: true, actions }; } });
  if (change === "revoke") expect(revokeTool(store, mate, "shop", "alex", T0)).toMatchObject({ ok: true });
  else expect(setToolRules(store, mate, "shop", { lookup_order: { use: "never" } }, "alex", T0)).toMatchObject({ ok: true });
  resume();
  await refreshing;
  if (change === "revoke") expect(store.subagentGrant(mate.id, "shop")).toBeNull();
  else expect(store.subagentGrant(mate.id, "shop")!.rules["lookup_order"]).toEqual({ use: "never" });
});

test("a proved grant whose proof lapses while the tool is listed is refused (0.9.73 review round 2, finding 2)", async () => {
  expect(revokeTool(store, mate, "shop", "alex", T0)).toMatchObject({ ok: true });
  let standing = true, resume: () => void = () => {};
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const granting = grantTool(store, mate, "shop", "alex", T0, { toolHome: dir, listTools: async () => { await paused; return { ok: true, actions: [{ name: "lookup_order", about: "", input: null, readOnly: true }] }; } },
    { widening: "proved", stillProved: () => standing });
  standing = false;
  resume();
  expect(await granting).toMatchObject({ ok: false, said: expect.stringContaining("takes your password") });
  expect(store.subagentGrant(mate.id, "shop")).toBeNull();
});
