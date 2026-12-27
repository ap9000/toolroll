import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printed, sayWorld, SAY_NOW, wrote, type SayWorld } from "../test/say-world.js";
import { fillFlowText, FLOW_TEMPLATES, flowFromSteps } from "./flows.js";
import { saveWorkflowEdit } from "./workflow-edit.js";
import type { SaidReply } from "./workflow-try.js";

let dir: string, world: SayWorld;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "so-say-"))); world = sayWorld(dir); });
afterEach(() => { world.close(); rmSync(dir, { recursive: true, force: true }); });

const thanks = { kind: "email", set: { "email.to": "{{card.email}}", "email.subject": "Re: {{card.title}}", "email.body": "{{stage.write}}" } };
function blocksOf(reply: SaidReply) {
  if (reply.state !== "blocks") throw Error(JSON.stringify(reply));
  return reply;
}
const said = (reply: SaidReply) => reply.state === "cant" || reply.state === "question" ? reply.said : reply.state;

describe("a said step", () => {
  test("comes back as an ordinary block, filled in from the newest request", async () => {
    world.claude({ blocks: [thanks] });
    const reply = blocksOf(await world.say("Email them the reply"));
    expect(reply.example).toBe("Using Priya’s request, “Refund for order 42?”");
    expect(reply.blocks).toEqual([{
      stage: expect.objectContaining({ kind: "email", title: "Send an email", instructions: "Email them the reply",
        email: { to: "{{card.email}}", subject: "Re: {{card.title}}", body: "{{stage.write}}" } }),
      shown: [{ label: "To", path: "email.to", text: "priya@example.com", saved: "{{card.email}}" }, { label: "Subject", path: "email.subject", text: "Re: Refund for order 42?", saved: "Re: {{card.title}}" },
        { label: "Email", path: "email.body", text: "[what “Write the reply” made]", saved: "{{stage.write}}" }],
    }]);
  });

  test("runs nothing and saves nothing, and the cost is on Spend", async () => {
    const before = [world.store.getFlow(world.flow), world.store.getFlowCard(world.card)];
    world.claude({ blocks: [thanks] });
    await world.say("Email them the reply");
    expect([world.store.getFlow(world.flow), world.store.getFlowCard(world.card)]).toEqual(before);
    expect(world.store.handle.prepare("SELECT kind, provider, cost_usd FROM side_spend").all()).toEqual([{ kind: "draft", provider: "claude", cost_usd: 0.01 }]);
  });

  test("two blocks: the text is written each time and then sent, and a second turn writes it for the example", async () => {
    world.writesAndSends("Say in one line that {{card.title}} came in.");
    world.writes(async () => wrote("  A refund question came in for order 42.\n"));
    const { blocks } = blocksOf(await world.say("Tell the team what came in"));
    expect(blocks.map(one => one.shown)).toEqual([
      [{ label: "Written for this example", text: "A refund question came in for order 42." },
        { label: "What Claude should write", path: "instructions", text: "Say in one line that Refund for order 42? came in.", saved: "Say in one line that {{card.title}} came in." }],
      [{ label: "Message", path: "message", text: "A refund question came in for order 42.", saved: `{{stage.${String(blocks[0]!.stage["id"])}}}` }],
    ]);
    expect(blocks[0]!.stage["instructions"]).toBe("Say in one line that {{card.title}} came in.");
    expect(blocks[1]!.stage["instructions"]).toBe("Tell the team what came in");
    expect(world.drafts[0]!.prompt).toContain("WHAT TO WRITE\nSay in one line that Refund for order 42? came in.");
  });

  test("the block can still be kept when nothing could be written for the example", async () => {
    world.writesAndSends("Say in one line that {{card.title}} came in.");
    for (const result of [{ ...wrote(""), code: 1 }, wrote(" "), { ...wrote("x"), timedOut: true }]) {
      world.writes(async () => result);
      const { blocks } = blocksOf(await world.say("Tell the team what came in"));
      expect(blocks.map(one => one.shown[0]!.text)).toEqual(["Claude didn’t write this one. The block is still ready to keep.", "[what “Write something” made]"]);
    }
  });

  test("everything Claude wrote is shown, to its last word", async () => {
    const long = "word ".repeat(390) + "last";
    for (const [block, shown] of [
      [{ kind: "report", set: { instructions: long } }, [{ label: "What the agent should do", path: "instructions", text: long }]],
      [{ kind: "choose", title: "Is it right?", set: { options: '[{"label":"Send"},{"label":"Refund"}]' } }, [{ label: "Question", path: "title", text: "Is it right?" }, { label: "Buttons", path: "options", text: "Send\nRefund" }, { label: "Who decides", text: "The request's owner, or the workflow's" }]],
      [{ kind: "sort", set: { "sort.question": "Urgent?", "sort.answers": '[{"answer":"Yes","means":"Today"},{"answer":"No","means":"Later"}]' } },
        [{ label: "Question", path: "sort.question", text: "Urgent?" }, { label: "Answers", path: "sort.answers", text: "Yes: Today\nNo: Later" }]],
    ] as const) {
      world.claude({ blocks: [block] });
      expect(blocksOf(await world.say("Look at it")).blocks[0]!.shown).toEqual(shown);
    }
    world.claude({ blocks: [{ kind: "report", set: { instructions: long + "word ".repeat(30) } }] });
    expect(said(await world.say("Look at it"))).toMatch(/^That didn’t turn into a step/);
  });

  test("a kept block saves as it was shown, with the person's words, and a Lead's edit keeps them", async () => {
    world.claude({ blocks: [thanks] });
    const [block] = blocksOf(await world.say("Email them the reply")).blocks;
    const selection = world.workflow();
    const write = selection.edit.stages.find(one => (one as { id: string }).id === "write") as Record<string, unknown>;
    const stage = { ...block!.stage, next: write["next"] } as { id: string; next: string };
    write["next"] = stage.id;
    selection.edit.stages.push(stage);
    expect(saveWorkflowEdit(world.store, world.person("sam"), selection, SAY_NOW)).toMatchObject({ said: "Saved." });
    const saved = JSON.parse(world.store.getFlow(world.flow)!.definitionJson);
    expect(saved.stages.find((one: { id: string }) => one.id === stage.id)).toMatchObject({ instructions: "Email them the reply", email: { to: "{{card.email}}" } });
    const edited = flowFromSteps([{ id: stage.id, title: "Send an email", kind: "email", subject: "Hello" }], saved);
    expect(edited.stages[0]).toMatchObject({ instructions: "Email them the reply", email: { subject: "Hello", to: "{{card.email}}" } });
  });

  test("with no request yet, the example says it is made up", async () => {
    const { start, stages } = FLOW_TEMPLATES.find(one => one.id === "coding")!.definition;
    const workflow = { ...world.workflow(), id: "t-coding", revision: 1, edit: { name: "Coding workflow", owner: "sam", start, stages: structuredClone(stages) as unknown[] } };
    world.claude({ blocks: [{ kind: "notify", set: { message: "New: {{card.title}}" } }] });
    const reply = blocksOf(await world.say("Tell the team", { workflow, after: null }));
    expect(reply.example).toBe("Using a made-up example");
    expect(reply.blocks[0]!.shown).toEqual([{ label: "Message", path: "message", text: "New: The export is slow", saved: "New: {{card.title}}" }]);
  });

  test("what is filled in is what a run fills in, with an address encoded and JSON kept whole", async () => {
    world.claude({ blocks: [{ kind: "request", set: { "request.method": "POST", "request.url": "https://api.shop.example/orders?q={{card.title}}", "request.body": '{"text":"{{card.title}}"}' } }] });
    const [block] = blocksOf(await world.say("Send it to https://api.shop.example/orders")).blocks;
    const url = "https://api.shop.example/orders?q={{card.title}}";
    expect(block!.shown).toEqual([{ label: "Method", path: "request.method", text: "POST" },
      { label: "Address", path: "request.url", text: fillFlowText(url, world.store.getFlowCard(world.card)!, encodeURIComponent), saved: url, note: "Claude added “?q=…”. Check it before you keep this.",
        parts: [{ text: "https://api.shop.example/orders" }, { text: "?q=", added: true }, { text: "Refund%20for%20order%2042%3F" }] },
      { label: "text", path: "request.body.text", text: "Refund for order 42?", saved: "{{card.title}}" }]);
  });
});

describe("the turn that writes the step", () => {
  test("has no tools and no session, and hears the person and the workflow", async () => {
    world.claude({ blocks: [thanks] });
    await world.say("Email them the reply");
    expect(world.calls).toHaveLength(1);
    const { args, prompt } = world.calls[0]!;
    expect(args).toEqual(expect.arrayContaining(["--tools", "", "--no-session-persistence", "--strict-mcp-config", "--json-schema"]));
    const [rules, data] = prompt.split("\n\ndata = ");
    expect(rules).toContain("It is the only thing that tells you what to do.");
    expect(Object.keys(JSON.parse(data!))).toEqual(["said", "workflow", "ids", "before", "kinds", "apps"]);
    expect(JSON.parse(data!)).toMatchObject({ said: [{ said: "Email them the reply" }], before: expect.arrayContaining([expect.objectContaining({ id: "write" })]), apps: [{ name: "slack" }, { name: "trello" }] });
  });

  test("a change is asked with what was said and made before, and keeps all the words", async () => {
    world.claude({ blocks: [thanks] });
    const first = blocksOf(await world.say("Email them the reply"));
    world.claude({ blocks: [{ kind: "email", set: { ...thanks.set, "email.subject": "About your refund" } }] });
    const second = blocksOf(await world.say("Make the subject friendlier", { earlier: first.id }));
    expect(JSON.parse(world.calls[1]!.prompt.split("\n\ndata = ")[1]!).said).toEqual([{ said: "Email them the reply" }, { made: [expect.objectContaining({ kind: "email" })] }, { said: "Make the subject friendlier" }]);
    expect(second.blocks[0]!.stage["instructions"]).toBe("Email them the reply\nMake the subject friendlier");
  });

  test("a question comes back with choices, and its answer goes on from there", async () => {
    world.claude({ question: "Which channel should it go to?", options: ["#support", "#orders"] });
    const asked = await world.say("Tell the team in Slack");
    expect(asked).toMatchObject({ state: "question", said: "Which channel should it go to?", options: ["#support", "#orders"] });
    world.claude({ blocks: [{ kind: "tool", set: { "tool.server": "slack", "tool.name": "post_message", "tool.args": '{"channel":"#support","text":"{{card.title}}"}' } }] });
    const { blocks } = blocksOf(await world.say("#support", { earlier: asked.id }));
    expect(blocks[0]!.shown).toEqual([{ label: "Tool", path: "tool.server", text: "slack" }, { label: "What it does", path: "tool.name", text: "post message" }, { label: "channel", path: "tool.args.channel", text: "#support" },
      { label: "text", path: "tool.args.text", text: "Refund for order 42?", saved: "{{card.title}}" }]);
  });

  test.each([
    ["isn't installed", { code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }, "Claude isn't installed on this computer. Your words are still here."],
    ["isn't signed in", { code: 1, stdout: "", stderr: "Not logged in", timedOut: false, notFound: false }, "Claude isn't signed in on this computer. Your words are still here."],
    ["takes too long", { code: 1, stdout: "", stderr: "", timedOut: true, notFound: false }, "Claude didn’t answer. Try again."],
    ["answers in another shape", printed({ answer: "blocks" }), "That didn’t turn into a step that can be saved. Say it another way, or pick a block."],
  ])("when Claude %s", async (_when, result, words) => {
    world.claude(async () => result);
    expect(said(await world.say("Email them"))).toBe(words);
  });

  test("a missing app and a step nothing can do each say so, and nothing fitting offers two that might", async () => {
    world.claude({ app: "Notion" });
    expect(said(await world.say("Add it to Notion"))).toBe("Notion isn’t connected to this project. Connect it in Settings, then send this again.");
    world.claude({ why: "One email can’t go to each customer on its own." });
    expect(await world.say("Email each customer")).toMatchObject({ state: "cant", said: "One email can’t go to each customer on its own.", offers: ["report", "task"] });
  });

  test("email that isn't set up is said, not made", async () => {
    world.close();
    rmSync(dir, { recursive: true, force: true });
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-say-")));
    world = sayWorld(dir, { email: false });
    world.claude({ blocks: [thanks] });
    expect(said(await world.say("Email them"))).toBe("Connect email in Settings first.");
  });
});

/** What both apps decode (WorkflowSayTests.swift), one of each state. */
test("the replies the apps are tested with are the real ones", async () => {
  const replies: Record<string, unknown> = {};
  const keep = async (name: string, said: string, given?: Parameters<typeof world.claude>[0]) => {
    if (given) world.claude(given);
    const reply = await world.say(said), ids = "blocks" in reply ? reply.blocks.map(one => String(one.stage["id"])) : [];
    replies[name] = JSON.parse(ids.reduce((text, id, n) => text.replaceAll(id, `step-${n + 1}`), JSON.stringify({ ...reply, id: name })));
  };
  world.writesAndSends("Say in one line that {{card.title}} came in.");
  await keep("message", "Tell the team what came in");
  await keep("address", "Send it to https://hooks.shopworks.dev/in", { blocks: [{ kind: "request", set: { "request.method": "POST", "request.url": "https://hooks.shopworks.dev/in/orders", "request.body": '{"text":"{{card.title}}"}' } }] });
  await keep("approval", "Ask first", { blocks: [{ kind: "approval", title: "Refund this customer?" }] });
  await keep("choice", "Give me the choice", { blocks: [{ kind: "choose", title: "Refund it?", set: { options: '[{"label":"Yes"},{"label":"No"}]' } }] });
  await keep("question", "Tell the team in Slack", { question: "Which channel should it go to?", options: ["#support", "#orders"] });
  await keep("cant", "Email each customer", { why: "One block can’t send each person their own email." });
  expect(replies).toEqual(JSON.parse(readFileSync("test/fixtures/workflow-say.json", "utf8")));
});

describe("an answer that can't be kept is never shown as a block", () => {
  const wrong = "That didn’t turn into a step that can be saved. Say it another way, or pick a block.";
  test.each([
    ["no blocks at all", [{ kind: "teleport" }]],
    ["three blocks", [thanks, thanks, thanks]],
    ["a script", [{ kind: "check", set: { script: "deploy" } }]],
    ["a merge", [{ kind: "pull-request", set: { merge: "Merge (squash)" } }]],
    ["a header", [{ kind: "request", set: { "request.method": "GET", "request.url": "https://api.shop.example", "request.headers": '[{"name":"X","value":"y"}]' } }]],
    ["a way of its own", [{ kind: "email", set: { ...thanks.set, next: "done" } }]],
    ["nothing in it", [{ kind: "notify" }]],
    ["words over the limit", [{ kind: "notify", set: { message: "x".repeat(1_001) } }]],
    ["hidden characters", [{ kind: "notify", set: { message: "Hi\u202ethere" } }]],
    ["a step that isn't there", [{ kind: "notify", set: { message: "{{stage.gone}}" } }]],
    ["a choice that isn't offered", [{ kind: "approval", set: { approver: "eve" } }]],
  ])("%s", async (_name, blocks) => {
    world.claude({ blocks });
    expect(said(await world.say("Send it to https://api.shop.example"))).toBe(wrong);
  });
});

describe("who and when", () => {
  test("words are checked before Claude hears any of them", async () => {
    for (const [words, refusal] of [["", "Say what should happen next."], ["x".repeat(1_001), "Say it in up to 1,000 characters."], ["Send\u202e it", "Remove hidden characters from what you wrote."]])
      expect(() => world.tries.say(world.person("sam"), world.ask(words!))).toThrow(refusal!);
    expect(world.calls).toHaveLength(0);
  });

  test("only one who may save this workflow, as it is now", async () => {
    world.claude({ blocks: [thanks] });
    const stale = world.workflow();
    world.store.saveFlow(world.flow, { name: "Customer replies", definitionJson: world.store.getFlow(world.flow)!.definitionJson, by: "sam", sawRevision: 1 }, SAY_NOW);
    expect(() => world.tries.say(world.person("sam"), world.ask("Email them", { workflow: stale }))).toThrow(/Someone else changed/);
    const who = world.person("sam");
    expect(() => world.tries.say({ ...who, repos: [] }, world.ask("Email them"))).toThrow("Sign in again.");
    expect(world.calls).toHaveLength(0);
  });

  test("something else that couldn't be saved comes first, before any cost", () => {
    const broken = world.workflow();
    Object.assign(broken.edit.stages.find(one => (one as { id: string }).id === "write") as object, { instructions: "" });
    expect(() => world.tries.say(world.person("sam"), world.ask("Email them", { workflow: broken }))).toThrow(/^Put this right first\. Write the reply/);
    expect(world.calls).toHaveLength(0);
  });

  test("a budget that is used up and a policy without Claude hold it", () => {
    const { store } = world;
    store.recordProviderBilling("claude", "api-key", SAY_NOW);
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "operator", SAY_NOW);
    store.recordDraftSpend({ repo: world.repo, model: null, costUsd: 2 }, SAY_NOW);
    expect(() => world.tries.say(world.person("sam"), world.ask("Email them"))).toThrow(/budget.*Raise it on Spend to go on\./i);
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 100_000_000, hardStop: true }, "operator", SAY_NOW);
    store.setOrgPolicy({ providers: ["codex"], models: null, tools: null, ceiling: "escalated" }, "operator", SAY_NOW);
    expect(() => world.tries.say(world.person("sam"), world.ask("Email them"))).toThrow(store.agentPolicyRefusal("claude", "default")!);
    expect(world.calls).toHaveLength(0);
  });

  test("an answer is for the one who asked, for the workflow as it was, and for a few minutes", async () => {
    world.claude({ blocks: [thanks] });
    const reply = await world.say("Email them");
    expect(() => world.tries.say(world.person("operator"), { id: reply.id })).toThrow("That was a while ago. Say it again.");
    expect(world.tries.say(world.person("sam"), { id: reply.id })).toEqual(reply);
    world.store.saveFlow(world.flow, { name: "Customer replies", definitionJson: world.store.getFlow(world.flow)!.definitionJson, by: "sam", sawRevision: 1 }, SAY_NOW);
    expect(() => world.tries.say(world.person("sam"), { id: reply.id })).toThrow(/Someone else changed/);
    world.later(15 * 60_000);
    expect(() => world.tries.say(world.person("sam"), { id: reply.id })).toThrow("That was a while ago. Say it again.");
  });

  test("every turn that ran is on Spend, stopped and failed ones too, and one that never ran isn't", async () => {
    const costs = () => world.store.handle.prepare("SELECT cost_usd FROM side_spend ORDER BY id").all().map(row => row["cost_usd"]);
    world.writesAndSends("Say in one line that {{card.title}} came in.");
    await world.say("Tell the team what came in");
    expect(costs()).toEqual([0.01, 0.02]);
    world.writes(async () => ({ ...wrote("half", 0.03), code: 1 }));
    await world.say("Tell the team what came in");
    expect(costs().slice(2)).toEqual([0.01, 0.03]);
    // Stopped: what it cost isn't known, which Spend doesn't take for nothing.
    world.claude(call => new Promise(done => world.calls[call - 1]!.signal!.addEventListener("abort", () => { done({ ...printed(null), code: 1, stdout: "" }); })));
    const { id } = world.tries.say(world.person("sam"), world.ask("Email them"));
    world.tries.say(world.person("sam"), { id, stop: true });
    await expect.poll(() => costs().slice(4)).toEqual([null]);
    world.claude(async () => { throw Error("gone"); });
    expect(said(await world.say("Email them"))).toBe("Claude didn’t answer. Try again.");
    world.claude(async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }));
    await world.say("Email them");
    expect(costs().slice(4)).toEqual([null, null]);
  });

  test("a budget that the first turn used up holds the second", async () => {
    const { store } = world;
    store.recordProviderBilling("claude", "api-key", SAY_NOW);
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "operator", SAY_NOW);
    world.writesAndSends("Say in one line that {{card.title}} came in.");
    const { blocks: [first] } = blocksOf(await (async () => { store.recordDraftSpend({ repo: world.repo, model: null, costUsd: 0.995 }, SAY_NOW); return world.say("Tell the team what came in"); })());
    expect(first!.shown[0]!.text).toBe("Claude didn’t write this one. The block is still ready to keep.");
    expect(world.drafts).toHaveLength(0);
  });

  test("stopping it, or saying something else, ends the turn that was running", () => {
    world.claude(() => new Promise(() => {}));
    const first = world.tries.say(world.person("sam"), world.ask("Email them"));
    const second = world.tries.say(world.person("sam"), world.ask("Tell the team"));
    expect(world.calls.map(one => one.signal?.aborted)).toEqual([true, false]);
    expect(() => world.tries.say(world.person("sam"), { id: first.id })).toThrow("That was a while ago. Say it again.");
    world.tries.say(world.person("sam"), { id: second.id, stop: true });
    expect(world.calls[1]!.signal?.aborted).toBe(true);
  });
});
