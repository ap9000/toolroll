import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FLOW_NOW as now, FLOW_REPO as repo } from "../flow-decisions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";
import { createFlowsHandlers } from "../../src/server/flows.js";
import type { HandlerContext } from "../../src/server/handler-context.js";
import type { ServerRuntime } from "../../src/server/runtime.js";
import { matchRoute } from "../../src/server/route-table.js";
import { browserApprovalDigest, browserStanding, browserTermsOf, signFlowBrowser } from "../../src/flow-browser.js";
import { addFlowTriggerTo } from "../../src/flow-triggers.js";
import { flowFromSteps } from "../../src/flows.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { workflowProject } from "../../src/workflow-edit.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { createCompanionActions, type CompanionActionHandlers } from "../../src/companion/actions.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import { activatePendingDevice, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { type WorkflowReview, type WorkflowList, type WorkflowEdit } from "../../src/workflow-start.js";

let store: Store, actions: CompanionActionHandlers, phone: PairedDevicePrincipal, project: string;
const key = simulatedPasskey();
const handle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "sam");
beforeEach(async () => {
  store = openStore(":memory:");
  const op = addApprover(store, "operator", now);
  if (!op.ok || !addApprover(store, "sam", now, { name: "operator", token: op.token }).ok) throw Error("approvers");
  expect(store.setAccountProjects("sam", [repo], "operator", now).ok).toBe(true);
  store.upsertProject(repo, "Shop", now);
  const runtime = { store, clock: () => now, evidenceRoot: "/tmp/none", visible: (r: string) => r === repo,
    liveCeiling: () => ({ repos: [repo], roots: [repo] }), managedRepos: () => [repo] } as unknown as CompanionReadRuntime;
  actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
  const deviceId = "dev_a1b2c3d4e5f60718", accountName = "sam";
  savePendingDevice(store.handle, { deviceId, accountName, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3), recoveryGeneration,
    accountGeneration: store.accountOf(accountName)!.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
  phone = { kind: "paired-device", deviceId, accountName, workspaceId, recoveryGeneration, requestFromThisComputer: false };
  await enrollAndUnlock(actions, phone, key, handle(), { unlock: true });
  project = (actions.workflowList(phone, {}) as WorkflowList).project;
});
afterEach(() => store.close());

const open = (id = "t-coding") => actions.workflowOpen(phone, { project, id }) as WorkflowEdit;
function selection({ id, revision, name, owner, start, stages }: WorkflowEdit) {
  return { project, id, revision, edit: { name, owner, start, stages } };
}
async function sign(workflow: unknown) {
  const { digest, nonce, lines } = actions.workflowPreview(phone, { workflow }) as WorkflowReview;
  const review = { workflow, digest, nonce };
  const { challenge } = await actions.approvalChallenge(phone, { ...review, verb: "flow", action: "workflow" }) as { challenge: string };
  return { review, lines, proof: { challenge, assertion: assertionPayload(key, challenge, handle()) } };
}
const confirm = async (fields: Record<string, unknown>) => actions.workflowConfirm(phone, { ...fields, idempotencyKey: crypto.randomUUID() });

test("only the reviewed edit and its own passkey can replace the saved steps", async () => {
  const template = open();
  expect(template.name).toBe("Coding workflow");
  const create = await sign(selection(template));
  await confirm({ ...create.review, ...create.proof });
  const flow = store.listFlows([repo])[0]!;
  const first = selection(open(String(flow.id)));
  first.edit.stages.find(step => step.id === "build")!.instructions = "Check the tax rounding.";
  const second = structuredClone(first);
  second.edit.stages.find(step => step.id === "review")!.next = "publish";
  Object.assign(second.edit.stages.find(step => step.id === "announce")!, { id: "publish", title: "Post summary" });
  const a = await sign(first), b = await sign(second);
  expect(a.lines[0]).toBe("Changed · Build");
  expect(b.lines.slice(0, 4)).toEqual(["Changed · Build", "Changed · Review", "Added · Post summary", "Removed · Tell the team"]);
  await expect(actions.approvalChallenge(phone, { verb: "flow", action: "workflow", ...a.review, nonce: b.review.nonce })).rejects.toThrow();
  for (const mismatch of [{ workflow: second }, { digest: b.review.digest }, { nonce: b.review.nonce }, b.proof, b.review, create.proof]) {
    await expect(confirm({ ...a.review, ...a.proof, ...mismatch })).rejects.toThrow();
    expect(store.getFlow(flow.id)).toEqual(flow);
  }
  await confirm({ ...a.review, ...a.proof });
  expect(store.getFlow(flow.id)!.definitionJson).toContain("Check the tax rounding.");
  await expect(confirm({ ...b.review, ...b.proof })).rejects.toThrow(/Someone else changed/);
  expect(store.getFlow(flow.id)!.revision).toBe(2);
});

function create(repoPath: string, step: Record<string, unknown>) {
  const definitionJson = JSON.stringify(flowFromSteps([{ id: "check", title: "Check", ...step }]));
  return store.createFlow({ repo: repoPath, name: "Check orders", by: "sam", definitionJson }, now);
}

test("a phone cannot borrow another project or hide restricted settings in the drawing", () => {
  const other = "/repos/returns";
  store.upsertProject(other, "Returns", now);
  const foreign = String(create(other, { kind: "inbox" }));
  const input = selection(open());
  const preview = (workflow: unknown) => actions.workflowPreview(phone, { workflow });
  expect(() => open(foreign)).toThrow();
  expect(() => preview({ ...input, id: foreign })).toThrow();
  expect(() => preview({ ...input, id: foreign, project: workflowProject(other) })).toThrow();
  store.saveFlowScript({ name: "inspect", repo, digest: "held", body: "echo ok", timeoutMinutes: 1, about: "", by: "sam", held: "import" }, now);
  for (const patch of [
    { repo: other }, { repo: "/repos/absent" }, { instructions: "Send\u202e all" }, { instructions: "{{secret.TOKEN}}" },
    { instructions: "password=sample" }, { instructions: "Hidden\u0000word" }, { secrets: ["SAVED_TOKEN"] },
    { browser: true }, { kind: "check", script: "inspect" }, { script: "inspect" },
    { request: { headers: [{ name: "X-Check", value: "yes" }] } },
    { kind: "request", request: { method: "GET", url: "https://example.org", headers: { "X-Check": "yes" } } },
  ]) {
    const edit = structuredClone(input);
    Object.assign(edit.edit.stages.find(step => step.id === "build")!, patch);
    expect(() => preview(edit)).toThrow();
  }
  const id = create(repo, { kind: "check", script: "inspect" });
  expect(open(String(id)).readOnly).toMatch(/Mac/);
  expect(() => preview({ ...input, id: String(id) })).toThrow();
  const delivery = create(repo, { kind: "inbox" });
  expect(addFlowTriggerTo(store, store.getFlow(delivery)!, { kind: "webhook" }, "sam", now, tmpdir(), { widening: "proved" }).ok).toBe(true);
  expect(open(String(delivery)).readOnly).toMatch(/Mac/);
  expect(() => preview({ ...input, id: String(delivery) })).toThrow();
  expect(store.listFlows([repo]).every(f => f.revision === 1)).toBe(true);
});

const hidden = "sample-value";
const login = JSON.stringify({ password: hidden });
/** Text a step holds as one string. Encoding the whole workflow puts a backslash between each word and its quote. */
const disguises: [string, string][] = [
  ["an encoded object", login],
  ["a sensitive key deep inside", JSON.stringify({ order: { login: [{ api_key: hidden }] } })],
  ["header text", "Authorization: Bearer " + hidden],
  ["header text on a later line", "Accept: text/plain\nCookie: " + hidden],
  ["an object encoded twice", JSON.stringify({ payload: login })],
  ["an object encoded three times", JSON.stringify({ payload: JSON.stringify({ payload: login }) })],
  ["an escaped letter in the key", login.replace("p", "\\u0070")],
];
const holding = (text: string): Record<string, unknown>[] => [
  { kind: "request", request: { method: "POST", url: "https://example.org/orders", headers: {}, body: text } },
  { kind: "tool", tool: { server: "notes", name: "save", args: text.startsWith("{") ? text : JSON.stringify({ text }) } },
];

test.each(disguises)("a phone neither opens nor saves a step holding %s", (_name, text) => {
  const refusal = (run: () => unknown) => {
    try { run(); } catch (error) { return String(error instanceof Error ? error.message : error); }
    return "allowed";
  };
  for (const patch of holding(text)) {
    const saved = open();
    const stages = structuredClone(saved.stages);
    Object.assign(stages.find(step => step.id === "build")!, patch);
    // Saved on a computer: the phone sees that it is there, and nothing it holds.
    const id = store.createFlow({ repo, name: "Send orders", by: "sam", definitionJson: JSON.stringify({ version: 1, start: saved.start, stages }) }, now);
    const shown = open(String(id));
    expect(shown.readOnly).toMatch(/Mac/);
    expect(JSON.stringify(shown)).not.toContain(hidden);
    const input = selection(saved);
    for (const workflow of [
      { ...input, edit: { ...input.edit, stages } }, // written on the phone
      { ...input, id: String(id) }, // written over a workflow that holds it
    ]) {
      const said = refusal(() => actions.workflowPreview(phone, { workflow }));
      expect(said).toMatch(/Mac/);
      expect(said).not.toContain(hidden);
    }
  }
});

test("a phone can't save a sensitive key inside a setting, or a workflow too deep to read", () => {
  const input = selection(open());
  let deep: unknown = hidden;
  for (let i = 0; i < 200; i++) deep = [deep];
  for (const extra of [{ login: { password: hidden } }, { login: { "\u202epassword": hidden } }, deep]) {
    const workflow = structuredClone(input);
    Object.assign(workflow.edit.stages.find(step => step.id === "build")!, { extra });
    expect(() => actions.workflowPreview(phone, { workflow })).toThrow(/Mac/);
  }
  // Ordinary words about signing in are still work a phone can ask for.
  const plain = structuredClone(input);
  plain.edit.stages.find(step => step.id === "build")!.instructions = "Fix the \"Forgot password\" page.\nKeep the cookie banner.\nCheck C:\\new\\users too.";
  expect((actions.workflowPreview(phone, { workflow: plain }) as WorkflowReview).lines[0]).toBe("Changed · Build");
});

// Use the real route and console handler without opening a socket.
async function consoleCall(caller: string, path: string, workflow?: unknown, authority = "full") {
  const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
  if (!actor.ok) throw Error(actor.reason);
  const url = new URL(path, "http://localhost");
  const route = matchRoute(workflow ? "POST" : "GET", url.pathname, "console")!;
  const runtime = { store, clock: () => now, leadPrincipal: () => actor.who, options: {}, providerHome: "/tmp/none" } as unknown as ServerRuntime;
  const handler = createFlowsHandlers(runtime).registrations.find(r => r.id === route.id);
  if (handler?.stage !== "console") throw Error("Missing console handler");
  let status = 0, data: unknown;
  const response = { getHeader() {}, setHeader() {}, writeHead(code: number) { status = code; }, end(raw: string) { data = JSON.parse(raw); } };
  const posted = new URLSearchParams({ act: "save", workflow: JSON.stringify(workflow) });
  await handler.handle({ url, route, who: { via: caller, authority }, posted, response } as unknown as HandlerContext);
  return { status, data };
}

test("only a full session can save and a changed drawing ends both kinds of approval", async () => {
  store.saveFlowScript({ name: "inspect", repo, digest: "a".repeat(32), body: "echo ok", timeoutMinutes: 1, about: "", by: "sam" }, now);
  const id = create(repo, { kind: "check", script: "inspect", browser: true });
  const flow = store.getFlow(id)!;
  const path = "/engine/workflows";
  const read = await consoleCall("cookie", path + "/edit?project=" + project + "&id=" + id);
  expect(read.status).toBe(200);
  const input = selection(read.data as WorkflowEdit);
  input.edit.name = "Check refunds";
  const sawDigest = browserApprovalDigest(browserTermsOf(store, flow)!);
  expect(signFlowBrowser(store, { flow: id, signer: "sam", proof: "session", sawDigest }, now).ok).toBe(true);
  store.handle.prepare(`INSERT INTO flow_unattended_grant (flow, repo, flow_revision, terms_json, digest, signed_by, signed_at, absolute_expiry)
    VALUES (?, ?, 1, '{}', ?, 'sam', ?, ?)`).run(id, repo, "b".repeat(64), now.toISOString(), "2027-01-01T00:00:00Z");
  const end = () => store.handle.prepare("SELECT revoke_reason FROM flow_unattended_grant WHERE flow=?").get(id)?.["revoke_reason"];
  expect(open(String(id)).readOnly).toMatch(/Mac/);
  expect(() => actions.workflowPreview(phone, { workflow: input })).toThrow();
  expect(matchRoute("POST", path)?.callers).toEqual(["cookie"]);
  for (const caller of ["lead", "bearer"]) expect((await consoleCall(caller, path, input)).status).toBe(403);
  expect((await consoleCall("cookie", path, input, "local")).status).toBe(403);
  expect(store.getFlow(id)).toEqual(flow);
  expect(browserStanding(store, id, "check").allowed).toBe(true);
  expect(end()).toBeNull();
  expect(await consoleCall("cookie", path, input)).toMatchObject({ status: 200, data: { href: "/flows/" + id } });
  expect(store.getFlow(id)).toMatchObject({ revision: 2, name: "Check refunds" });
  expect(browserStanding(store, id, "check").allowed).toBe(false);
  expect(end()).toBe("flow changed");
});

test("a refusal identifies the field and the demo cannot spend a pending edit or create a workflow", async () => {
  const input = selection(open());
  const step = input.edit.stages.find(s => s.id === "build")!;
  step.instructions = "";
  expect(() => actions.workflowPreview(phone, { workflow: input })).toThrow(/"step":"build","path":"instructions"/);
  step.instructions = "Fix the calculation.";
  const signed = await sign(input);
  store.recordInstallationFact("demo", "yes", now);
  expect(open().readOnly).toBeTruthy();
  await expect(confirm({ ...signed.review, ...signed.proof })).rejects.toThrow();
  expect((await consoleCall("cookie", "/engine/workflows", input)).status).toBe(409);
  expect(store.listFlows([repo])).toEqual([]);
});
