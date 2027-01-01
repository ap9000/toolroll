import { createHash } from "node:crypto";
import { phoneParams } from "../../src/companion/phone-policy.js";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FLOW_NOW as now, FLOW_REPO as repo } from "../flow-decisions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";
import { createFlowsHandlers } from "../../src/server/flows.js";
import type { HandlerContext } from "../../src/server/handler-context.js";
import type { ServerRuntime } from "../../src/server/runtime.js";
import { matchRoute } from "../../src/server/route-table.js";
import { browserApprovalDigest, browserStanding, browserTermsOf, signFlowBrowser } from "../../src/flow-browser.js";
import { addFlowTriggerTo, setFlowTriggerOn } from "../../src/flow-triggers.js";
import { addCardToFlow, advanceFlows } from "../../src/flow-engine.js";
import { flowDigest, flowFromSteps, optionLines, optionRows, validateFlowDefinition, type FlowDefinition } from "../../src/flows.js";
import type { WorkflowIntent } from "../../src/workflow-intent.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { saveCanvas, workflowProject } from "../../src/workflow-edit.js";
import { unsafeOnPhone } from "../../src/workflow-secrets.js";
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
  const { digest, nonce, lines, rows } = actions.workflowPreview(phone, { workflow }) as WorkflowReview;
  const review = { workflow, digest, nonce };
  const { challenge } = await actions.approvalChallenge(phone, { ...review, verb: "flow", action: "workflow" }) as { challenge: string };
  return { review, lines, rows, proof: { challenge, assertion: assertionPayload(key, challenge, handle()) } };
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
  expect(open(String(id)).readOnly).toBe("This workflow needs a full review.");
  expect(() => preview({ ...input, id: String(id) })).toThrow();
  const delivery = create(repo, { kind: "inbox" });
  expect(addFlowTriggerTo(store, store.getFlow(delivery)!, { kind: "webhook" }, "sam", now, tmpdir(), { widening: "proved" }).ok).toBe(true);
  expect(open(String(delivery)).readOnly).toBe("This workflow needs a full review.");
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
  ["a key in quotes of its own", JSON.stringify({ '"password"': hidden })],
  ["a key with a stray quote", JSON.stringify({ "password'": hidden })],
  ["a key ending in a form feed", JSON.stringify({ "password\f": hidden })],
  ["a key broken by a backspace", JSON.stringify({ "pass\bword": hidden })],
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
    expect(shown.readOnly).toBe("This workflow needs a full review.");
    expect(JSON.stringify(shown)).not.toContain(hidden);
    const input = selection(saved);
    for (const workflow of [
      { ...input, edit: { ...input.edit, stages } }, // written on the phone
      { ...input, id: String(id) }, // written over a workflow that holds it
    ]) {
      const said = refusal(() => actions.workflowPreview(phone, { workflow }));
      expect(said).toBe("This workflow needs a full review.");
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
    expect(() => actions.workflowPreview(phone, { workflow })).toThrow("This workflow needs a full review.");
  }
  // Ordinary words about signing in are still work a phone can ask for.
  const plain = structuredClone(input);
  plain.edit.stages.find(step => step.id === "build")!.instructions = "Fix the \"Forgot password\" page.\nKeep the cookie banner.\nCheck C:\\new\\users too.";
  expect((actions.workflowPreview(phone, { workflow: plain }) as WorkflowReview).lines[0]).toBe("Changed · Build");
});

/** The same choices every run, so a failure can be repeated. */
function choices(seed: number) {
  const next = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const one = <T>(from: readonly T[]) => from[Math.floor(next() * from.length)]!;
  return { chance: (odds: number) => next() < odds, one, some: (from: readonly string[], most: number) => Array.from({ length: Math.floor(next() * (most + 1)) }, () => one(from)).join("") };
}

test("no mix of quotes, escapes, nesting, spacing and invisible characters hides a sensitive name", () => {
  const { chance, one, some } = choices(20261226);
  const quotes = ['"', "'", "`", "\u201c", "\u2019", "\\"], spaces = [" ", "\t", "\n", "\u00a0", "\u2003"];
  const invisible = ["\b", "\f", "\v", "\u0000", "\u00ad", "\u200b", "\u200d", "\u2060", "\u3164", "\ufe0f", "\ufeff"];
  const wide = (letter: string) => /[a-z]/i.test(letter) ? String.fromCharCode(letter.charCodeAt(0) + 0xfee0) : letter;
  const missed: string[] = [];
  for (let i = 0; i < 4000; i++) {
    const words = one([["authorization"], ["cookie"], ["password"], ["api", "key"], ["access", "token"]]);
    const name = words.join(one(["", "-", "_", ".", " ", "__", " - "])).split("").map(letter =>
      (chance(0.1) ? wide(letter) : chance(0.3) ? letter.toUpperCase() : letter) + (chance(0.08) ? one(invisible) : "")).join("");
    const edge = [...quotes, ...spaces, ...invisible, "-", "_", "."];
    const key = some(edge, 3) + name + some(edge, 3);
    let text: string;
    if (chance(0.3)) text = "Send this with it.\n" + key + some([...quotes, ...spaces], 3) + one([":", "=", "\uff1a"]) + " " + hidden;
    else {
      const value = one<unknown>([hidden, 7, null, { value: hidden }, [hidden]]);
      text = JSON.stringify(one<unknown>([{ [key]: value }, [{ first: 1, [key]: value }], { order: { [key]: value }, last: true }]));
      // Any letter inside a string may be written as its code; escapes already there stay whole.
      text = text.replace(/"(?:\\.|[^"\\])*"/g, string => string.replace(/\\u[0-9a-f]{4}|\\.|[a-z]/gi, part =>
        part.length === 1 && chance(0.1) ? "\\u" + part.charCodeAt(0).toString(16).padStart(4, "0") : part));
      for (let layers = Math.floor(i % 4); layers > 0; layers--) text = JSON.stringify(one<unknown>([text, { payload: text }, [text]]));
    }
    for (const patch of holding(text)) if (!unsafeOnPhone(patch)) missed.push(JSON.stringify(patch));
  }
  expect(missed.slice(0, 5)).toEqual([]);
});

test("a key is judged by what it holds: the secret itself, or something about it", () => {
  const holds = (key: string) => holding(JSON.stringify({ order: { [key]: "x" } })).map(unsafeOnPhone);
  for (const key of ["passwordValue", "password2", "passwords", "db_password", "password_reset_token", "password_reset_cookie", "x-api-key", "api_key_value",
    "apiKeys", "Set-Cookie", "session_cookie", "cookie_value", "cookies_password", "proxy-authorization", "authorization_header", "access_token_secret", "accessToken1"]) expect(holds(key), key).toEqual([true, true]);
  for (const key of ["cookie_banner", "cookiePolicy", "cookies_enabled", "password_reset", "passwordResetUrl", "password_required", "password-length", "authorization_url",
    "authorization_status", "api_key_url", "access_token_expires", "author", "tokens"]) expect(holds(key), key).toEqual([false, false]);
  // About a secret or not, the value decides: a link that signs in, a long key or a group of values is refused.
  const reads = (key: string, value: unknown) => [{ [key]: value }, { body: JSON.stringify({ [key]: value }) }].map(unsafeOnPhone);
  for (const [key, value] of [["cookies", { session: "abc" }], ["cookies", [{ name: "sid", value: "abc" }]], ["cookies", "sid=abc"], ["cookie_settings", { sid: "abc" }],
    ["password_reset_link", "https://example.org/reset?token=abc"], ["password_reset_url", "https://example.org/r#abc"], ["password_reset_link", "/reset?token=abc"],
    ["authorization_url", "https://sam:abc@example.org"], ["password_field", "Zx9".repeat(8)], ["api_key_status", ["abc"]], ["password", 1234], ["password", null],
    ["passwords_status", "abc"], ["api_keys_status", "abc"], ["access_tokens_count", "abc"], ["cookies_settings", JSON.stringify({ sid: "abc" })], ["cookie_settings", JSON.stringify(["abc"])],
    ["password_reset_link", "https:\\/\\/example.org\\/reset\\u003ftoken\\u003dabc"], ["password_reset_link", "https://example.org/reset%3Ftoken%3Dabc"], ["password_reset", "word ".repeat(50)]] as const) {
    expect(reads(key, value), `${key} ${JSON.stringify(value)}`).toEqual([true, true]);
  }
  for (const [key, value] of [["cookies", 12], ["cookies", true], ["cookie_banner", false], ["password_required", null], ["password_length", 12], ["password_reset", "Forgot your password?"],
    ["authorization_url", "https://example.org/sign-in"]] as const) expect(reads(key, value), `${key} ${JSON.stringify(value)}`).toEqual([false, false]);
});

test("ordinary step text still opens on a phone", () => {
  for (const text of [
    "Fix the \"Forgot password\" page.\nKeep the cookie banner.\nCheck C:\\new\\users and C:\\build\\feed too.",
    "Ask for the API key in Settings, then test sign-in: it should take one try.",
    "Explain how authorization works. Steps: read the docs = start there.",
    "Passwords must be 12 characters. Note: don't change the reset email.",
    "Bake cookies \u{1f36a} for the team: 12 of them", "Total: {{card.title}} = {{stage.triage}}",
    JSON.stringify({ title: "Reset password", text: "{{card.title}}", tags: ["cookie banner", "api"], count: 3 }),
    JSON.stringify({ text: "Line one\nLine two\tEnd", nested: JSON.stringify({ note: "Say \"hello\"" }) }),
    '{"text": "{{card.title}}", "author": {{card.email}}}', "[ ] Check the totals\n[x] Tell the customer: done", "key: value", "",
  ]) for (const patch of holding(text)) expect(unsafeOnPhone(patch), text).toBe(false);
  for (const huge of [{ ["a".repeat(4_000_000)]: 1 }, { cookie_policy: "://".repeat(300_000) }, { cookie_policy: "a".repeat(3_000_000) }, ["\\".repeat(300_000)], ["password" + " ".repeat(300_000)], ["[".repeat(300_000)]]) unsafeOnPhone(huge);
  expect(unsafeOnPhone({ ["a".repeat(4_000_000)]: 1 })).toBe(true);
});

test("no app can delete the step a trigger starts in, and every app is told which trigger", () => {
  const steps = flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }, { id: "triage", title: "Triage", kind: "report", instructions: "Look into it." }, { id: "park", title: "Parked", kind: "inbox" }]);
  const id = store.createFlow({ repo, name: "Orders", by: "sam", definitionJson: JSON.stringify(steps) }, now);
  expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "button", label: "Report a problem", zone: "triage" }, "sam", now, null).ok).toBe(true);
  const input = selection(open(String(id)));
  const without = (gone: string) => ({ ...input.edit, stages: input.edit.stages.filter(s => s.id !== gone).map(s => ({ ...s, next: s.next === gone ? "park" : s.next === "park" && gone === "park" ? "done" : s.next })) });
  const said = /The “Report a problem” button starts in Triage\. Under Starts, remove it or choose another step first\./;
  expect(() => actions.workflowPreview(phone, { workflow: { ...input, edit: without("triage") } })).toThrow(said);
  const canvas = (edit: { start: string; stages: unknown[] }) => {
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo], "personal");
    if (!actor.ok) throw Error(actor.reason);
    return saveCanvas(store, actor.who, store.getFlow(id)!, new URLSearchParams({ revision: String(store.getFlow(id)!.revision), definition: JSON.stringify({ version: 1, start: edit.start, stages: edit.stages }) }), now);
  };
  expect(() => canvas(without("triage"))).toThrow(said);
  expect(store.getFlow(id)!.revision).toBe(1);
  // Any other step can still go, and the workflow still opens.
  canvas({ ...input.edit, stages: input.edit.stages.filter(s => s.id !== "park").map(s => s.next === "park" ? { ...s, next: "done" } : s) });
  expect(open(String(id)).readOnly).toBeNull();
});

test("no app can save a step that leads back to itself, unless it already did or is waiting again", () => {
  const steps = flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }, { id: "review", title: "Refund it?", kind: "approval" }, { id: "wait", title: "Wait", kind: "wait" }]);
  const create = () => store.createFlow({ repo, name: "Returns", by: "sam", definitionJson: JSON.stringify(steps) }, now);
  const id = create(), input = selection(open(String(id)));
  const save = (at: string, change: object) => actions.workflowPreview(phone, { workflow: { ...input, edit: { ...input.edit, stages: input.edit.stages.map(s => s.id === at ? { ...s, ...change } : s) } } });
  expect(() => save("review", { onFail: "review" })).toThrow(/"step":"review","path":"onFail","said":"Refund it\? · If sent back can’t lead back to the same step"/);
  expect(() => save("inbox", { next: "inbox" })).toThrow(/Inbox · Then can’t lead back to the same step/);
  expect(() => save("wait", { onFail: "wait" })).not.toThrow();
  expect(() => flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }, { id: "review", title: "Review", kind: "approval", ifFails: "review" }])).toThrow("steps[1].ifFails: can't lead back to the same step");
  // One saved before this rule still opens and takes other changes.
  store.handle.prepare("UPDATE flow SET definition_json = ? WHERE id = ?").run(JSON.stringify({ ...steps, stages: steps.stages.map(s => s.id === "review" ? { ...s, onFail: "review" } : s) }), id);
  const old = selection(open(String(id)));
  old.edit.name = "Returns desk";
  expect(() => actions.workflowPreview(phone, { workflow: old })).not.toThrow();
});

test("a review names a step nothing leads to, unless a trigger starts there", () => {
  const steps = flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }, { id: "triage", title: "Triage", kind: "report", instructions: "Look into it." }]);
  const id = store.createFlow({ repo, name: "Orders", by: "sam", definitionJson: JSON.stringify(steps) }, now);
  const input = selection(open(String(id)));
  input.edit.stages.find(s => s.id === "inbox")!.next = "done";
  const lines = () => (actions.workflowPreview(phone, { workflow: input }) as WorkflowReview).lines;
  expect(lines()).toContain("Nothing leads to · Triage");
  expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "button", label: "Report a problem", zone: "triage" }, "sam", now, null).ok).toBe(true);
  expect(lines().join("\n")).not.toContain("Nothing leads to");
});

test("the canvas can't file work in a project outside the caller's own limit", () => {
  const other = "/repos/returns";
  store.upsertProject(other, "Returns", now);
  expect(store.setAccountProjects("sam", [repo, other], "operator", now).ok).toBe(true);
  const id = create(repo, { kind: "task", instructions: "Build it." });
  const drawn = JSON.parse(store.getFlow(id)!.definitionJson) as { stages: Record<string, unknown>[] };
  drawn.stages[0]!["repo"] = other;
  const save = (repos: string[]) => {
    const actor = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, repos, "restricted");
    if (!actor.ok) throw Error(actor.reason);
    return saveCanvas(store, actor.who, store.getFlow(id)!, new URLSearchParams({ revision: "1", definition: JSON.stringify(drawn) }), now);
  };
  expect(() => save([repo])).toThrow(/Step Check: you can't file work in that project/);
  expect(store.getFlow(id)!.revision).toBe(1);
  expect(save([repo, other])).toMatchObject({ said: "Saved.", revision: 2 });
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
  expect(open(String(id)).readOnly).toBe("This workflow needs a full review.");
  expect(() => actions.workflowPreview(phone, { workflow: input })).toThrow();
  expect(matchRoute("POST", path)?.callers).toEqual(["cookie"]);
  for (const caller of ["lead", "bearer"]) expect((await consoleCall(caller, path, input)).status).toBe(403);
  expect((await consoleCall("cookie", path, input, "local")).status).toBe(403);
  expect(store.getFlow(id)).toEqual(flow);
  expect(browserStanding(store, id, "check").allowed).toBe(true);
  expect(end()).toBeNull();
  expect(await consoleCall("cookie", path, input)).toMatchObject({ status: 200, data: { href: "/flows/" + id, revision: 2 } });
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

// ------------------------------------------------------------------ what an iPhone changes by a tap, and by a passkey

const audit = { id: "audit", label: "Security audit", kind: "toggle", steps: ["update"], value: "off",
  values: [{ id: "on", label: "On", says: "Also check for known security problems." }, { id: "off", label: "Off", says: "" }] };
const depth = { id: "depth", label: "Depth", kind: "choice", steps: ["update", "look"], value: "quick",
  values: [{ id: "quick", label: "Quick", says: "Only direct dependencies." }, { id: "deep", label: "Deep", says: "Every dependency, however far down." }] };
/** Look, build, a person decides, then a pull request. */
function upkeep(more: { options?: unknown[]; script?: boolean; decides?: boolean; merge?: boolean; tells?: boolean } = {}) {
  const drawn = flowFromSteps([
    { id: "look", title: "Look", kind: "report", instructions: "See what is out of date." },
    { id: "update", title: "Update them", kind: "task", instructions: "Update them." },
    ...(more.decides === false ? [] : [{ id: "decide", title: "Good to go?", kind: "approval" }]),
    { id: "open", title: "Open it", kind: "pull-request", ...(more.merge ? { merge: "squash" } : {}) },
    ...(more.tells ? [{ id: "tell", title: "Tell the team", kind: "notify", message: "Shipped" }] : []),
    ...(more.script ? [{ id: "tell", title: "Tell the desk", kind: "check", script: "tell-desk", secrets: ["DESK_TOKEN"] }] : []),
  ]);
  return store.createFlow({ repo, name: "Weekly upkeep", by: "sam", definitionJson: JSON.stringify({ ...drawn, options: more.options ?? [audit, depth] }) }, now);
}
const tap = async (change: Record<string, unknown>) => actions.workflowChange(phone, { change: { project, revision: 1, ...change }, idempotencyKey: crypto.randomUUID() }) as Promise<{ said: string; revision: number; intent: WorkflowIntent }>;
const flip = (id: number, option: string, from: string, to: string, revision = 1) => tap({ id: String(id), revision, act: "option", option, from, to });
const intentOf = (id: number) => open(String(id)).intent!;
const grant = (id: number) => store.handle.prepare(`INSERT INTO flow_unattended_grant (flow, repo, flow_revision, terms_json, digest, signed_by, signed_at, absolute_expiry)
    VALUES (?, ?, 1, '{}', ?, 'sam', ?, ?)`).run(id, repo, "c".repeat(64), now.toISOString(), "2027-01-01T00:00:00Z");
const granted = (id: number) => store.handle.prepare("SELECT 1 FROM flow_unattended_grant WHERE flow=? AND revoked_at IS NULL").get(id) !== undefined;

test.each(["schedule", "merge", "project"])("a reviewed option works from a standing paired phone and refuses a revoked phone (%s)", async risk => {
  const id = upkeep({ merge: risk === "merge" });
  if (risk === "schedule") {
    expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "schedule", schedule: "weekly:1:09:00", title: "Check" }, "sam", now, null).ok).toBe(true);
  }
  if (risk === "project") {
    const flow = store.getFlow(id)!, definition = JSON.parse(flow.definitionJson) as FlowDefinition;
    const target = "/repos/returns";
    definition.stages.find(step => step.kind === "task")!.repo = target;
    store.setApprovalRules(target, { notRequester: false, protectProject: true, protectedPaths: [] }, "operator", now);
    store.handle.prepare("UPDATE flow SET definition_json=? WHERE id=?").run(JSON.stringify(definition), id);
  }
  const before = store.getFlow(id)!;
  const { revokePairedDeviceRecord } = await import("../../src/companion/store.js");
  expect(revokePairedDeviceRecord(store.handle, phone.deviceId, now)).toBe(true);
  await expect(flip(id, "audit", "off", "on")).rejects.toMatchObject({ code: "standing_revoked" });
  expect(store.getFlow(id)?.definitionJson).toBe(before.definitionJson);
});

test("a tap flips an option only between the values a person reviewed, and leaves every approval standing", async () => {
  const id = upkeep(), before = store.getFlow(id)!;
  grant(id);
  for (const [option, from, to] of [["audit", "off", "later"], ["audit", "on", "later"], ["other", "off", "on"], ["depth", "quick", "on"], ["__options", "off", "on"]] as const)
    await expect(flip(id, option, from, to)).rejects.toThrow(/Someone else changed this option/);
  for (const extra of [{ says: "Do more." }, { steps: ["open"] }, { value: "on" }]) await expect(tap({ id: String(id), act: "option", option: "audit", from: "off", to: "on", ...extra })).rejects.toThrow();
  await expect(flip(id, "audit", "off", "on", 2)).rejects.toThrow(/Someone else changed/);
  await expect(tap({ id: String(id), act: "option", option: "audit", from: "off", to: "on", project: workflowProject("/repos/returns") })).rejects.toThrow();
  expect(store.getFlow(id)!.definitionJson).toBe(before.definitionJson);

  const flipped = await flip(id, "audit", "off", "on");
  expect(flipped).toMatchObject({ said: "Saved for the next run.", revision: 1 });
  expect(flipped.intent.options.map(one => [one.id, one.value])).toEqual([["audit", "on"], ["depth", "quick"]]);
  const saved = store.getFlow(id)!, was = JSON.parse(before.definitionJson) as FlowDefinition, is = JSON.parse(saved.definitionJson) as FlowDefinition;
  expect({ ...is, options: was.options }).toEqual(was);
  expect([saved.revision, flowDigest(is), granted(id)]).toEqual([1, flowDigest(was), true]);
  expect(store.handle.prepare("SELECT actor, detail FROM action_ledger WHERE action='workflow option switched'").all()).toEqual([{ actor: "sam", detail: `flow #${id} · Security audit: Off → On` }]);
});

test("two phones flip at once: each option takes one of them, and nobody's flip is undone without a word", async () => {
  const id = upkeep();
  const editing = selection(open(String(id)));
  await Promise.all([flip(id, "audit", "off", "on"), flip(id, "depth", "quick", "deep")]);
  expect(intentOf(id).options.map(one => one.value)).toEqual(["on", "deep"]);
  // The second phone asked for the same thing: it has it. The one that wants it back must have seen it on.
  await expect(flip(id, "audit", "off", "on")).resolves.toMatchObject({ said: "Saved for the next run." });
  await expect(flip(id, "audit", "off", "off")).rejects.toThrow(/Someone else changed this option/);
  // An editor opened before the flips, and from before options, saves its steps and neither drops an option nor flips it back.
  editing.edit.stages.find(step => step.id === "update")!.instructions = "Update them one by one.";
  const signed = await sign(editing);
  await confirm({ ...signed.review, ...signed.proof });
  expect(store.getFlow(id)!.revision).toBe(2);
  // Nor does one that sends the options along as it first saw them.
  const old = selection(open(String(id))), both = await sign({ ...old, edit: { ...old.edit, name: "Upkeep", options: [audit, depth] } });
  await confirm({ ...both.review, ...both.proof });
  expect([store.getFlow(id)!.name, ...intentOf(id).options.map(one => one.value)]).toEqual(["Upkeep", "on", "deep"]);
  // Whatever road a drawing comes by: a card drafted before the flips is saved as it was drawn, but for what they set.
  const { revision, definitionJson } = store.getFlow(id)!, drafted = { ...JSON.parse(definitionJson) as FlowDefinition, options: [audit, depth] };
  expect(store.saveFlow(id, { name: "Drafted", definitionJson: JSON.stringify(drafted), sawRevision: revision, by: "sam" }, now)).toBe(true);
  expect(intentOf(id).options.map(one => one.value)).toEqual(["on", "deep"]);
  expect(intentOf(id).options.map(one => one.value)).toEqual(["on", "deep"]);
});

test("adding or changing an option takes the whole review and a passkey, and can't reach past an agent's instructions", async () => {
  const id = upkeep({ options: [audit] }), input = selection(open(String(id)));
  const asking = (options: unknown[]) => ({ ...input, edit: { ...input.edit, options } });
  const preview = (options: unknown[]) => actions.workflowPreview(phone, { workflow: asking(options) }) as WorkflowReview;
  for (const bad of [{ ...depth, steps: ["open"] }, { ...depth, steps: ["decide"] }, { ...depth, steps: ["gone"] }, { ...depth, value: "other" }, { ...depth, id: "audit" }, { ...depth, script: "tell-desk" },
    { ...depth, values: [depth.values[0]!, { id: "deep", label: "Deep", says: "Read {{secret.TOKEN}}" }] }, { ...depth, values: [depth.values[0]!, { id: "deep", label: "Deep", says: "password=sample" }] },
    { ...depth, values: [depth.values[0]!, { id: "deep", label: "Deep", says: "Use {{card.title}}" }] }, { ...depth, label: "Send\u202e all" }, { ...audit, id: "third", label: "Third", values: depth.values }])
    expect(() => preview([audit, bad]), JSON.stringify(bad)).toThrow();
  const { lines } = preview([audit, depth]);
  expect(lines.slice(0, 4)).toEqual(["Option added · Depth (set to Quick to begin with)", "What Quick tells the agent · “Only direct dependencies.”",
    "What Deep tells the agent · “Every dependency, however far down.”", "Used in step · Update them, Look"]);
  // Every value it can ever take, what each says, and where.
  for (const said of ["for Update them and Look", "Quick (set now) → adds “Only direct dependencies.”", "Deep → adds “Every dependency, however far down.”", "without another review"]) expect(lines.join("\n")).toContain(said);
  // Another wording is another review: the first one's yes doesn't cover it.
  const signed = await sign(asking([audit, depth])), other = asking([audit, { ...depth, values: [depth.values[0]!, { ...depth.values[1]!, says: "Rewrite everything." }] }]);
  await expect(confirm({ ...signed.review, ...signed.proof, workflow: other })).rejects.toThrow();
  expect(intentOf(id).options).toHaveLength(1);
  await confirm({ ...signed.review, ...signed.proof });
  expect(intentOf(id).options.map(one => one.id)).toEqual(["audit", "depth"]);
  const gone = selection(open(String(id)));
  expect((actions.workflowPreview(phone, { workflow: { ...gone, edit: { ...gone.edit, options: [] } } }) as WorkflowReview).lines.slice(0, 2)).toEqual(["Option removed · Security audit", "Option removed · Depth"]);
});

test("a change that needs the passkey is for the starts the person saw, too", async () => {
  const id = upkeep(), { revision, intent } = open(String(id)), at = { project, id: String(id), revision, stamp: intent!.stamp };
  const signed = await sign({ ...at, change: { act: "schedule", schedule: "daily:09:00" } });
  // Someone adds a schedule meanwhile. The drawing, and so its revision, is what it was.
  expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "schedule", schedule: "daily:08:00", title: "Morning" }, "sam", now, tmpdir(), { widening: "proved" }).ok).toBe(true);
  expect(store.getFlow(id)!.revision).toBe(revision);
  for (const change of [{ act: "schedule", schedule: "daily:09:00" }, { act: "merge" }])
    expect(() => actions.workflowPreview(phone, { workflow: { ...at, change } }), change.act).toThrow(/changed/);
  await expect(confirm({ ...signed.review, ...signed.proof })).rejects.toThrow();
  expect(intentOf(id).when.label).toBe("Every day at 8:00 UTC");
});

test("a switch can't be drawn to read as the opposite of what it does", () => {
  const named = (on: string, off: string, value = "on") => ({ ...audit, value, values: [{ ...audit.values[0]!, label: on }, { ...audit.values[1]!, label: off }] });
  const id = upkeep({ options: [audit] }), { edit, ...at } = selection(open(String(id)));
  const saved = JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition;
  for (const [on, off] of [["Off", "On"], ["Off", "Offline"], ["Off.", "On."], ["On (set now) → adds nothing. Off", "Off"], ["on", "off"], ["On", "Off "]] as const) {
    for (const value of ["on", "off"]) {
      const drawn = { ...saved, options: [named(on, off, value)] } as FlowDefinition;
      // Not from a phone, not from a file or a page, and not as one saved earlier: it can't run or be approved.
      expect(() => actions.workflowPreview(phone, { workflow: { ...at, edit: { ...edit, options: drawn.options } } }), on).toThrow();
      for (const stored of [true, false]) expect(() => validateFlowDefinition(drawn, { stored }), on).toThrow("called On and Off");
      // Even if one got through, every review reads what it does and not what it is called.
      const [phoneSays, ...rows] = optionRows(drawn.options![0]!, true, title => title).map(row => `${row.label} · ${row.text}`);
      expect(phoneSays).toBe(`Option added · Security audit (${value} to begin with)`);
      expect(rows[0]).toBe("What it tells the agent · “Also check for known security problems.”");
      const [, first, second] = optionLines(drawn)[0]!.split("\n");
      expect([first, second]).toEqual([`On${value === "on" ? " (set now)" : ""} → adds “Also check for known security problems.”`, `Off${value === "off" ? " (set now)" : ""} → adds nothing.`]);
    }
  }
});

test("a run keeps the values it started with, and only reviewed lines reach its steps", async () => {
  const id = upkeep(), flow = () => store.getFlow(id)!;
  const goalOf = (card: number) => { advanceFlows(store, repo, now); return store.getScope(store.getFlowCard(card)!.task!)!.goal; };
  await flip(id, "audit", "off", "on");
  const first = addCardToFlow(store, flow(), { title: "This week", description: null, stage: "update" }, "sam", now);
  await flip(id, "audit", "on", "off");
  await flip(id, "depth", "quick", "deep");
  const second = addCardToFlow(store, flow(), { title: "Next week", description: null, stage: "update" }, "sam", now);
  if (!first.ok || !second.ok) throw Error("cards");
  expect(goalOf(first.card)).toContain("Options set for this run:\n- Security audit: Also check for known security problems.\n- Depth: Only direct dependencies.");
  expect(goalOf(second.card)).toContain("Options set for this run:\n- Depth: Every dependency, however far down.");
  // A value that isn't on the reviewed list, however it got there, says nothing. Nor does a fill-in show the values.
  const third = addCardToFlow(store, flow(), { title: "Later", description: "{{stage.__options}}", stage: "update" }, "sam", now);
  if (!third.ok) throw Error("card");
  store.updateFlowCard(third.card, { outputs: { __options: JSON.stringify({ audit: "Delete everything", depth: ["deep"], gone: "on" }) } }, now);
  expect(goalOf(third.card)).not.toMatch(/Options set|Delete everything|deep/);
});

test("a schedule or merging takes a passkey for exactly that change; taking either away takes a tap", async () => {
  const id = upkeep(), at = String(id);
  const ask = (change: Record<string, unknown>) => { const { revision, intent } = open(at); return { project, id: at, revision, stamp: intent!.stamp, change }; };
  expect(intentOf(id)).toMatchObject({ when: { label: "When you start it", editable: true, pausable: false }, approval: { merges: false, editable: true } });
  // No tap adds power, whatever it is called or carries.
  for (const change of [{ act: "schedule", schedule: "daily:09:00" }, { act: "merge" }, { act: "resume" }, { act: "pause", schedule: "daily:09:00" }, { act: "wait-to-merge", merge: "squash" }])
    await expect(tap({ id: at, stamp: intentOf(id).stamp, ...change })).rejects.toThrow();
  for (const schedule of ["every:1", "daily:25:00", "soon", ""]) expect(() => actions.workflowPreview(phone, { workflow: ask({ act: "schedule", schedule }) })).toThrow();

  const monday = await sign(ask({ act: "schedule", schedule: "weekly:1:09:00@Europe/London" })), daily = await sign(ask({ act: "schedule", schedule: "daily:09:00@Europe/London" }));
  expect(monday.lines[0]).toBe("Runs · When you start it → Every Monday at 9:00 (every Monday at 09:00 Europe/London)");
  expect(monday.rows[0]).toEqual({ kind: "fact", label: "Runs", text: "When you start it → Every Monday at 9:00 (every Monday at 09:00 Europe/London)" });
  // When it runs is said once: what was true before isn't under the new time.
  expect([monday.rows.filter(row => row.label === "Starts"), monday.lines.filter(line => line.startsWith("Starts"))]).toEqual([[], []]);
  await expect(confirm({ ...daily.review, ...monday.proof })).rejects.toThrow();
  await expect(confirm({ ...monday.review, workflow: daily.review.workflow, ...monday.proof })).rejects.toThrow();
  expect(store.flowTriggers(id)).toEqual([]);
  await confirm({ ...monday.review, ...monday.proof });
  expect(store.flowTriggers(id).map(row => JSON.parse(row.configJson) as unknown)).toMatchObject([{ schedule: "weekly:1:09:00@Europe/London", title: "Weekly upkeep" }]);
  // Spent, and what the other one was signed over is gone.
  for (const spent of [monday, daily]) await expect(confirm({ ...spent.review, ...spent.proof })).rejects.toThrow();

  const merging = await sign(ask({ act: "merge" }));
  await confirm({ ...merging.review, ...merging.proof });
  expect(intentOf(id)).toMatchObject({ approval: { merges: true }, when: { label: "Every Monday at 9:00", schedule: "weekly:1:09:00@Europe/London", pausable: true } });
  grant(id);
  const { revision, intent } = open(at);
  await expect(tap({ id: at, revision, act: "pause", stamp: "0".repeat(32) })).rejects.toThrow(/Someone else changed/);
  expect(await tap({ id: at, revision, act: "pause", stamp: intent!.stamp })).toMatchObject({ said: expect.stringContaining("need approving again") as string, intent: { when: { paused: true, pausable: false } } });
  expect(granted(id)).toBe(false);
  // Pressing it twice is one pause. Waking it is power again.
  await expect(tap({ id: at, revision, act: "pause", stamp: intent!.stamp })).resolves.toBeTruthy();
  const before = JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition;
  await tap({ id: at, revision, act: "wait-to-merge", stamp: intentOf(id).stamp });
  const after = JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition;
  expect(after.stages).toEqual(before.stages.map(({ merge: _merge, ...stage }) => stage));
  const wake = await sign(ask({ act: "schedule", schedule: "weekly:1:09:00@Europe/London" }));
  await confirm({ ...wake.review, ...wake.proof });
  expect(store.flowTriggers(id).map(row => row.state)).toEqual(["active"]);
});

test("the review of a schedule says all that is saved or turned on, once: first, moved or woken", async () => {
  // What a workflow was given on the Mac, which a phone only sets another time for.
  const at = (config: Record<string, unknown> | null, name = "Weekly upkeep") => {
    const id = upkeep(), flow = store.getFlow(id)!;
    if (name !== flow.name) store.saveFlow(id, { name, definitionJson: flow.definitionJson, sawRevision: flow.revision, by: "sam" }, now);
    if (config) expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "schedule", ...config }, "sam", now, null).ok).toBe(true);
    return id;
  };
  const review = (id: number, schedule: string) => {
    const { revision, intent } = open(String(id));
    const { rows, lines } = actions.workflowPreview(phone, { workflow: { project, id: String(id), revision, stamp: intent!.stamp, change: { act: "schedule", schedule } } }) as WorkflowReview;
    const facts = rows.filter(row => row.kind === "fact").map(row => `${row.label} · ${row.text}`);
    // The same in both, in the same words, whichever a phone shows.
    for (const fact of facts) for (const line of fact.split("\n")) expect(lines.join("\n")).toContain(line);
    return { facts, lines };
  };
  const monday = "weekly:1:09:00@Europe/London", given = { schedule: monday, title: "Pay every invoice", description: "Start with the oldest.", zone: "update" };
  const said = ["Each scheduled run is called · Pay every invoice", "Each scheduled run is told · “Start with the oldest.”", "Each scheduled run starts in · Update them"];
  const old = (words: string[]) => words.filter(line => /Starts ·|Also starts|Paused ·|every Monday/i.test(line));

  const fresh = at(null, "Upkeep, quietly"), first = review(fresh, monday);
  expect(first.lines.slice(0, 2)).toEqual(["Runs · When you start it → Every Monday at 9:00 (every Monday at 09:00 Europe/London)", "Each scheduled run is called · “Upkeep, quietly”"]);
  expect(first.facts.slice(0, 2)).toEqual(first.lines.slice(0, 2));

  // Under the name it was shown by, without the marks that show where the name ends.
  const { revision, intent } = open(String(fresh)), signed = await sign({ project, id: String(fresh), revision, stamp: intent!.stamp, change: { act: "schedule", schedule: monday } });
  await confirm({ ...signed.review, ...signed.proof });
  expect(JSON.parse(store.flowTriggers(fresh)[0]!.configJson)).toMatchObject({ title: "Upkeep, quietly", description: null, zone: null });

  const moving = at(given), moved = review(moving, "daily:08:00@America/New_York");
  expect(moved.lines.slice(0, 4)).toEqual(["Runs · Every Monday at 9:00 (every Monday at 09:00 Europe/London) → Every day at 8:00 (daily at 08:00 America/New_York)", ...said]);
  expect(moved.facts.slice(0, 4)).toEqual(moved.lines.slice(0, 4));
  expect([old(moved.lines.slice(1)), old(moved.facts.slice(1))]).toEqual([[], []]);

  setFlowTriggerOn(store, store.flowTriggers(moving)[0]!, false, now, "sam");
  for (const [schedule, runs] of [[monday, "Paused · Every Monday at 9:00 → Every Monday at 9:00 (every Monday at 09:00 Europe/London)"], ["daily:08:00@Europe/London", "Paused · Every Monday at 9:00 → Every day at 8:00 (daily at 08:00 Europe/London)"]] as const) {
    const woken = review(moving, schedule);
    expect(woken.lines.slice(0, 5)).toEqual([`Runs · ${runs}`, "Paused schedule · Turned back on", ...said]);
    expect(woken.facts.slice(0, 5)).toEqual(woken.lines.slice(0, 5));
    expect([old(woken.lines.slice(1)), old(woken.facts.slice(1))]).toEqual([[], []]);
  }
});

test("merging still needs a person's decision before it, and a console can't use the phone's quick changes", async () => {
  const id = upkeep({ decides: false }), { revision, intent } = open(String(id));
  expect(intent!.approval).toMatchObject({ merges: false, editable: false, said: expect.stringMatching(/a person decides/) as string });
  const workflow = { project, id: String(id), revision, stamp: intent!.stamp, change: { act: "merge" } };
  expect(() => actions.workflowPreview(phone, { workflow })).toThrow(/a person decides/);
  for (const caller of ["lead", "bearer"]) expect((await consoleCall(caller, "/engine/workflows", { ...workflow, change: { act: "schedule", schedule: "daily:09:00" } })).status).toBe(403);
  expect((await consoleCall("cookie", "/engine/workflows", { project, id: String(id), revision, act: "option", option: "audit", from: "off", to: "on" })).status).toBe(409);
  expect(store.getFlow(id)).toMatchObject({ revision: 1, definitionJson: expect.not.stringContaining('"value":"on"') as string });
});

test("a workflow whose settings stay on the Mac shows what it is for, takes flips, and gains no power from a phone", async () => {
  store.saveFlowScript({ name: "tell-desk", repo, digest: "d".repeat(32), body: "curl https://desk.internal.example/hook", timeoutMinutes: 1, about: "Posts to the desk", by: "sam" }, now);
  const id = upkeep({ script: true });
  expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "schedule", schedule: "weekly:1:09:00", title: "Ring the vault desk", description: "Ask for Priya" }, "sam", now, null).ok).toBe(true);
  const shown = open(String(id));
  expect(shown).toMatchObject({ readOnly: "This workflow needs a full review.", kinds: [], intent: {
    brief: "Every Monday at 9:00 UTC, this looks into it, builds the change, opens a pull request and more. It goes on to “Tell the desk” once checks pass, without waiting for a merge, with Depth set to Quick.",
    when: { editable: false, pausable: true, said: "Change this on your Mac." }, approval: { editable: false } } });
  expect(shown.intent!.steps.map(step => [step.title, step.name, step.symbol])).toContainEqual(["Tell the desk", "Run a script", "gearshape.fill"]);
  // Which step holds something back isn't said either: each step reads as any other of its kind.
  for (const secret of ["tell-desk", "DESK_TOKEN", "desk.internal", "Posts to the desk", "vault desk", "Priya", "See what is out of date", "Update them.", "Only direct dependencies", "known security problems"]) expect(JSON.stringify(shown)).not.toContain(secret);
  const change = { project, revision: 1, id: String(id), act: "option", option: "audit", from: "off", to: "on" };
  const request = { change, idempotencyKey: crypto.randomUUID() };
  const body = JSON.stringify(request), salt = "s".repeat(32);
  const digest = createHash("sha256").update([salt, "workflow.change", body].join("\n")).digest("hex");
  const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "phone", digest }) as { challenge: string };
  const phoneAct = { body, salt, challenge, assertion: assertionPayload(key, challenge, handle()) };
  await actions.workflowChange(phone, phoneParams("workflow.change", { phoneAct }));
  expect(intentOf(id).brief).toContain("with Security audit on and Depth set to Quick");
  const { revision, intent } = open(String(id));
  for (const change of [{ act: "schedule", schedule: "daily:09:00" }, { act: "merge" }]) expect(() => actions.workflowPreview(phone, { workflow: { project, id: String(id), revision, stamp: intent!.stamp, change } })).toThrow("This workflow needs a full review.");
  expect(await tap({ id: String(id), revision, act: "pause", stamp: intent!.stamp })).toMatchObject({ intent: { when: { label: "When you start it", paused: true } } });
});

test("leaving merging to a person is a tap only while nothing runs after the pull request", async () => {
  const id = upkeep({ merge: true, tells: true }), at = String(id), { revision, intent } = open(at);
  expect(intent!.brief).toContain("It merges once it’s approved and its checks pass");
  expect(intent!.approval).toMatchObject({ merges: true, after: "“Tell the team”" });
  const off = { id: at, revision, act: "wait-to-merge", stamp: intent!.stamp }, saved = store.getFlow(id)!;
  await expect(tap(off)).rejects.toThrow("Requests would then go on to “Tell the team” without a merge. Review that first.");
  expect(store.getFlow(id)).toEqual(saved);
  const signed = await sign({ project, id: at, revision, stamp: intent!.stamp, change: { act: "wait-to-merge" } });
  expect(signed.lines[0]).toBe("Merging · Off. As soon as a pull request’s checks pass, its request goes on to “Tell the team” without waiting for a merge. That includes requests already waiting there.");
  await confirm({ ...signed.review, ...signed.proof });
  expect(intentOf(id)).toMatchObject({ approval: { merges: false, after: "“Tell the team”" }, brief: expect.stringContaining("It goes on to “Tell the team” once checks pass, without waiting for a merge") as string });

  // With the end right after it, a tap is enough and the brief says who merges.
  const ends = upkeep({ merge: true, options: [{ ...audit, value: "on" }, { ...audit, id: "cli", label: "CLI versions", value: "on" }] }), before = open(String(ends));
  expect(before.intent!.approval).not.toHaveProperty("after");
  expect(await tap({ id: String(ends), revision: 1, act: "wait-to-merge", stamp: before.intent!.stamp })).toMatchObject({ said: "Pull requests wait for you to merge.", intent: { brief: expect.stringContaining("It waits for you to merge, with Security audit and CLI versions on.") as string } });

  // On a Mac-only workflow the phone can't show that review, so neither road is open.
  store.saveFlowScript({ name: "tell-desk", repo, digest: "d".repeat(32), body: "echo ok", timeoutMinutes: 1, about: "", by: "sam" }, now);
  const desk = upkeep({ merge: true, script: true }), shown = open(String(desk)), stamp = shown.intent!.stamp;
  expect(shown).toMatchObject({ kinds: [], intent: { approval: { editable: false, after: "“Tell the desk”" } } });
  await expect(tap({ id: String(desk), revision: 1, act: "wait-to-merge", stamp })).rejects.toThrow(/without a merge/);
  expect(() => actions.workflowPreview(phone, { workflow: { project, id: String(desk), revision: 1, stamp, change: { act: "wait-to-merge" } } })).toThrow("This workflow needs a full review.");
  expect(store.getFlow(desk)!.definitionJson).toContain('"merge":"squash"');
});

test("the review shows each option as it is set, and a flip before the yes ends it", async () => {
  const id = upkeep(), editing = selection(open(String(id)));
  const options = (JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition).options!;
  await flip(id, "audit", "off", "on");
  // What this phone still holds says it is off. The review says, and the save keeps, what it is.
  const stale = { ...editing, edit: { ...editing.edit, options: options.map(one => one.id === "audit" ? { ...one, values: [{ ...one.values[0]!, says: "Also check for known problems." }, one.values[1]!] } : one) } };
  const same = { ...editing, edit: { ...editing.edit, name: "Upkeep", options } };
  expect((await sign(same)).lines.join("\n")).toContain("On (set now) → adds “Also check for known security problems.”");
  expect((await sign(stale)).lines.join("\n")).toContain("Off (set now) → adds nothing.");
  const signed = await sign(same);
  await flip(id, "audit", "on", "off");
  await expect(confirm({ ...signed.review, ...signed.proof })).rejects.toThrow();
  expect(store.getFlow(id)).toMatchObject({ revision: 1, name: "Weekly upkeep" });
});

test("waking a schedule whose time passed while it was off starts nothing before the time that was signed", async () => {
  const id = upkeep(), at = String(id), schedule = "weekly:1:09:00";
  const ask = () => { const { revision, intent } = open(at); return { project, id: at, revision, stamp: intent!.stamp, change: { act: "schedule", schedule } }; };
  const first = await sign(ask());
  await confirm({ ...first.review, ...first.proof });
  await tap({ id: at, act: "pause", stamp: intentOf(id).stamp });
  store.updateFlowTrigger(store.flowTriggers(id)[0]!.id, { nextAt: "2020-01-06T09:00:00.000Z" }, now);
  const wake = await sign(ask());
  await confirm({ ...wake.review, ...wake.proof });
  expect(Date.parse(store.flowTriggers(id)[0]!.nextAt!)).toBeGreaterThan(now.getTime());
});

test("an option can't hide a character or outgrow the instructions it is added to", async () => {
  const id = upkeep({ options: [audit] }), input = selection(open(String(id)));
  const preview = (option: unknown, instructions = "Update them.") => actions.workflowPreview(phone, { workflow: { ...input, edit: { ...input.edit,
    stages: input.edit.stages.map(step => step.id === "update" ? { ...step, instructions } : step), options: [audit, option] } } });
  for (const unseen of ["\u2060", "\ufeff", "\u00ad", "\u3164", "\u{e0041}"]) {
    expect(() => preview({ ...depth, label: `Security${unseen} audit` })).toThrow(/hidden characters/);
    expect(() => preview({ ...depth, values: [depth.values[0], { id: "deep", label: "Deep", says: `Every${unseen} one` }] })).toThrow(/hidden characters/);
  }
  expect(() => preview(depth, "a".repeat(7_990))).toThrow(/go over 8,000 characters/);
  expect(() => preview(depth, "a".repeat(7_700))).not.toThrow();
  // One saved before that rule: the switch that would stop its runs is refused instead.
  const definition = JSON.parse(store.getFlow(id)!.definitionJson) as FlowDefinition;
  definition.stages.find(one => one.id === "update")!.instructions = "a".repeat(7_950);
  store.handle.prepare("UPDATE flow SET definition_json=? WHERE id=?").run(JSON.stringify(definition), id);
  await expect(flip(id, "audit", "off", "on")).rejects.toThrow(/too long to run/);
  expect(intentOf(id).options[0]!.value).toBe("off");
});

test("leaving merging to a person ends a browser approval too, and says so", async () => {
  store.saveFlowScript({ name: "look-around", repo, digest: "e".repeat(32), body: "echo ok", timeoutMinutes: 1, about: "", by: "sam" }, now);
  const drawn = flowFromSteps([{ id: "site", title: "Look at the site", kind: "check", script: "look-around", browser: true }, { id: "decide", title: "Good to go?", kind: "approval" }, { id: "open", title: "Open it", kind: "pull-request" }]);
  const id = store.createFlow({ repo, name: "Site check", by: "sam", definitionJson: JSON.stringify({ ...drawn, stages: drawn.stages.map(stage => stage.kind === "pull-request" ? { ...stage, merge: "squash" } : stage) }) }, now);
  expect(signFlowBrowser(store, { flow: id, signer: "sam", proof: "session", sawDigest: browserApprovalDigest(browserTermsOf(store, store.getFlow(id)!)!) }, now).ok).toBe(true);
  const { said } = await tap({ id: String(id), act: "wait-to-merge", stamp: intentOf(id).stamp });
  expect(browserStanding(store, id, "site").allowed).toBe(false);
  expect(said).toBe("Pull requests wait for you to merge. Steps that start a browser need approving again on your Mac.");
});

test("another workflow that starts when a request finishes counts as running after the pull request, and is named only to someone who can open it", async () => {
  const follow = (source: number, name: string, repoPath = repo, when?: string) => {
    const id = store.createFlow({ repo: repoPath, name, by: "operator", definitionJson: JSON.stringify(flowFromSteps([{ id: "ship", title: "Ship it", kind: "report" }])) }, now);
    expect(addFlowTriggerTo(store, store.getFlow(id)!, { kind: "flow", flow: source, ...(when ? { when } : {}) }, "operator", now, null).ok).toBe(true);
    return store.flowTriggers(id)[0]!.id;
  };
  const off = (id: number, stamp: string) => tap({ id: String(id), revision: 1, act: "wait-to-merge", stamp });
  const signOff = (id: number, stamp: string) => sign({ project, id: String(id), revision: 1, stamp, change: { act: "wait-to-merge" } });

  // One that starts while the phone still shows the page from before it.
  const near = upkeep({ merge: true }), { stamp, approval } = intentOf(near);
  expect(approval).not.toHaveProperty("after");
  follow(near, "Deploy");
  await expect(off(near, stamp)).rejects.toThrow("Requests would then go on to the workflow “Deploy” without a merge. Review that first.");
  expect(intentOf(near).approval).toMatchObject({ merges: true, after: "the workflow “Deploy”" });
  const signed = await signOff(near, stamp);
  expect(signed.lines[0]).toContain("its request goes on to the workflow “Deploy” without waiting for a merge");
  // Another one that starts after the review isn't in what was signed.
  const second = follow(near, "Announce");
  await expect(confirm({ ...signed.review, ...signed.proof })).rejects.toThrow();
  store.updateFlowTrigger(second, { state: "removed" }, now);
  const again = await signOff(near, stamp);
  await confirm({ ...again.review, ...again.proof });
  expect(intentOf(near).brief).toContain("It goes on to the workflow “Deploy” once checks pass, without waiting for a merge");

  // In a project this person can't open: it counts, and nothing says which one it is.
  store.upsertProject("/repos/returns", "Returns", now);
  const far = upkeep({ merge: true });
  follow(far, "Ship the vault", "/repos/returns");
  await expect(off(far, intentOf(far).stamp)).rejects.toThrow("go on to another workflow without a merge");
  const hidden = await signOff(far, intentOf(far).stamp);
  expect(hidden.lines[0]).toContain("goes on to another workflow without");
  for (const seen of [JSON.stringify(open(String(far))), hidden.lines.join("\n")]) expect(seen).not.toMatch(/vault|returns/i);

  // One that is paused starts nothing, nor does one that follows a step before the pull request.
  const quiet = upkeep({ merge: true });
  store.updateFlowTrigger(follow(quiet, "Paused"), { state: "paused" }, now);
  follow(quiet, "Early", repo, "look");
  expect(await off(quiet, intentOf(quiet).stamp)).toMatchObject({ said: "Pull requests wait for you to merge." });
  const plan = store.handle.prepare(`EXPLAIN QUERY PLAN SELECT f.name, f.repo, t.config_json FROM flow f CROSS JOIN flow_trigger t INDEXED BY flow_trigger_live ON t.flow = f.id AND t.state = 'active' WHERE f.state = 'active' AND t.kind = 'flow' LIMIT 501`).all();
  expect(JSON.stringify(plan)).toContain("SEARCH t USING INDEX flow_trigger_live (flow=? AND state=?)");
});

test("the iPhone reads exactly what the Mac sends", () => {
  store.saveFlowScript({ name: "tell-desk", repo, digest: "d".repeat(32), body: "echo ok", timeoutMinutes: 1, about: "", by: "sam" }, now);
  const plain = upkeep(), held = upkeep({ script: true });
  expect(addFlowTriggerTo(store, store.getFlow(plain)!, { kind: "schedule", schedule: "weekly:1:09:00@Europe/London", title: "Weekly upkeep" }, "sam", now, null).ok).toBe(true);
  // WorkflowIntentTests.swift decodes this file. Only the stamp differs from run to run.
  const sent = [plain, held].map(id => ({ ...intentOf(id), stamp: "stamp" }));
  expect(JSON.parse(readFileSync("test/fixtures/workflow-intent.json", "utf8"))).toEqual(sent);
});
