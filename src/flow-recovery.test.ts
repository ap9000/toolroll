/**
 * What becomes of a workflow step whose worker stopped, one rule at a time (flow-recovery.ts): how often it is tried
 * again, who may take it up, what it is judged by, and that nothing goes out from a worker that lost it. The whole
 * workflow, killed at every point, is in flow-crash.slow.test.ts.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { run as exec, type ExecResult } from "./exec.js";
import type { Runner } from "./backend.js";
import { flowFromSteps } from "./flows.js";
import { saveEmailSettings } from "./flow-actions.js";
import { saveScript } from "./flow-scripts.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";

const T0 = new Date("2026-09-25T09:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const ok: ExecResult = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
let root: string, dir: string, repo: string, store: Store;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-flow-recovery-")));
  [dir, repo] = [join(root, "state"), join(root, "shop")];
  mkdirSync(repo);
  store = openStore(join(dir, "orders.db"));
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  saveEmailSettings(dir, { host: "127.0.0.1", port: "2525", secure: undefined, user: "", from: "team@shop.example", password: "" });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const stopped = <T>() => new Promise<T>(() => { /* its worker never comes back: what a killed one leaves in the database */ });
const io = (extra: Partial<StepIo> = {}): StepIo => ({ gh: async () => ok, git: exec, shell: async () => ok, fetch: vi.fn() as unknown as typeof fetch, dir, scratch: join(dir, "scratch"), base: "main", fenceAvailable: () => true, ...extra });
const drawing = (steps: Parameters<typeof flowFromSteps>[0]) => JSON.stringify(flowFromSteps(steps, null));
const flowOf = (steps: Parameters<typeof flowFromSteps>[0]) => store.createFlow({ repo, name: "Ship it", definitionJson: drawing(steps), by: "alex" }, T0);
const redraw = (flow: number, steps: Parameters<typeof flowFromSteps>[0], minute: number) => expect(store.saveFlow(flow, { name: "Ship it", definitionJson: drawing(steps), sawRevision: store.getFlow(flow)!.revision, by: "alex" }, at(minute))).toBe(true);
const cardIn = (flow: number, stage: string) => store.addFlowCard({ flow, title: "Tidy up", description: null, stage, by: "alex", byKind: "person" }, T0);
const INBOX = { title: "Inbox", kind: "inbox" as const };
const DRAFT = { id: "write", title: "Write it", kind: "draft" as const, instructions: "Say what changed." };
const EMAIL = { id: "send", title: "Send it", kind: "email" as const, to: "priya@example.com", subject: "Hi", body: "Done." };
/** A pass whose worker is stopped in the middle of the step: `begun` says it got that far. */
async function stopIn(minute: number, extra: (begun: () => void) => Partial<StepIo>): Promise<void> {
  await new Promise<void>(begun => { void runFlowSteps(store, repo, at(minute), io(extra(begun))); });
}
const asked = () => store.listNotifications("all").map(sent => [sent.recipient, sent.subject, sent.body]);

test("only stops count toward giving up, not tries that ended by themselves; the fourth in a row asks, and stops don't use up its tries", async () => {
  const card = cardIn(flowOf([INBOX, DRAFT]), "write");
  const stop = (minute: number) => stopIn(minute, begun => ({ draft: () => { begun(); return stopped(); } }));
  const hiccup = (minute: number) => runFlowSteps(store, repo, at(minute), io({ draft: async () => ({ ok: false, said: "Claude is busy.", ms: 1 }) }));
  await stop(1);
  await hiccup(5);
  expect(store.getFlowCard(card)!.waiting).toBe("Claude is busy. Trying again in 5 minutes.");
  // Three tries by now, one of them a stop. Each of these is one more: 4, 5 and 6 tries, 1, 2 and 3 stops in a row.
  for (const minute of [11, 15, 19]) await stop(minute);
  expect(store.getFlowCard(card)!.waiting).toBe("Toolroll restarted. This step is running again.");
  expect(asked()).toEqual([]);
  await stop(23);
  const draft = vi.fn(async () => ({ ok: true as const, text: "It changed.", ms: 1 }));
  for (const minute of [27, 31]) await runFlowSteps(store, repo, at(minute), io({ draft }));
  const said = "Toolroll stopped 4 times in a row in the middle of this step, so it isn't trying again. Look at the step, then use Move on the card: to another step and back.";
  expect(store.getFlowCard(card)).toMatchObject({ stage: "write", waiting: said });
  expect(asked()).toEqual([["alex", "Ship it: Did Write it finish for “Tidy up”?", said]]);
  expect(draft).not.toHaveBeenCalled();
});

test("a stop between failed tries isn't one of them: the third that fails is the last, and the card says three", async () => {
  const card = cardIn(flowOf([INBOX, DRAFT]), "write"), tries = vi.fn(async () => ({ ok: false as const, said: "Claude is busy.", ms: 1 }));
  const fails = async (minute: number) => { await runFlowSteps(store, repo, at(minute), io({ draft: tries })); return store.getFlowCard(card)!.waiting; };
  const stop = (minute: number) => stopIn(minute, begun => ({ draft: () => { begun(); return stopped(); } }));
  await stop(1);
  expect(await fails(5)).toBe("Claude is busy. Trying again in 5 minutes.");
  await stop(11);
  expect(await fails(15)).toBe("Claude is busy. Trying again in 15 minutes.");
  expect(store.flowStepRun(card, 1)!.result).toBe("Claude is busy. (Try 2 of 3 didn't work.)");
  expect(await fails(31)).toBe("Claude is busy. It didn't work after three tries. Fix it, then move the card to try again.");
  expect(tries).toHaveBeenCalledTimes(3);
});

test("a step is left alone when its worker spoke up between the look and the lock", async () => {
  cardIn(flowOf([INBOX, EMAIL]), "send");
  await stopIn(1, begun => ({ mail: () => { begun(); return stopped(); } }));
  const other = openStore(join(dir, "orders.db")), transact = store.transact.bind(store);
  try {
    // The worker's word arrives just as this pass asks for the write lock.
    const lock = vi.spyOn(store, "transact").mockImplementation(body => { other.holdFlowStep(1, 1, 1, at(12)); return transact(body); });
    await runFlowSteps(store, repo, at(10), io());
    expect(lock).toHaveBeenCalled();
    expect(store.flowStepRun(1, 1)).toMatchObject({ state: "running", attempts: 1 });
    expect(asked()).toEqual([]);
  } finally { other.close(); }
});

test("a step taken up is judged by what was running, whatever the drawing says by now", async () => {
  const flow = flowOf([INBOX, EMAIL]), card = cardIn(flow, "send"), draft = vi.fn(async () => ({ ok: true as const, text: "Hi", ms: 1 }));
  await stopIn(1, begun => ({ mail: () => { begun(); return stopped(); } }));
  redraw(flow, [INBOX, { ...DRAFT, id: "send", title: "Send it" }], 2);
  await runFlowSteps(store, repo, at(5), io({ draft }));
  expect(store.getFlowCard(card)!.waiting).toBe("Toolroll stopped in the middle of this step. Toolroll can't tell whether the email went out. Check your sent mail, then use Move on the card: to the next step if it did, or to another step and back to send it again.");
  expect(draft).not.toHaveBeenCalled();
  // The same kind, but it changed something then and only reads now.
  const call = (method: "GET" | "POST") => [INBOX, { id: "call", title: "Call", kind: "request" as const, method, url: "https://desk.example/x" }];
  const calls = flowOf(call("POST")), other = cardIn(calls, "call"), fetched = vi.fn(stopped<Response>);
  await new Promise<void>(begun => { void runFlowSteps(store, repo, at(6), io({ fetch: (() => { begun(); return fetched(); }) as typeof fetch })); });
  redraw(calls, call("GET"), 7);
  await runFlowSteps(store, repo, at(10), io({ fetch: fetched as unknown as typeof fetch }));
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(store.getFlowCard(other)!.waiting).toContain("Toolroll can't tell whether it went through.");
});

test("an option switched meanwhile is no new drawing: a look-up Toolroll stopped in runs again", async () => {
  const option = { id: "audit", label: "Security audit", kind: "toggle", steps: ["write"], value: "off", values: [{ id: "on", label: "On", says: "Check for known problems." }, { id: "off", label: "Off", says: "" }] };
  const drawn = flowFromSteps([INBOX, { id: "call", title: "Call", kind: "request", method: "GET", url: "https://desk.example/x" }, DRAFT], null);
  const flow = store.createFlow({ repo, name: "Ship it", definitionJson: JSON.stringify({ ...drawn, options: [option] }), by: "alex" }, T0), card = cardIn(flow, "call");
  await stopIn(1, begun => ({ fetch: (() => { begun(); return stopped(); }) as typeof fetch }));
  expect(store.flipFlowOption(flow, { option: "audit", from: "off", to: "on", sawRevision: 1, by: "alex" }, at(2))).toBe(true);
  const fetched = vi.fn(async () => new Response("ok"));
  await runFlowSteps(store, repo, at(5), io({ fetch: fetched as unknown as typeof fetch }));
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(asked()).toEqual([]);
  expect(store.getFlowCard(card)!.stage).toBe("write");
});

test("a card moved on from a step Toolroll stopped in: its person hears once when it may have acted, and never when it can't have", async () => {
  const flow = flowOf([INBOX, EMAIL, DRAFT]), [mailed, drafted] = [cardIn(flow, "send"), cardIn(flow, "write")];
  await new Promise<void>(begun => {
    let left = 2;
    const one = () => { if (--left === 0) begun(); return stopped<never>(); };
    // One worker each: a pass stands still at the step its worker was stopped in.
    void runFlowSteps(store, repo, at(1), io({ mail: one }));
    void runFlowSteps(store, repo, at(1), io({ mail: one, draft: one }));
  });
  for (const card of [mailed, drafted]) store.moveFlowCard(card, { to: "inbox", outcome: "moved", actor: "alex" }, at(2));
  for (const minute of [5, 6]) await runFlowSteps(store, repo, at(minute), io());
  for (const card of [mailed, drafted]) {
    expect(store.flowStepRun(card, 1)!.state).toBe("failed");
    expect(store.getFlowCard(card)!.waiting ?? "").not.toContain("Toolroll stopped");
  }
  expect(asked()).toEqual([["alex", "Ship it: Did Send it finish for “Tidy up”?",
    "Toolroll stopped in the middle of this step, and the card has moved on since. No clear answer came, so the email may have gone out. Check your sent mail."]]);
});

test("nothing goes out from a worker that lost its step while it was getting ready", async () => {
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed", "--allow-empty"]);
  saveScript(store, repo, { name: "publish", about: "Publishes", body: "echo out" }, "alex", T0);
  const card = cardIn(flowOf([INBOX, { id: "publish", title: "Publish", kind: "check", script: "publish" }]), "publish"), shell = vi.fn<Runner>(async () => ok);
  // This computer slept while the copy was made: another worker found the step left, and asked.
  const git: Runner = async (...given) => {
    const made = await exec(...given);
    if (given[1].includes("add")) await runFlowSteps(store, repo, at(20), io({ shell }));
    return made;
  };
  expect(await runFlowSteps(store, repo, at(1), io({ git, shell }))).toEqual({ ran: 1, problems: [] });
  expect(shell).not.toHaveBeenCalled();
  expect(store.getFlowCard(card)!.waiting).toContain("Toolroll can't tell whether publish finished.");
  expect(asked()).toHaveLength(1);
});
