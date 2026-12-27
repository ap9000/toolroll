/**
 * Attack: with a token, give a workflow's step a saved secret for an address or a script it wasn't given for. Guard: a
 * pair of (address, secret) or (script, secret) that the saved workflow doesn't have yet is a person's to add
 * (givesMore in src/flows.ts), a workflow whose script gets a secret in a copy of the work is a person's to change at
 * all (secretInCopy there), and so is letting a script run that waits for approval. Held at the write in
 * src/flows-cli.ts.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { flowDefinitionOf } from "../../src/flow-engine.js";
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
const NEEDS_YOU = { ok: false, reason: "person-required", message: expect.stringContaining("Open Workflows in Toolroll and make this change there") };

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
  const run = () => runFlowsCommand(argv, new Map<string, string | true>([...Object.entries(options), ...argv[0] === "script" ? [] : [["yes", true] as const]]), { store, write: line => { said.push(line); }, json: true, clock: () => T0,
    credentials: { name: "alex", token }, projects: [repo], configDir: plane.dir, evidenceRoot: plane.dir, triggerIo: plane.io, readInput: path => files.get(path)! });
  await (person ? run() : withRemote({ account: "alex", scope: "act", tokenName: "ci", source: "api", secret: token, allows: () => true, lens: null, noteTask: () => {}, files: {} }, run));
  return JSON.parse(said.join("\n")) as Answer;
}
const steps = (...more: Record<string, unknown>[]) => { files.set("steps", JSON.stringify([ASK, ...more])); return { steps: "steps" }; };
const flow = (name = "Orders") => store.listFlows([repo]).find(one => one.name === name);
const stages = () => flowDefinitionOf(flow()!)!.stages;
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

describe("attack: a step gets a saved secret with a token", () => {
  test("a web request: a new address, another secret, a copy, or a new workflow is a person's", async () => {
    const before = stages();
    for (const url of ["https://other.example/orders", "http://crm.example/orders", "https://crm.example:8443/orders", "https://crm.example.other.example/orders"]) expect(await edit({ id: "call", url }, { id: "run" })).toMatchObject(NEEDS_YOU);
    expect(await edit({ id: "call", headers: { ...CALL.headers, also: "{{ secret.MAIL_KEY }}" } }, { id: "run" })).toMatchObject(NEEDS_YOU);
    expect(await edit({ id: "call" }, { ...CALL, id: "again", title: "Again", url: "https://other.example/orders" }, { id: "run" })).toMatchObject(NEEDS_YOU);
    expect(await remote(["create"], { repo, name: "Other", ...steps(CALL) })).toMatchObject(NEEDS_YOU);
    expect(stages()).toEqual(before);
    expect(flow("Other")).toBeUndefined();
  });

  test("a script: another script, another secret, a copy, a new workflow or a schedule is a person's", async () => {
    const before = stages();
    for (const change of [{ script: "report" }, { secrets: ["CRM_KEY", "MAIL_KEY"] }]) expect(await edit({ id: "call" }, { id: "run", ...change })).toMatchObject(NEEDS_YOU);
    expect(await edit({ id: "call" }, { id: "run" }, { title: "Again", kind: "check", script: "report", secrets: ["CRM_KEY"] })).toMatchObject(NEEDS_YOU);
    expect(await remote(["create"], { repo, name: "Other", ...steps(RUN) })).toMatchObject(NEEDS_YOU);
    expect(await remote(["trigger", "add", String(flow()!.id), JSON.stringify({ kind: "schedule", schedule: "daily 09:00", script: "report", secrets: ["CRM_KEY"] })], {})).toMatchObject(NEEDS_YOU);
    expect(stages()).toEqual(before);
    expect(store.flowTriggers(flow()!.id)).toEqual([]);
  });

  test("a workflow whose script gets a secret in a copy of the work is only a person's to change", async () => {
    const BUILD = { id: "build", title: "Build it", kind: "task", instructions: "{{card.title}}", next: "check" };
    const CHECK = { id: "check", title: "Check it", kind: "approval", next: "run" };
    const id = String(flow()!.id), PERSONS = { ok: false, reason: "person-required", message: expect.stringContaining("This workflow gives a script a saved secret, so a person changes it") };
    const person = async (...more: Record<string, unknown>[]) => { expect(await command(true, ["edit", id], steps(...more))).toMatchObject({ ok: true }); };
    // From an empty folder to a copy, said outright or by leaving it out.
    const { runIn: _, ...COPY } = RUN;
    expect(await edit({ id: "call" }, { id: "run", runIn: "copy" })).toMatchObject(PERSONS);
    expect(await edit({ id: "call" }, { ...COPY, id: "again", title: "Again" })).toMatchObject(PERSONS);
    // An agent's work before it reaches nothing in an empty folder.
    expect(await edit({ id: "call" }, BUILD, CHECK, { id: "run" })).toMatchObject({ ok: true });
    await person(BUILD, CHECK, { id: "run", runIn: "copy" });
    const drawn = store.getFlow(Number(id))!;
    const changes: Record<string, unknown>[][] = [
      // The approval between the build and the script taken out, led past, or given to someone else.
      [{ id: "build", next: "run" }, { id: "run" }], [{ id: "build", next: "run" }, { id: "check" }, { id: "run" }], [{ id: "build" }, { id: "check", decider: "sam" }, { id: "run" }],
      // Another build before it, other words for a step, an empty folder, and the first of two edits: the script taken out.
      [{ ...BUILD, id: "more", title: "More", next: "build" }, { id: "build" }, { id: "check" }, { id: "run" }], [{ id: "build", instructions: "Something else" }, { id: "check" }, { id: "run" }],
      [{ id: "build" }, { id: "check" }, { id: "run", runIn: "folder" }], [{ id: "build" }, { id: "check" }],
    ];
    for (const one of changes) expect(await edit(...one)).toMatchObject(PERSONS);
    expect(await remote(["edit", id], { name: "Other" })).toMatchObject(PERSONS);
    // Nor is another way in, past the steps before the script.
    expect(await remote(["trigger", "add", id, JSON.stringify({ kind: "button", label: "Go", zone: "run" })], {})).toMatchObject(PERSONS);
    expect(await command(true, ["trigger", "add", id, JSON.stringify({ kind: "schedule", schedule: "daily 09:00", title: "Go" })], {})).toMatchObject({ ok: true });
    const [trigger] = store.flowTriggers(Number(id)), turn = (to: string) => tokenOnly(["trigger", to, id, String(trigger!.id)], {});
    expect(await turn("pause")).toMatchObject({ ok: true });
    expect(await turn("resume")).toMatchObject(PERSONS);
    expect(store.getFlowTrigger(trigger!.id)!.state).toBe("paused");
    expect(await tokenOnly(["card", "add", id], { title: "Go", zone: "run" })).toMatchObject(PERSONS);
    expect(store.getFlow(Number(id))).toEqual(drawn);
    expect(store.flowCards(Number(id), true)).toEqual([]);
    // Starting it where it starts is no change.
    expect(await tokenOnly(["card", "add", id], { title: "Go" })).toMatchObject({ ok: true });
    expect(await tokenOnly(["card", "approve", id, "1"], {})).toMatchObject({ ok: false, reason: "step-up" });
  });

  test("what gives nothing more is still a token's to change", async () => {
    expect(await edit({ id: "call", url: "https://CRM.example:443/returns" }, { id: "run", title: "Restock" }, { title: "Ping", kind: "request", method: "POST", url: "https://other.example/ping", headers: {}, body: "hi" })).toMatchObject({ ok: true });
    expect(stages().map(one => one.title)).toEqual(["Ask", "Call", "Restock", "Ping", "Done"]);
    expect(await edit({ id: "call" })).toMatchObject({ ok: true });
    // Once it is gone, giving it back is a person's.
    expect(await edit({ id: "call" }, RUN)).toMatchObject(NEEDS_YOU);
    expect(await remote(["trigger", "add", String(flow()!.id), JSON.stringify({ kind: "schedule", schedule: "daily 09:00", script: "report" })], {})).toMatchObject({ ok: true });
  });

  test("an imported file gives nothing either", async () => {
    files.set("file", exportFlow(store, flow()!, plane.dir).json);
    expect(await command(false, ["import", "file"], { repo })).toMatchObject(NEEDS_YOU);
    expect(store.listFlows([repo])).toHaveLength(1);
  });
});

describe("attack: a token changes what a script does, or lets one run", () => {
  const save = (person: boolean, name: string, body: string, about = name) => { files.set("body", body); return command(person, ["script", "save"], { repo, name, about, body: "body", "timeout-minutes": "2" }); };

  test("new words for a script that is given something are a person's, for any other not", async () => {
    expect(await save(false, "restock", "echo other")).toMatchObject(NEEDS_YOU);
    expect(store.flowScript(repo, "restock")!.body).toBe("echo restock");
    expect(await save(false, "report", "echo other")).toMatchObject({ ok: true });
    expect(await command(true, ["trigger", "add", String(flow()!.id), JSON.stringify({ kind: "schedule", schedule: "daily 09:00", script: "report", secrets: ["CRM_KEY"] })], {})).toMatchObject({ ok: true });
    expect(await save(false, "report", "echo more")).toMatchObject(NEEDS_YOU);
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
