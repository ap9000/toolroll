/**
 * One workflow with every kind of step that acts, driven by the real engine and step pass over a real database file,
 * for the crash tests (src/flow-crash.slow.test.ts). Whatever a step does outside is a line in `effects.log`, written
 * where the real service would have acted, so a second one can't hide. Every place the process can die is a point:
 * just before and just after each outside act, and just after each commit.
 *
 * Run as a program (`flow-crash-world.ts <dir> <repo> <clock> <point> <die|hold>`), it carries the card on and at that
 * point kills itself (SIGKILL), or stands still until something arrives on its input.
 */
import { DatabaseSync, StatementSync } from "node:sqlite";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecResult } from "../src/exec.js";
import { run as exec } from "../src/exec.js";
import { chooseFlowCard } from "../src/flow-send.js";
import { flowFromSteps } from "../src/flows.js";
import { advanceFlows, decideFlowCard, moveCardInFlow } from "../src/flow-engine.js";
import { saveScript } from "../src/flow-scripts.js";
import { runFlowSteps, type StepIo } from "../src/flow-steps.js";
import { saveEmailSettings, setFlowSecret } from "../src/flow-actions.js";
import { addToolTo, validateToolSpec } from "../src/project-tools.js";
import { addApprover } from "../src/scope.js";
import { openStore, type Store } from "../src/store.js";

export const CRASH_T0 = new Date("2026-09-25T09:00:00.000Z");
const MINUTE = 60_000;
const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, notFound: false });

/** The steps that act outside and can't be taken back, by the line each leaves; the rest may run twice, unseen. */
export const ONCE: Readonly<Record<string, string>> = { tests: "tests", log: "POST ticket", team: "post_message", mail: "email", issue: "issue comment", publish: "publish" };
export const STEPS = [
  { id: "tests", title: "Run the tests", kind: "check", script: "tests" },
  { id: "words", title: "Write it", kind: "draft", instructions: "Say what changed." },
  { id: "log", title: "Log it", kind: "request", method: "POST", url: "https://desk.example/tickets", body: '{"subject": "{{card.title}}"}' },
  { id: "team", title: "Tell the team", kind: "tool", server: "chat", tool: "post_message", args: { text: "{{card.title}}" } },
  { id: "mail", title: "Email them", kind: "email", to: "priya@example.com", subject: "{{card.title}}", body: "{{stage.words}}" },
  { id: "issue", title: "Close the issue", kind: "update", message: "Fixed.", close: true },
  { id: "publish", title: "Publish it", kind: "check", script: "publish", runIn: "folder", secrets: ["SITE_KEY"] },
  { id: "channel", title: "Say so", kind: "notify", message: "{{card.title}} is out." },
  { id: "me", title: "Send to me", kind: "send" },
  { id: "look", title: "Look at it", kind: "approval", decider: "alex", ifFails: "words" },
  { id: "pick", title: "Pick one", kind: "choose", options: [{ label: "Go on", goesTo: "pause" }, { label: "Ignore", goesTo: "end" }] },
  { id: "pause", title: "Wait a minute", kind: "wait", waitFor: "time", wait: "1 minute" },
  { id: "build", title: "Build it", kind: "task", instructions: "Tidy the docs." },
] as const;

export const effectsOf = (dir: string): string[] => existsSync(join(dir, "effects.log")) ? readFileSync(join(dir, "effects.log"), "utf8").trim().split("\n").filter(Boolean) : [];

/** A tool-secrets home of this process's own: the tool here has none, and a folder another process made isn't trusted. */
const toolHome = (dir: string): string => mkdtempSync(join(dir, "home-"));

/** The project, its scripts, tool, mail and secret, and one card at the workflow's start. `repo` is a git repository. */
export function crashFlow(store: Store, dir: string, repo: string): { flow: number; card: number } {
  const T0 = CRASH_T0;
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  for (const name of ["tests", "publish"]) saveScript(store, repo, { name, about: name, body: `echo ${name}` }, "alex", T0);
  addToolTo(store, repo, validateToolSpec({ name: "chat", command: process.execPath, args: ["none.mjs"], secrets: [], about: "Chat" }), "test", "alex", T0, { home: toolHome(dir) });
  saveEmailSettings(dir, { host: "127.0.0.1", port: "2525", secure: undefined, user: "", from: "team@shop.example", password: "" });
  setFlowSecret(dir, repo, "SITE_KEY", "a-site-key-for-tests");
  const flow = store.createFlow({ repo, name: "Ship it", by: "alex", definitionJson: JSON.stringify(flowFromSteps([...STEPS], null)) }, T0);
  const card = store.addFlowCard({ flow, title: "Tidy the docs", description: null, stage: "tests", by: "alex", byKind: "person",
    source: { kind: "github", label: "GitHub issue #12", url: "https://github.com/acme/shop/issues/12" } }, T0);
  store.setFlowCardOwner(card, "alex", "alex", T0);
  return { flow, card };
}

/** The outside world: each act a line in effects.log, with a point just before and just after it. */
export function crashIo(dir: string, clock: () => Date, point: (at: string) => void | Promise<void> = () => {}): StepIo {
  const act = async <T>(what: string, answer: T): Promise<T> => {
    await point(`before ${what}`);
    appendFileSync(join(dir, "effects.log"), `${what}\n`);
    await point(`after ${what}`);
    return answer;
  };
  return {
    clock, dir, scratch: join(dir, "scratch"), base: "main", toolHome: toolHome(dir), evidenceRoot: join(dir, "evidence"), fenceAvailable: () => true, git: exec,
    gh: (_file, args) => act(args.includes("PATCH") ? "issue closed" : "issue comment", ok()),
    shell: (_file, _args, options) => act(options?.env?.["FLOW_SCRIPT"] ?? "a script", ok("fine\n")),
    fetch: (async () => act("POST ticket", new Response('{"ticket": "T-1"}', { status: 201 }))) as typeof fetch,
    draft: () => act("draft", { ok: true as const, text: "The docs are tidy.", ms: 5 }),
    mail: () => act("email", { ok: true as const, id: "<one@shop.example>" }),
    callTool: () => act("post_message", { ok: true as const, text: "posted", isError: false }),
  };
}

/** What the person does: answers where the workflow asks, and where Toolroll can't tell whether a step acted, looks
 * (effects.log) and moves the card on, or away and back. Returns the step it was asked about, if any. */
function person(store: Store, dir: string, cardId: number, now: Date): string | null {
  const card = store.getFlowCard(cardId)!, answer = { card: cardId, note: null, actor: "alex", repos: [store.getFlow(card.flow)!.repo], evidenceRoot: join(dir, "evidence") };
  // Answers what it was asked, never before.
  const asked = card.waiting?.includes("Waiting for alex") === true;
  if (card.stage === "look" && asked) decideFlowCard(store, { ...answer, decision: "approve" }, now);
  else if (card.stage === "pick" && asked) chooseFlowCard(store, { ...answer, choice: 0, where: "the console" }, now);
  else if (card.stage === "build" && card.task !== null) store.setTaskState(card.task, "done", now);
  else if (/can't tell whether/.test(card.waiting ?? "")) {
    const did = effectsOf(dir).includes(ONCE[card.stage]!), next = STEPS[STEPS.findIndex(one => one.id === card.stage) + 1]!.id, at = card.stage;
    moveCardInFlow(store, card, did ? next : at === "words" ? "tests" : "words", "alex", now);
    if (!did) moveCardInFlow(store, store.getFlowCard(cardId)!, at, "alex", now);
    return at;
  }
  return null;
}

/** Passes, a minute apart, until the card is done. Throws, saying where it stood, when it stops getting anywhere. */
export async function carryOn(store: Store, dir: string, repo: string, cardId: number, clock: { now: Date }, io: StepIo, enough: () => boolean = () => false): Promise<string[]> {
  const asked: string[] = [];
  for (let pass = 0; pass < 60; pass++) {
    const step = await runFlowSteps(store, repo, clock.now, io);
    if (enough()) return asked;
    const moved = advanceFlows(store, repo, clock.now, { evidenceRoot: join(dir, "evidence") });
    if (step.problems.length + moved.problems.length > 0) throw new Error([...step.problems, ...moved.problems].join("\n"));
    if (store.getFlowCard(cardId)!.state === "done") return asked;
    const about = person(store, dir, cardId, clock.now);
    if (about !== null) asked.push(about);
    clock.now = new Date(clock.now.getTime() + MINUTE);
  }
  const card = store.getFlowCard(cardId)!;
  throw new Error(`the card is stuck in ${card.stage}: ${card.waiting}`);
}

type Methods = Record<string, (this: unknown, ...args: unknown[]) => unknown>;

/** Call `point` after every statement that commits something to `file`, on any connection, until the returned stop. */
export function onEachCommit(file: string, point: (at: string) => void): () => void {
  const databases = DatabaseSync.prototype as unknown as Methods, statements = StatementSync.prototype as unknown as Methods;
  const was = { exec: databases["exec"]!, prepare: databases["prepare"]! }, ran = { run: statements["run"]!, get: statements["get"]!, all: statements["all"]! };
  const owner = new WeakMap<object, DatabaseSync>(), last = new WeakMap<DatabaseSync, number>();
  const look = (db: DatabaseSync | undefined): void => {
    if (db === undefined || db.isTransaction || db.location() !== file) return;
    const changes = Number((ran.get.call(was.prepare.call(db, "SELECT total_changes() AS n")) as { n: number }).n);
    const before = last.get(db);
    last.set(db, changes);
    // The first look at a connection (a read, always) says where it stands.
    if (before !== undefined && before !== changes) point("after a commit");
  };
  databases["exec"] = function (...args) { was.exec.apply(this, args); look(this as DatabaseSync); };
  databases["prepare"] = function (...args) { const made = was.prepare.apply(this, args) as object; owner.set(made, this as DatabaseSync); return made; };
  for (const [name, original] of Object.entries(ran)) statements[name] = function (...args) { const got = original.apply(this, args); look(owner.get(this as object)); return got; };
  return () => { Object.assign(databases, was); Object.assign(statements, ran); };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, repo, start, at, how] = process.argv.slice(2) as [string, string, string, string, string];
  const store = openStore(join(dir, "orders.db")), clock = { now: new Date(start) };
  let released = false;
  await carryOn(store, dir, repo, 1, clock, crashIo(dir, () => clock.now, async point => {
    if (point !== at) return;
    if (how === "die") process.kill(process.pid, "SIGKILL");
    // Slow, not dead: it says where it is, waits to be let go, and ends with this pass.
    process.stdout.write("held\n");
    await once(process.stdin, "data");
    released = true;
  }), () => released);
  store.close();
  process.exit(0);
}
