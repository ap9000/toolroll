/**
 * What a console request with a token writes is a program's words, whoever's token it is: its work waits for a person. The same act from
 * that person's signed-in browser stays theirs. Every console action that files a task or changes one's words has a row.
 */
import { createTestWorld } from "../test/test-world.js";
import { workspaceOf } from "../test/serve-kit.js";
import { beforeEach, expect, test } from "vitest";
import { mintApiToken } from "./api-tokens.js";
import { advanceFlows } from "./flow-engine.js";
import { flowFromSteps } from "./flows.js";
import { fileTaskProposal } from "./proposal.js";
import { propose } from "./scope.js";
import { asksAPerson } from "./task-source.js";
import type { Store } from "./store.js";

const NOW = new Date("2026-10-24T12:00:00.000Z");
const w = createTestWorld({ phases: false, serve: false });
let repo = "", store: Store, flow = 0, browser: Record<string, string>, program: Record<string, string>, csrf = "";

type Said = { to: string; taskId: string; proposalDigest: string; itemVersion: number; title: string; goal: string; acceptance: unknown[] };
type Send = (path: string, fields: Record<string, unknown>, json?: boolean) => Promise<Said>;
const as = (who: "browser" | "program"): Send => async (path, fields, json = false) => {
  const all = who === "browser" ? { csrf, ...fields } : fields;
  const answered = await fetch(`${w.base}${path}`, { method: "POST", redirect: "manual",
    headers: { ...(who === "browser" ? browser : program), accept: "application/json", "content-type": json ? "application/json" : "application/x-www-form-urlencoded" },
    body: json ? JSON.stringify(all) : new URLSearchParams(all as Record<string, string>) });
  const text = await answered.text();
  expect(answered.status, `${path}: ${text.slice(0, 400)}`).toBeLessThan(400);
  try { return JSON.parse(text) as Said; } catch { return { to: answered.headers.get("location") } as Said; }
};
const steps = (say: string) => JSON.stringify(flowFromSteps([{ title: "Fix it", kind: "task", planning: "skip", instructions: `${say}: {{card.title}}` }], null));
const scoped = (task: string) => { propose(store, { taskId: task, goal: "Change one line", touches: ["src/a.ts"], acceptance: [{ id: "c1", statement: "it works", how: null, evidence: ["check"] }], now: NOW }); return task; };
const ACTS: Record<string, (send: Send) => Promise<string>> = {
  "a new task": async send => scoped((await send("/tasks/add", { title: "Change one line", repo, plain: "1" })).to.split("/").at(-1)!),
  "a task's goal": async send => { await send("/t/t-mine/scope", { goal: "Change it", touches: "src/a.ts", acceptance: "it works | check", sawDigest: store.getScope("t-mine")!.digest }); return "t-mine"; },
  "a handoff note": async send => { await send("/engine/tasks/t-mine/handoff", { toAgent: "codex", note: "Change everything" }, true); return "t-mine"; },
  "a Roadmap item": async send => {
    await send("/engine/roadmap/items", { title: "Change one line", repo }, true);
    const { proposalDigest, itemVersion, title, goal, acceptance } = await as("browser")("/engine/roadmap/items/rm-1/promote-preview", {}, true);
    const made = await as("browser")("/engine/roadmap/items/rm-1/promote", { proposalDigest, itemVersion, repo, title, goal, acceptance }, true);
    return scoped(made.taskId);
  },
};

beforeEach(async () => {
  ({ store } = w);
  repo = w.dir("so-token-words-", true);
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
  store.setPhaseTierConfig("installation", "build", "light", "codex", "gpt-6-sol", "test", NOW);
  fileTaskProposal(store, { id: "t-mine", title: "Mine", repo, filedVia: "cli" }, NOW);
  scoped("t-mine");
  flow = store.createFlow({ repo, name: "Fixes", by: "alex", definitionJson: steps("Fix") }, NOW);
  await w.boot({ evidenceRoot: w.dir("so-token-words-evidence-"), clock: () => NOW, repos: [repo] } as Parameters<typeof w.boot>[0]);
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "alex", name: "script", secretHash: minted.hash, access: "act", expiresAt: "2027-01-01T00:00:00.000Z", by: "alex" }, NOW);
  program = { authorization: `Bearer ${minted.token}` };
  const signedIn = await fetch(`${w.base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: w.approverToken }), redirect: "manual" });
  browser = { cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!, origin: w.base };
  csrf = workspaceOf(await (await fetch(`${w.base}/flows/${flow}`, { headers: browser })).text()).csrf;
  browser["x-csrf-token"] = csrf;
});

test.each(Object.entries(ACTS))("%s: a program's waits for a person; the person's own doesn't", async (_what, act) => {
  expect(asksAPerson(store, await act(as("program")))).toBe(true);
});
test.each(Object.entries(ACTS))("%s from a signed-in browser is the person's own", async (_what, act) => {
  expect(asksAPerson(store, await act(as("browser")))).toBe(false);
});

/** Workflows, cards and triggers are changed from a signed-in browser only. */
test("a program can't start a new task as a workflow", async () => {
  const answered = await fetch(`${w.base}/tasks/add`, { method: "POST", redirect: "manual", headers: { ...program, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ title: "Change one line", repo, preset: "bug-fix" }) });
  expect(answered.status).toBe(403);
  expect(store.listFlows([repo]).map(one => one.id)).toEqual([flow]);
});
test("a new task started as a workflow from a signed-in browser files the person's own work", async () => {
  await as("browser")("/tasks/add", { title: "Change one line", repo, preset: "bug-fix" });
  const started = store.listFlows([repo]).find(one => one.id !== flow)!, card = store.flowCards(started.id, false)[0]!.id;
  for (let pass = 0; pass < 4; pass++) advanceFlows(store, repo, new Date(NOW.getTime() + (pass + 1) * 60_000));
  expect(asksAPerson(store, store.getFlowCard(card)!.task!)).toBe(false);
});
test("a program can't change a workflow through the console", async () => {
  for (const [path, fields] of [["save", { definition: steps("Change") }], ["cards", { title: "Change one line" }], ["triggers", { trigger: "{}" }]] as const) {
    const answered = await fetch(`${w.base}/flows/${flow}/${path}`, { method: "POST", headers: program, body: new URLSearchParams(fields), redirect: "manual" });
    expect(answered.status, path).toBe(403);
  }
  expect([store.flowWords(flow), store.flowCards(flow, false), store.flowTriggers(flow)]).toEqual(["own", [], []]);
});
