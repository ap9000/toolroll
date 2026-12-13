import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "../claim.js";
import { storeEvidence } from "../evidence.js";
import { mintApiToken } from "../api-tokens.js";
import { register } from "../runner.js";
import { addApprover, propose } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { initLocalMode, openStore, type Store } from "../store.js";
import { presented, T0 } from "../../test/serve-kit.js";
import { serverRequest } from "../../test/server-request.js";
import type { CommandCatalog } from "../contracts/command-catalog.js";
import { commandDescriptionSchema } from "../contracts/commands.js";
import { pairedControls } from "../commands/availability.js";
import { activatePendingDevice, revokePairedDeviceRecord, savePendingDevice } from "../companion/store.js";
import { taskControlOf } from "../task-control.js";
import { steerCapabilityOf } from "../steer-capabilities.js";
import { localApprovalEligible } from "../scope.js";

const cookies: Record<string, string> = {};
let store: Store, server: ReturnType<typeof createDecisionServer>, evidenceRoot: string, worktree: string, repoA: string, repoB: string, readToken: string;
const allowedHosts = ["127.0.0.1:4180"];
const session = (headers: Headers) => headers.getSetCookie().map(line => line.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
async function login(name: string, token: string) {
  const reply = await serverRequest(server, "/login", { "content-type": "application/x-www-form-urlencoded" },
    { method: "POST", body: new URLSearchParams({ name, token }).toString() });
  expect(reply.status).toBe(303);
  return session(reply.headers);
}

function started(id: string, repo: string, sealed = false): number {
  store.createTask({ id, title: `Fix ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  // "Just code": the person's yes with the task, no plan asked for.
  if (sealed) {
    propose(store, { taskId: id, goal: `Fix ${id}`, now: T0 });
    if (!store.sealScopeApproval(id, "alex", T0)) throw new Error("seal");
  }
  const taken = acquire(store, ref, "builder-1", { token: "tok-builder-1", now: new Date(), ttlMs: 3_600_000 });
  if (!taken.ok) throw new Error("claim failed");
  return store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "builder-1", branch: `b-${id}`, worktree, now: new Date(), ...presented(store, ref, "builder") });
}

beforeAll(async () => {
  store = openStore(":memory:");
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  evidenceRoot = realpathSync(mkdtempSync(join(tmpdir(), "so-engine-ev-")));
  worktree = mkdtempSync(join(tmpdir(), "so-engine-wt-"));
  repoA = realpathSync(mkdtempSync(join(tmpdir(), "so-engine-a-")));
  repoB = realpathSync(mkdtempSync(join(tmpdir(), "so-engine-b-")));
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  const by = { name: "alex", token: alex.token };
  const ines = addApprover(store, "ines", T0, by), robin = addApprover(store, "robin", T0, by), vera = addApprover(store, "vera", T0, by);
  if (!ines.ok || !robin.ok || !vera.ok) throw new Error("accounts");
  // ines: an approver over every project, not the operator; robin: limited to repoB; vera: watches.
  expect(store.setAccountProjects("ines", [repoA, repoB], "alex", T0)).toEqual({ ok: true });
  expect(store.setAccountProjects("robin", [repoB], "alex", T0)).toEqual({ ok: true });
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account: "alex", name: "terminal", secretHash: minted.hash, access: "read", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
  readToken = minted.token;
  register(store, { name: "builder-1", host: "here", capacity: 4, repos: [repoA, repoB], now: new Date(), newToken: () => "tok-builder-1" });
  // A live build in repoA writing its records, and a finished result in repoA with a two-file patch.
  started("t-live", repoA);
  const resultRun = started("t-done", repoA, true);
  store.finishRun(resultRun, { outcome: "built", committed: true, now: new Date() });
  store.setTaskState("t-done", "done", T0);
  storeEvidence(store, evidenceRoot, resultRun, "terminal-diff", "diff.patch", Buffer.from("diff --git a/a b/a"), "git diff (exit 0)", T0, { captureStatus: "ok" });
  started("t-b", repoB);
  expect(store.createConsoleTask({ id: "t-review", title: "Update tax", repo: repoA, goal: "Include tax",
    acceptance: [{ id: "c1", statement: "Tax is included", evidence: ["check"] }], filedVia: "cli" }, T0).ok).toBe(true);
  server = createDecisionServer({ store, evidenceRoot, repos: [repoA, repoB], allowedHosts, readWorkers: 0 });
  cookies["operator"] = await login("alex", alex.token);
  cookies["approver"] = await login("ines", ines.token);
  cookies["project-limited"] = await login("robin", robin.token);
  cookies["viewer"] = await login("vera", vera.token);
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const dir of [evidenceRoot, worktree, repoA, repoB]) rmSync(dir, { recursive: true, force: true });
});

const get = (path: string, headers: Record<string, string>) => serverRequest(server, path, headers);
describe("command discovery", () => {
  const catalog = "/engine/commands";
  const commandsOf = (data: CommandCatalog, noun: string) => data.nouns.find(one => one.id === noun)?.actions.map(action => action.id) ?? [];
  const tokenFor = (access: "read" | "act") => {
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account: "alex", name: "catalog-" + access, secretHash: minted.hash, access,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
    return minted;
  };

  test("descriptions retain admission and the current attempt's controls for each caller", async () => {
    const actToken = tokenFor("act");
    for (const persona of ["operator", "approver", "viewer", "project-limited", "remote-read", "remote-act"]) {
      const remote = persona.startsWith("remote");
      const headers: Record<string, string> = remote ? { authorization: "Bearer " + (persona === "remote-act" ? actToken.token : readToken) } : { cookie: cookies[persona]! };
      const response = await get(catalog, headers);
      expect(response.status, persona).toBe(200);
      const bytes = response.body;
      expect(bytes).not.toMatch(/"owner":|"nonce":|"csrf":|task\.act\./);
      const data = JSON.parse(bytes) as CommandCatalog;
      const available = data.commands.filter(c => c.availability.state === "available").map(c => c.id);
      for (const command of data.commands) expect(commandDescriptionSchema.parse(command)).toEqual(command);
      const canAct = !["viewer", "remote-read"].includes(persona);
      const limited = persona === "project-limited";
      expect(available.includes("model.set"), persona).toBe(persona === "operator");
      expect(available.includes("task.new"), persona).toBe(canAct);
      expect(available.includes("task.move-to-roadmap") && remote).toBe(false);
      const id = limited ? "t-b" : "t-live";
      const control = taskControlOf(store, store.lookupRef(id)!.id, new Date());
      expect(control.kind).toBe("stop");
      const capability = control.kind === "stop" ? steerCapabilityOf(store, control.run, new Date()) : null;
      const actions = commandsOf(data, id).filter(id => available.includes(id));
      expect(actions.includes("task.stop"), persona).toBe(!remote && canAct && !!capability?.stop);
      if (persona === "remote-act") expect(data.commands.find(c => c.id === "task.stop")?.availability.state).toBe("open-in-browser");
      expect(actions.includes("task.pause"), persona).toBe(!remote && canAct && !!capability?.pause);
      expect(actions.includes("task.assign"), persona).toBe(canAct);
      expect(actions.includes("task.resume"), persona).toBe(false);
      expect(actions.includes("task.complete"), persona).toBe(false);
      expect(commandsOf(data, "t-done")).not.toContain("task.stop");
      expect(commandsOf(data, "t-done").includes("task.diff"), persona).toBe(!limited);
      const approval = data.nouns.find(one => one.id === "t-review")?.actions.find(one => one.id === "task.approve");
      expect(Boolean(approval), persona).toBe(canAct && !limited);
      if (approval) expect(approval.href).toBe("/t/t-review?decide=1");
      if (limited) {
        expect(bytes).not.toContain(repoA);
        expect(bytes).not.toContain("t-live");
        expect(bytes).not.toContain("t-done");
      }
    }
  });

  test("conditional reads partition sessions, scopes and context, and prove standing before a 304", async () => {
    const token = tokenFor("read");
    const headers = { authorization: "Bearer " + token.token };
    const first = await get(catalog, headers);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toContain("private");
    const tag = first.headers.get("etag")!;
    expect(tag).toBeTruthy();
    const conditional = { ...headers, "if-none-match": tag };
    expect((await get(catalog, conditional)).status).toBe(304);
    expect((await get(catalog + "?context=card", conditional)).status).toBe(200);
    expect((await get(catalog, { cookie: cookies["operator"]!, "if-none-match": tag })).status).toBe(200);
    store.revokeApiToken(token.id, "alex", new Date());
    const revoked = await get(catalog, conditional);
    expect(revoked.status).toBe(303);
    expect(revoked.headers.get("etag")).toBeNull();
    expect(revoked.body).not.toContain("t-live");
  });

  test("hidden targets never enter bytes, and trigger changes invalidate only authorised listings", async () => {
    const flow = store.createFlow({ name: "Wholesale invoices", repo: repoA, definitionJson: "{}", by: "alex" }, T0);
    const trigger = store.addFlowTrigger({ flow, kind: "button", configJson: JSON.stringify({ kind: "button", label: "Send invoices", questions: [] }),
      hookHash: null, cursor: null, nextAt: null, by: "alex" }, T0);
    const cookie = cookies["operator"]!;
    const first = await get(catalog, { cookie });
    expect(commandsOf(JSON.parse(first.body) as CommandCatalog, String(flow))).toContain("flow.pause");
    const headers = { "if-none-match": first.headers.get("etag")!, cookie };
    expect((await get(catalog, headers)).status).toBe(304);
    const limited = await get(catalog + "?task=t-live&q=invoices", { ...headers, cookie: cookies["project-limited"]! });
    expect(limited.status).toBe(200);
    expect(limited.body).not.toMatch(/Wholesale invoices|Send invoices|t-live/);
    store.updateFlowTrigger(trigger, { state: "paused" }, new Date());
    const changed = await get(catalog, headers);
    expect(changed.status).toBe(200);
    expect(commandsOf(JSON.parse(changed.body) as CommandCatalog, String(flow))).toEqual(["flow.resume"]);
  });

  test("a saved browser session must still exist before a conditional response", async () => {
    const cookie = cookies.viewer!;
    const first = await get(catalog, { cookie });
    const headers = { cookie, "if-none-match": first.headers.get("etag")! };
    expect((await get(catalog, headers)).status).toBe(304);
    store.dropWebSession(store.webSessions("vera")[0]!.idHash);
    const denied = await get(catalog, headers);
    expect([303, 401, 403]).toContain(denied.status);
    expect(denied.body).not.toContain("t-live");
  });

  test("the paired adapter follows device standing and exact live controls without enrolling an HTTP caller", () => {
    const identity = store.workspaceIdentity(), deviceId = "dev_commands";
    const phone = { kind: "paired-device", accountName: "alex", deviceId, workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false } as const;
    const runtime = { store, managedRepos: () => [repoA], visible: (repo: string | null) => repo === repoA };
    savePendingDevice(store.handle, { deviceId, accountName: "alex", deviceName: "Phone", phoneStaticPub: Buffer.alloc(32, 1),
      deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration,
      accountGeneration: store.accountOf("alex")!.generation, createdAt: new Date().toISOString() });
    const ids = (task: string) => pairedControls(runtime, phone, task, new Date()).map(c => commandDescriptionSchema.parse(c).id);
    expect(ids("t-live")).toEqual([]);
    expect(activatePendingDevice(store, deviceId, new Date())).toBe("activated");
    expect(ids("t-live")).toContain("task.stop");
    expect(ids("t-done")).not.toContain("task.stop");
    expect(ids("t-b")).toEqual([]);
    revokePairedDeviceRecord(store.handle, deviceId, new Date());
    expect(ids("t-live")).toEqual([]);
  });
});


test("the local owner sees only eligible reviews and local actions", async () => {
  const local = openStore(join(evidenceRoot, "local.db"), { createdBy: "laptop" });
  const init = initLocalMode(local, { owner: "alex", fenceAvailable: true, now: new Date() });
  expect(init.ok).toBe(true);
  for (const phase of ["build", "plan", "review"] as const) local.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  expect(local.createConsoleTask({ id: "one", title: "Update totals", repo: repoA, goal: "Update totals", filedVia: "cli",
    acceptance: [{ id: "c1", statement: "Tax is included", evidence: ["check"] }] }, T0).ok).toBe(true);
  const app = createDecisionServer({ store: local, evidenceRoot, repo: repoA, allowedHosts, readWorkers: 0 });
  try {
    const link = app.mintLocalLink()!;
    const cookie = session((await serverRequest(app, link)).headers);
    const answer = await serverRequest(app, "/engine/commands?task=one", { cookie });
    expect(answer.status).toBe(200);
    const data = JSON.parse(answer.body) as CommandCatalog;
    expect(data.commands.some(c => c.id === "people.invite")).toBe(false);
    const task = data.nouns.find(one => one.id === "one")!;
    expect(task.actions.some(action => action.id === "task.approve")).toBe(localApprovalEligible(local, "alex", "one").ok);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
    local.close();
  }
});
