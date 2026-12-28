/**
 * A step that may have gone through, and the path its author drew for a failure: the card takes it only when it can't
 * come back to the step with nobody deciding (flow-return.ts). Each workflow here is run for nineteen passes, two hours
 * apart, so every wait and time limit on the way runs out; what counts is how often something went out.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { run as exec, type ExecResult } from "./exec.js";
import { saveEmailSettings } from "./flow-actions.js";
import { advanceFlows } from "./flow-engine.js";
import { saveScript } from "./flow-scripts.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";
import { addFlowTriggerTo, runFlowTriggers, setFlowTriggerOn } from "./flow-triggers.js";
import { addToolTo, validateToolSpec } from "./project-tools.js";

const T0 = new Date("2026-09-25T09:00:00.000Z"), PASSES = 19;
const silent: ExecResult = { code: 1, stdout: "", stderr: "", timedOut: true, notFound: false };
const ok: ExecResult = { ...silent, code: 0, timedOut: false };
let root: string, dir: string, repo: string, store: Store, sent: number;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-flow-return-")));
  [dir, repo, sent] = [join(root, "state"), join(root, "shop"), 0];
  mkdirSync(repo);
  store = openStore(join(dir, "orders.db"));
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  saveEmailSettings(dir, { host: "127.0.0.1", port: "2525", secure: undefined, user: "", from: "team@shop.example", password: "" });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

type Drawn = Record<string, unknown> & { id: string; kind: string };
const step = (id: string, kind: string, rest: Record<string, unknown> = {}): Drawn => ({ id, title: id, kind, zone: {}, instructions: null, next: null, onFail: null, ...rest });
const draft = (next: string) => step("draft", "draft", { instructions: "Say what changed.", next });
const email = (onFail: string | null) => step("send", "email", { email: { to: "priya@example.com", subject: "Hi", body: "Done." }, next: "done", onFail });
const DONE = step("done", "done");
const flowOf = (name: string, steps: Drawn[]) => store.createFlow({ repo, name, by: "alex", definitionJson: JSON.stringify({ version: 1, start: steps[0]!.id, stages: steps }) }, T0);
const follow = (flow: number, source: number, when: string, zone: string): void => {
  const made = addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "flow", flow: source, when, zone }, "alex", T0, dir);
  if (!made.ok) throw new Error(made.message);
};
/** Everything that goes out is taken, and nothing ever answers. */
const io = (): StepIo => {
  const never = <T>(answer: T) => async (): Promise<T> => { sent++; return answer; };
  return { gh: never(silent), git: exec, shell: never(silent), fetch: async () => { sent++; throw new Error("socket hang up"); }, dir, scratch: join(dir, "scratch"), base: "main", toolHome: dir, fenceAvailable: () => true,
    mail: never({ ok: false as const, said: "The mail server stopped answering while it took the email.", permanent: false, unanswered: true as const }),
    callTool: never({ ok: false as const, problem: "It did not answer within 120 seconds.", unanswered: true as const }),
    draft: async () => ({ ok: true, text: "It changed.", ms: 1 }) };
};
/** One card from the workflow's first step, and what became of it. */
async function run(flow: number, stage = "draft") {
  const card = store.addFlowCard({ flow, title: "Tidy up", description: null, stage, by: "GitHub", byKind: "automation", source: { kind: "github", label: "GitHub issue #13", url: "https://github.com/acme/shop/issues/13" } }, T0);
  for (let pass = 1; pass <= PASSES; pass++) {
    const now = new Date(T0.getTime() + pass * 2 * 60 * 60_000);
    await runFlowTriggers(store, repo, now, { gh: async () => ok, fetch, dir });
    advanceFlows(store, repo, now);
    await runFlowSteps(store, repo, now, io());
  }
  const { stage: at, waiting } = store.getFlowCard(card)!;
  return { sent, at, waiting: waiting ?? "" };
}
const STAYS = { sent: 1, at: "send", waiting: expect.stringContaining("Toolroll can't tell whether the email went out.") as string };
const COMES_BACK = expect.stringContaining("Its “If it fails” path can come back here with nobody deciding, so the card stayed.") as string;

test("Draft → Email → Draft: an email that may have gone out is sent once in nineteen passes, and its person is asked", async () => {
  expect(await run(flowOf("Loop", [draft("send"), email("draft"), DONE]))).toEqual({ ...STAYS, waiting: COMES_BACK });
  expect(store.listNotifications("all").map(one => [one.recipient, one.subject])).toEqual([["alex", "Loop: Did send finish for “Tidy up”?"]]);
});

describe("the same loop, whatever may have gone through", () => {
  test.each([
    ["request", { request: { method: "POST", url: "https://desk.example/x", headers: {}, body: "x=1" } }],
    ["update", { message: "Fixed." }],
    ["tool", { tool: { server: "shop", name: "refund_order", args: "{}" } }],
    ["check", { script: "publish" }],
  ])("a %s step", async (kind, rest) => {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed", "--allow-empty"]);
    saveScript(store, repo, { name: "publish", about: "Publishes", body: "echo out" }, "alex", T0);
    addToolTo(store, repo, validateToolSpec({ name: "shop", command: process.execPath, args: ["none.mjs"], secrets: [], about: "The shop" }), "test", "alex", T0, { home: dir });
    expect(await run(flowOf("Loop", [draft("act"), step("act", kind, { ...rest, next: "done", onFail: "draft" }), DONE]))).toEqual({ sent: 1, at: "act", waiting: COMES_BACK });
  });
});

describe("ways back with nobody deciding: the card stays and asks", () => {
  test.each<[string, Drawn[]]>([
    ["to the step itself", [draft("send"), email("send"), DONE]],
    ["a longer loop, through a message and a wait", [draft("send"), email("tell"), step("tell", "notify", { message: "Trouble", next: "pause" }), step("pause", "wait", { wait: { for: "time", minutes: 10 }, next: "draft" }), DONE]],
    ["one answer of a sort", [draft("send"), email("sort"), step("sort", "sort", { sort: { question: "What now?", answers: [{ answer: "Stop", to: "done" }, { answer: "Again", to: "draft" }] } }), DONE]],
    ["a wait for a reply that never comes", [draft("send"), email("reply"), step("reply", "wait", { wait: { for: "reply", minutes: 60 }, next: "done", onFail: "draft" }), DONE]],
    ["a person's step whose time limit moves the card on", [draft("send"), email("hold"), step("hold", "inbox", { limit: { minutes: 60, to: "draft" } }), DONE]],
    ["an approval a subagent may give", [draft("send"), email("look"), step("look", "approval", { subagent: "maya", next: "draft", onFail: "done" }), DONE]],
  ])("%s", async (_name, steps) => {
    expect(await run(flowOf("Loop", steps))).toEqual({ ...STAYS, waiting: COMES_BACK });
  });
});

describe("no way back without a person: the card takes the path its author drew", () => {
  test.each<[string, Drawn[], string]>([
    ["a path that ends", [draft("send"), email("tell"), step("tell", "notify", { message: "Trouble", next: "over" }), step("over", "done"), DONE], "over"],
    ["a loop a person's approval breaks", [draft("send"), email("look"), step("look", "approval", { next: "draft", onFail: "draft" }), DONE], "look"],
    ["a loop a person's choice breaks", [draft("send"), email("pick"), step("pick", "choose", { options: [{ label: "Again", to: "draft" }, { label: "Stop", to: "done" }] }), DONE], "pick"],
    ["a loop a person's inbox breaks", [draft("send"), email("hold"), step("hold", "inbox", { next: "draft" }), DONE], "hold"],
  ])("%s", async (_name, steps, at) => {
    expect(await run(flowOf("Path", steps))).toMatchObject({ sent: 1, at });
  });
});

describe("a way back through another workflow", () => {
  const first = () => flowOf("First", [draft("send"), email("trouble"), step("trouble", "done"), DONE]);
  const second = () => flowOf("Second", [step("begin", "notify", { message: "Again", next: "end" }), step("end", "done")]);

  test("one that starts from the path and starts this one again: the card stays; one that only starts from it: the path is taken", async () => {
    const flow = first(), other = second();
    follow(other, flow, "trouble", "begin");
    follow(flow, other, "end", "draft");
    expect(await run(flow)).toEqual({ ...STAYS, waiting: COMES_BACK });
    store.updateFlowTrigger(store.flowTriggers(flow)[0]!.id, { state: "removed" }, T0);
    sent = 0;
    expect(await run(flow)).toMatchObject({ sent: 1, at: "trouble" });
  });

  test("a paused one counts: turned on again, it catches up", async () => {
    const flow = first(), other = second();
    follow(other, flow, "trouble", "begin");
    follow(flow, other, "end", "draft");
    setFlowTriggerOn(store, store.flowTriggers(other)[0]!, false, T0, "alex");
    expect(await run(flow)).toEqual({ ...STAYS, waiting: COMES_BACK });
  });

  test("one whose drawing or trigger can't be read: it can't be told, so the card stays", async () => {
    for (const [definitionJson, configOf] of [["{}", (flow: number) => ({ kind: "flow", flow, when: "trouble", zone: null })], [null, () => ({})]] as const) {
      const flow = first(), other = definitionJson === null ? second() : store.createFlow({ repo, name: "Unread", by: "alex", definitionJson }, T0);
      const id = store.addFlowTrigger({ flow: other, kind: "flow", configJson: JSON.stringify(configOf(flow)), hookHash: null, cursor: "0", nextAt: null, by: "alex" }, T0);
      sent = 0;
      expect(await run(flow)).toEqual({ ...STAYS, waiting: COMES_BACK });
      store.updateFlowTrigger(id, { state: "removed" }, T0);
    }
  });
});
