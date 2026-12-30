/**
 * Attack: with a token, change a workflow that uses a saved secret, make one, or go past the steps before the secret is
 * used. Guard: such a workflow is only a person's to change (usesSecret in src/flows.ts, held at each write in
 * src/flows-cli.ts), and so is a script one runs, and letting one run that waits for approval.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { saveScript } from "../../src/flow-scripts.js";
import { exportFlow } from "../../src/flow-share.js";
import { runFlowsCommand } from "../../src/flows-cli.js";
import { runOperateAs, type Principal } from "../../src/operate.js";
import { withRemote } from "../../src/remote-run.js";
import type { Store } from "../../src/store.js";
import { T0, useFlowPlane } from "./flow-fixture.js";

const plane = useFlowPlane("saved-secrets");
let store: Store, repo: string, principal: Principal;
const files = new Map<string, string>();
const ASK = { id: "ask", title: "Ask", kind: "inbox" };
const CALL = { id: "call", title: "Call", kind: "request", method: "POST", url: "https://crm.example/orders", headers: { authorization: "Bearer {{secret.CRM_KEY}}" }, body: "hi" };
const RUN = { id: "run", title: "Run it", kind: "check", script: "restock", runIn: "folder", secrets: ["CRM_KEY"] };
const PERSONS = { ok: false, reason: "person-required", message: "This workflow uses a saved secret, so a person changes it. Open Workflows in Toolroll and make this change there. Nothing was changed." };

type Answer = { ok: boolean; reason?: string; message?: string };
const flags = (options: Record<string, string>) => Object.entries(options).flatMap(([name, value]) => ["--" + name, value]);

/** A person's API token, over the same road as `toolroll connect` and the command endpoint. */
const remote = (argv: string[], options: Record<string, string>) => tokenOnly([...argv, "--yes"], options);
async function tokenOnly(argv: string[], options: Record<string, string>): Promise<Answer> {
  const said: string[] = [];
  await runOperateAs(["flows", ...argv, ...flags(options), "--json"], { principal, store, files: Object.fromEntries(files), write: line => said.push(line), options: { now: T0 } });
  return JSON.parse(said.join("")) as Answer;
}
/** The command itself: `person` signs in with their own password, the other is a token's. */
async function command(person: boolean, argv: string[], options: Record<string, string>): Promise<Answer> {
  const said: string[] = [], token = person ? plane.password : "remote-run-secret-0123456789abcdef";
  const run = () => runFlowsCommand(argv, new Map<string, string | true>([...Object.entries(options), ...argv[0] === "script" || argv[1] === "check" ? [] : [["yes", true] as const]]), { store, write: line => { said.push(line); }, json: true, clock: () => T0,
    credentials: { name: "alex", token }, viewer: "alex", projects: [repo], configDir: plane.dir, evidenceRoot: plane.dir, triggerIo: plane.io, readInput: path => files.get(path)! });
  await (person ? run() : withRemote({ account: "alex", scope: "act", tokenName: "ci", source: "api", secret: token, allows: () => true, lens: null, noteTask: () => {}, files: {} }, run));
  return JSON.parse(said.join("\n")) as Answer;
}
const steps = (...more: Record<string, unknown>[]) => { files.set("steps", JSON.stringify([ASK, ...more])); return { steps: "steps" }; };
const flow = (name = "Orders") => store.listFlows([repo]).find(one => one.name === name);
const edit = (...more: Record<string, unknown>[]) => remote(["edit", String(flow()!.id)], steps(...more));

beforeEach(async () => {
  ({ store, repo } = plane);
  files.clear();
  store.upsertProject(repo, "site", T0);
  const token = mintApiToken();
  store.createApiToken({ id: token.id, account: "alex", name: "ci", secretHash: token.hash, access: "act", projects: null, expiresAt: "2027-06-01T00:00:00.000Z", by: "alex" }, T0);
  principal = { kind: "person", account: "alex", generation: store.accountOf("alex")!.generation, scope: "act", tokenId: token.id, projects: null };
  for (const name of ["restock", "report"]) expect(saveScript(store, repo, { name, about: name, body: "echo " + name, timeoutMinutes: 2 }, "alex", T0).ok).toBe(true);
  expect(await command(true, ["create"], { repo, name: "Orders", ...steps(CALL, RUN) })).toMatchObject({ ok: true });
});

describe("attack: a token changes a workflow that uses a saved secret", () => {
  const BUILD = { id: "build", title: "Build it", kind: "task", instructions: "{{card.title}}", next: "check" };
  const CHECK = { id: "check", title: "Check it", kind: "approval" };
  const COPY = { ...RUN, runIn: "copy" };
  const PLAIN = { id: "ping", title: "Ping", kind: "request", method: "POST", url: "https://crm.example/ping", headers: { accept: "text/plain" }, body: "hi" };
  const DAILY = { kind: "schedule", schedule: "daily 09:00" };
  const id = () => String(flow()!.id);
  const person = async (...more: Record<string, unknown>[]) => { expect(await command(true, ["edit", id()], steps(...more))).toMatchObject({ ok: true }); };
  const trigger = (settings: Record<string, unknown>) => remote(["trigger", "add", id(), JSON.stringify(settings)], {});
  /** Nothing that was tried is there. */
  const unchanged = async (tries: () => Promise<void>) => {
    const there = () => [store.listFlows([repo]), store.listFlows([repo]).flatMap(one => [store.flowTriggers(one.id), store.flowCards(one.id, true)])], before = there();
    await tries();
    expect(there()).toEqual(before);
  };

  test.each<[string, Record<string, unknown>[], Record<string, unknown>[][]]>([
    ["a web request", [CHECK, CALL], [
      ...[{ url: "https://other.example/orders" }, { url: "https://crm.example/returns" }, { method: "PUT" }, { body: "{{card.description}}" }, { headers: {} }, { headers: { ...CALL.headers, also: "{{ secret.MAIL_KEY }}" } }, { title: "Tell them" }].map(change => [{ id: "check" }, { id: "call", ...change }]),
      [{ id: "call" }], [{ id: "call" }, { id: "check", next: "done" }], [{ id: "check", decider: "sam" }, { id: "call" }], [{ id: "check" }, { id: "call" }, PLAIN], [{ id: "check" }],
    ]],
    ["a script in a copy of the work", [BUILD, CHECK, COPY], [
      [{ id: "build", next: "run" }, { id: "run" }], [{ id: "build", next: "run" }, { id: "check" }, { id: "run" }], [{ id: "build" }, { id: "check", decider: "sam" }, { id: "run" }],
      [{ ...BUILD, id: "more", title: "More", next: "build" }, { id: "build" }, { id: "check" }, { id: "run" }], [{ id: "build", instructions: "Something else" }, { id: "check" }, { id: "run" }],
      [{ id: "build" }, { id: "check" }, { id: "run", runIn: "folder" }], [{ id: "build" }, { id: "check" }, { id: "run", script: "report" }], [{ id: "build" }, { id: "check" }],
    ]],
    ["a script in an empty folder", [CHECK, RUN], [[{ id: "run" }], [{ id: "check" }, { id: "run", runIn: "copy" }], [BUILD, { id: "check" }, { id: "run" }], [{ id: "check" }, { id: "run", secrets: ["CRM_KEY", "MAIL_KEY"] }], [{ id: "check" }]]],
  ])("%s: any change to it, and any way past its steps", async (_, drawn, changes) => {
    await person(...drawn);
    await unchanged(async () => {
      for (const one of changes) expect(await edit(...one)).toMatchObject(PERSONS);
      expect(await remote(["edit", id()], { name: "Other" })).toMatchObject(PERSONS);
      const last = String(drawn.at(-1)!["id"]);
      for (const settings of [{ kind: "button", label: "Go", zone: last }, { ...DAILY, title: "Go", zone: last }, { ...DAILY, title: "Go" }]) expect(await trigger(settings)).toMatchObject(PERSONS);
      expect(await tokenOnly(["card", "add", id()], { title: "Go", zone: last })).toMatchObject(PERSONS);
    });
  });

  test("one that uses none yet: a step or a schedule that does is a person's to add, in a new workflow too", async () => {
    await person(PLAIN);
    await unchanged(async () => {
      for (const one of [CALL, RUN, COPY]) {
        expect(await edit({ id: "ping" }, one)).toMatchObject(PERSONS);
        expect(await remote(["create"], { repo, name: "Other", ...steps(one) })).toMatchObject(PERSONS);
      }
      expect(await edit({ id: "ping", headers: CALL.headers })).toMatchObject(PERSONS);
      expect(await trigger({ ...DAILY, script: "report", secrets: ["CRM_KEY"] })).toMatchObject(PERSONS);
    });
    // The rest is a token's to change, until a schedule uses one.
    expect(await edit({ id: "ping", url: "https://other.example/ping" }, { title: "Run it", kind: "check", script: "report" })).toMatchObject({ ok: true });
    expect(await trigger({ ...DAILY, script: "report" })).toMatchObject({ ok: true });
    expect(await command(true, ["trigger", "add", id(), JSON.stringify({ ...DAILY, script: "report", secrets: ["CRM_KEY"] })], {})).toMatchObject({ ok: true });
    await unchanged(async () => { expect(await edit({ id: "ping" })).toMatchObject(PERSONS); });
  });

  test("what starts it: switching on and checking now are a person's, stopping and a normal start are not", async () => {
    expect(await command(true, ["trigger", "add", id(), JSON.stringify({ ...DAILY, title: "Go" })], {})).toMatchObject({ ok: true });
    const one = String(store.flowTriggers(flow()!.id)[0]!.id), turn = (to: string) => tokenOnly(["trigger", to, id(), one], {});
    expect(await turn("pause")).toMatchObject({ ok: true });
    expect(await turn("resume")).toMatchObject(PERSONS);
    expect(await command(false, ["trigger", "check", id(), one], {})).toMatchObject(PERSONS);
    expect(store.getFlowTrigger(Number(one))).toMatchObject({ state: "paused", lastAt: null });
    expect(await turn("remove")).toMatchObject({ ok: true });
    expect(await tokenOnly(["card", "add", id()], { title: "Go" })).toMatchObject({ ok: true });
    expect(await tokenOnly(["card", "approve", id(), "1"], {})).toMatchObject({ ok: false, reason: "step-up" });
    expect(await remote(["archive", id()], {})).toMatchObject({ ok: true });
  });

  test("an imported file with one", async () => {
    files.set("file", exportFlow(store, flow()!, plane.dir).json);
    await unchanged(async () => { expect(await command(false, ["import", "file"], { repo })).toMatchObject(PERSONS); });
  });
});

describe("attack: a token changes what a script does, or lets one run", () => {
  const GIVEN = { ok: false, reason: "person-required", message: expect.stringContaining("This script runs in a workflow that uses a saved secret, so a person changes it") };
  const save = (person: boolean, name: string, body: string, about = name) => { files.set("body", body); return command(person, ["script", "save"], { repo, name, about, body: "body", "timeout-minutes": "2" }); };

  test("new words for a script that is given something are a person's, for any other not", async () => {
    expect(await save(false, "restock", "echo other")).toMatchObject(GIVEN);
    expect(store.flowScript(repo, "restock")!.body).toBe("echo restock");
    expect(await save(false, "report", "echo other")).toMatchObject({ ok: true });
    expect(await command(true, ["trigger", "add", String(flow()!.id), JSON.stringify({ kind: "schedule", schedule: "daily 09:00", script: "report", secrets: ["CRM_KEY"] })], {})).toMatchObject({ ok: true });
    expect(await save(false, "report", "echo more")).toMatchObject(GIVEN);
  });

  test("nor for one that gets nothing itself and runs before the step that does", async () => {
    expect(await command(true, ["edit", String(flow()!.id)], steps({ title: "Prepare", kind: "check", script: "report" }, { id: "call" }))).toMatchObject({ ok: true });
    expect(await save(false, "report", "echo other")).toMatchObject(GIVEN);
    expect(store.flowScript(repo, "report")!.body).toBe("echo report");
    expect(await save(false, "restock", "echo other")).toMatchObject({ ok: true });
  });

  test("a script that waits for approval keeps waiting until a person approves it", async () => {
    store.handle.prepare("UPDATE flow_script SET held = 'imported' WHERE name = 'report'").run();
    const held = store.flowScript(repo, "report"), WAITS = { ok: false, reason: "person-required", message: expect.stringContaining("Scripts panel") };
    expect(await save(false, "report", "echo report", "Better words")).toMatchObject(WAITS);
    expect(await save(false, "report", "echo other")).toMatchObject(WAITS);
    expect(await command(false, ["script", "approve"], { repo, name: "report" })).toMatchObject(WAITS);
    expect(store.flowScript(repo, "report")).toEqual(held);
    // Other words about the same script don't approve it, whoever writes them.
    expect(await save(true, "report", "echo report", "Better words")).toMatchObject({ ok: true });
    expect(store.flowScript(repo, "report")).toMatchObject({ about: "Better words", held: "imported" });
    expect(await command(true, ["script", "approve"], { repo, name: "report" })).toMatchObject({ ok: true });
    expect(store.flowScript(repo, "report")!.held).toBeNull();
  });
});

test("a person's own password still does all of it, and what is saved keeps running", async () => {
  const id = String(flow()!.id);
  expect(await command(true, ["edit", id], steps({ id: "call", url: "https://other.example/orders" }, { id: "run", script: "report", secrets: ["CRM_KEY", "MAIL_KEY"] }))).toMatchObject({ ok: true });
  expect(await command(true, ["create"], { repo, name: "Other", ...steps(CALL, RUN) })).toMatchObject({ ok: true });
  expect(await command(true, ["script", "save"], { repo, name: "restock", about: "restock", body: (files.set("body", "echo better"), "body") })).toMatchObject({ ok: true });
  files.set("file", exportFlow(store, flow()!, plane.dir).json);
  expect(await command(true, ["import", "file"], { repo })).toMatchObject({ ok: true });
});
