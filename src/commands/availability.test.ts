import { unlockPhone } from "../../test/webauthn-test-support.js";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire, finalize } from "../claim.js";
import { storeEvidence } from "../evidence.js";
import { mintApiToken } from "../api-tokens.js";
import { register } from "../runner.js";
import { addApprover, localApprovalEligible, propose } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { initLocalMode, openStore, type Store } from "../store.js";
import { presented, T0, workspaceOf } from "../../test/serve-kit.js";
import { serverRequest } from "../../test/server-request.js";
import type { CommandCatalog } from "../contracts/command-catalog.js";
import { commandDescriptionSchema } from "../contracts/commands.js";
import { pairedControls } from "../commands/availability.js";
import { activatePendingDevice, revokePairedDeviceRecord, savePendingDevice } from "../companion/store.js";
import { randomUUID } from "node:crypto";
import { terminalConnectionSchema } from "../contracts/terminal-connection.js";
import { deviceActors } from "../engine-service.js";
import { requestTaskStop, resumeBindingOf } from "../task-control.js";
import * as registry from "../server/handler-registry.js";
import { ROUTES } from "../server/route-table.js";
import { CompanionWorkError, createCompanionWork } from "../companion/work.js";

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

function started(store: Store, id: string, repo: string, sealed = false): number {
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

function seedTasks(store: Store, evidenceRoot: string) {
  register(store, { name: "builder-1", host: "here", capacity: 8, repos: [repoA, repoB], now: new Date(), newToken: () => "tok-builder-1" });
  // A live build in repoA writing its records, and a finished result in repoA with a saved patch.
  const live = started(store, "t-live", repoA);
  store.setRunPhase(live, "agent-running");
  store.markSteerFolderOpened(live, new Date());
  store.markLiveInputOpened(live, new Date());
  const resultRun = started(store, "t-done", repoA, true);
  store.finishRun(resultRun, { outcome: "built", committed: true, now: new Date() });
  store.setTaskState("t-done", "done", T0);
  storeEvidence(store, evidenceRoot, resultRun, "terminal-diff", "diff.patch", Buffer.from("diff --git a/a b/a"), "git diff (exit 0)", T0, { captureStatus: "ok" });
  started(store, "t-b", repoB);
  expect(store.createConsoleTask({ id: "t-review", title: "Update tax", repo: repoA, goal: "Include tax",
    acceptance: [{ id: "c1", statement: "Tax is included", evidence: ["check"] }], filedVia: "cli" }, T0).ok).toBe(true);
  const stopped = started(store, "t-paused", repoA, true);
  expect(requestTaskStop(store, { taskId: "t-paused", runId: stopped, by: "alex", via: "web" }, new Date()).ok).toBe(true);
  finalize(store, store.getRun(stopped)!.leaseId!, { kind: "interrupted", runId: stopped, taskId: "t-paused", stopRun: stopped, now: new Date() });
  const held = started(store, "t-held", repoA);
  store.hold(store.getRun(held)!.taskRef, "Waiting for review", null, new Date());
  const runId = started(store, "t-stopping", repoA);
  expect(requestTaskStop(store, { taskId: "t-stopping", runId, by: "alex", via: "web" }, new Date()).ok).toBe(true);
}

// Stop console probes at the last boundary before a write. The real server has
// already resolved the target and proved the session, local act, role and CSRF.
// Read the owning screen separately, without using the catalog as an oracle.
const registerHandlers = registry.createHandlerRegistry;
function matrixServer(options: Parameters<typeof createDecisionServer>[0]) {
  const observer = vi.spyOn(registry, "createHandlerRegistry").mockImplementation(rows => {
    const handlers = registerHandlers(rows);
    const dispatch = handlers.console.bind(handlers);
    handlers.console = async (route, ctx) => {
      if (ctx.request.headers["x-test-admission"] === route.id && route.method === "POST") {
        ctx.response.writeHead(204).end();
        return;
      }
      return dispatch(route, ctx);
    };
    return handlers;
  });
  try { return createDecisionServer(options); } finally { observer.mockRestore(); }
}

type HeadersFor = Record<string, string>;
const states = ["t-live", "t-b", "t-done", "t-review", "t-held", "t-stopping", "t-paused"];
async function compareOwners(app: typeof server, db: Store, persona: string, headers: HeadersFor, tasks: string[]) {
  const get = (path: string) => serverRequest(app, path, headers);
  const response = await get("/engine/commands");
  expect(response.status, persona).toBe(200);
  expect(response.body).not.toMatch(/"owner":|"nonce":|"csrf":|task\.act\./);
  const data = JSON.parse(response.body) as CommandCatalog;
  for (const command of data.commands) expect(commandDescriptionSchema.parse(command)).toEqual(command);
  const offered = (id: string, target?: string) =>
    target === undefined || data.nouns.some(n => n.id === target && n.actions.some(a => a.id === id))
      ? data.commands.find(c => c.id === id)?.availability.state : undefined;
  const browser = !!headers.cookie;
  if (browser) {
    expect(data.destinations, persona).toContainEqual({ id: "help.whats-new", href: "/whats-new" });
    const notes = await get("/whats-new");
    expect(notes.status, persona).toBe(200);
    expect(workspaceOf(notes.body).view?.kind, persona).toBe("whats-new");
  }
  // Both API tokens belong to alex. A browser-only link must work in that same account's
  // actual browser session and must never be reported as executable by the token.
  const remote = browser ? null : terminalConnectionSchema.parse(JSON.parse((await serverRequest(app, "/engine/connection",
    { ...headers, "x-toolroll-client": "terminal-remote" })).body));
  const web = browser ? headers : { cookie: cookies.operator! };
  const webGet = (path: string) => serverRequest(app, path, web);
  const home = workspaceOf((await webGet("/")).body);
  const { csrf } = home;
  if (remote) expect(remote.principal.account).toBe(home.user);
  const webState = browser ? "available" : "open-in-browser";
  const json = (path: string, body: unknown) => serverRequest(app, path, {
    ...headers, "content-type": "application/json",
    ...(browser ? { origin: "http://" + allowedHosts[0], "x-csrf-token": csrf }
      : path.startsWith("/api/handoff/") ? { "x-toolroll-client": "terminal-remote",
          "x-toolroll-workspace": db.workspaceIdentity().id, "x-toolroll-recovery": db.workspaceIdentity().recoveryGeneration } : {}),
  }, { method: "POST", body: JSON.stringify(body) });
  const admitted = async (owner: string, task = "one", repo = "") => {
    const route = ROUTES.find(r => r.id === owner)!;
    const path = route.sample.replace("/one/", "/" + task + "/");
    const reply = await serverRequest(app, path, { ...web, "x-test-admission": owner,
      "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: new URLSearchParams({ csrf, repo }).toString() });
    expect([204, 403, 404], persona + " " + path).toContain(reply.status);
    return reply.status === 204 && (!remote || remote.principal.access === "act");
  };
  const cli = async (...argv: string[]) => {
    const answer = await json("/api/cli", { argv: [...argv, "--json"] });
    expect([200, 403], persona + " " + argv[1]).toContain(answer.status);
    return answer.status === 200 && JSON.parse(answer.body).exitCode === 0;
  };
  if (persona === "local-owner") {
    const invite = await admitted("people.invite") && (await webGet("/people")).status === 200;
    expect(offered("people.invite")).toBe(invite ? webState : undefined);
  }
  const models = await webGet("/settings/models");
  const settings = models.status === 200 ? workspaceOf(models.body).view : null;
  const changeModels = await admitted("settings.models-agent") && settings?.kind === "settings-models" && settings.view.canManage;
  expect(offered("model.set"), persona).toBe(changeModels ? webState : undefined);
  for (const repo of new Set(tasks.map(task => db.lookupRef(task)!.repo!))) {
    const file = browser ? await admitted("tasks.add", "one", repo) && (await get("/tasks/new?project=" + encodeURIComponent(repo))).status === 200
      : await cli("task", "add", "Reconcile the totals", "--repo", repo, "--key", randomUUID().replaceAll("-", ""));
    expect(offered("task.new", repo), persona + " " + repo).toBe(file ? "available" : undefined);
  }
  for (const task of tasks) {
    const path = "/t/" + task;
    const label = persona + " " + task;
    const check = (id: string, eligible: boolean, state = webState) =>
      expect.soft(offered("task." + id, task), label + " " + id).toBe(eligible ? state : undefined);
    const page = await webGet(path);
    const screen = page.status === 200 ? workspaceOf(page.body).view : null;
    const view = screen?.kind === "task" ? screen : null;
    const bar = view?.manage.find(s => s.content.kind === "task-diagnostics")?.content;
    const options = bar?.kind === "task-diagnostics" ? bar.actsBar : null;
    const card = view?.lead.find(b => b.key === "control")?.control;
    const control = card && !card.inert ? card.control : null;
    const allowed = (verb: string) => admitted("task.act." + verb, task);
    const diff = await get(path + "/diff");
    check("diff", diff.status === 200 && JSON.parse(diff.body).problem === null, "available");
    const handoff = await json("/api/handoff/task/" + task + "/assign-person", { person: "ines" });
    expect([200, 400, 403, 404], label).toContain(handoff.status);
    check("assign", handoff.status === 200, "available");
    check("stop", await allowed("stop") && (view?.stop != null || control?.kind === "stop"));
    check("pause", await allowed("pause") && (view?.pause?.state === null || card?.livePause?.state === null));
    check("resume", await allowed("resume") && control?.kind === "paused" && !!db.accountOf(home.user)?.passwordSet);
    check("approve", await allowed("approve") && !!view?.approve?.fields.nonce &&
      (persona !== "local-owner" || localApprovalEligible(db, home.user, task).ok));
    check("cancel", await allowed("cancel") && view?.cancel != null);
    const move = await serverRequest(app, "/work/move-to-roadmap/preview", { ...web, "content-type": "application/json", "x-csrf-token": csrf },
      { method: "POST", body: JSON.stringify({ taskIds: [task], csrf }) });
    check("move-to-roadmap", await allowed("move-to-roadmap") && move.status === 200 && JSON.parse(move.body).preview.eligible.length > 0);
    if (!browser) {
      const complete = view?.result?.selected.complete;
      check("complete", !!complete && await cli("task", "complete", task, "--digest", complete.receipt), "available");
      check("steer", !!view?.steering?.steer && await cli("task", "steer", task, "--note", "Keep the receipt number.", "--key", randomUUID()), "available");
      const held = options?.unholdLabel === "Remove hold";
      check("unhold", held && await cli("task", "unhold", task), "available");
      check("hold", !!options?.showHold && !held && await cli("task", "hold", task, "--reason", "Review totals"), "available");
    } else {
      check("complete", await allowed("complete") && view?.result?.selected.complete != null);
      check("steer", await allowed("steer") && view?.steering?.steer != null);
      const held = options?.unholdLabel === "Remove hold";
      check("hold", await allowed("hold") && !!options?.showHold && !held);
      check("unhold", await allowed("unhold") && held);
      for (const action of data.nouns.find(n => n.id === task)?.actions ?? []) {
        if (action.id === "task.hold" || action.id === "task.unhold") expect(action.href).toBe(path + "#task-diagnostics");
        if (action.id === "task.approve") expect(action.href).toBe(path + "?decide=1");
      }
    }
  }
  return response.body;
}

beforeAll(async () => {
  evidenceRoot = realpathSync(mkdtempSync(join(tmpdir(), "so-engine-ev-")));
  store = openStore(join(evidenceRoot, "console.db"));
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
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
  seedTasks(store, evidenceRoot);
  server = matrixServer({ store, evidenceRoot, repos: [repoA, repoB], allowedHosts, readWorkers: 0 });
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

  test.each(["operator", "approver", "viewer", "project-limited", "remote-read", "remote-act"])(
    "%s sees exactly the actions admitted for each task and offered by its owner", async persona => {
      const headers: HeadersFor = persona.startsWith("remote")
        ? { authorization: "Bearer " + (persona === "remote-act" ? tokenFor("act").token : readToken) }
        : { cookie: cookies[persona]! };
      const bytes = await compareOwners(server, store, persona, headers, states);
      if (persona === "project-limited") {
        expect(bytes).not.toContain(repoA);
        expect(bytes).not.toContain("t-live");
        expect(bytes).not.toContain("t-done");
      }
    });

  test("a remote CLI command needs a database the CLI can open", async () => {
    const memory = openStore(":memory:");
    memory.createTask({ id: "existing", title: "Review the order" }, T0);
    memory.placeTask(memory.refFor("built-in", "existing", "ours").id, repoA);
    const app = matrixServer({ store: memory, evidenceRoot, repos: [repoA], allowedHosts, readWorkers: 0 });
    try {
      const owner = addApprover(memory, "alex", T0);
      if (!owner.ok) throw Error("owner");
      const token = mintApiToken();
      memory.createApiToken({ id: token.id, account: "alex", name: "memory", secretHash: token.hash, access: "act",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
      const headers = { authorization: "Bearer " + token.token, "content-type": "application/json" };
      const listing = await serverRequest(app, catalog, headers);
      expect(listing.status).toBe(200);
      const command = (JSON.parse(listing.body) as CommandCatalog).commands.find(c => c.id === "task.new");
      const answer = await serverRequest(app, "/api/cli", headers, { method: "POST",
        body: JSON.stringify({ argv: ["task", "add", "Reconcile totals", "--repo", repoA, "--key", randomUUID().replaceAll("-", ""), "--json"] }) });
      expect(JSON.parse(JSON.parse(answer.body).stdout)).toMatchObject({ reason: "failed", command: "task add" });
      expect(command?.availability.state === "available").toBe(answer.status === 200 && JSON.parse(answer.body).exitCode === 0);
    } finally {
      await new Promise<void>(resolve => app.close(() => resolve()));
      memory.close();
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

  test("paired descriptions follow the real phone controls across changes of standing", async () => {
    const identity = store.workspaceIdentity(), deviceId = "dev_commands";
    const phone = { kind: "paired-device", accountName: "alex", deviceId, workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false } as const;
    const runtime = { store, managedRepos: () => [repoA], visible: (repo: string | null) => repo === repoA };
    savePendingDevice(store.handle, { deviceId, accountName: "alex", deviceName: "Phone", phoneStaticPub: Buffer.alloc(32, 1),
      deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration,
      accountGeneration: store.accountOf("alex")!.generation, createdAt: new Date().toISOString() });
    const ids = (task: string) => pairedControls(runtime, phone, task, new Date()).map(c => commandDescriptionSchema.parse(c).id);
    const gate = deviceActors(runtime, { sameWorkspace: true });
    const compare = async (task: string) => {
      const work = createCompanionWork({ runtime: { ...runtime, evidenceRoot, clock: () => new Date(),
        familyOf: task => store.taskFamilyOf(task, [repoA], false), runVisible: run => store.refForId(run.taskRef)?.repo === repoA } });
      const ref = store.lookupRef(task)!;
      const run = store.runsFor(ref.id)[0]?.id ?? 999;
      const offered = ids(task);
      // The stopped-run RPC binds the stop before it asks for passkey proof.
      const resumable = gate.stands(phone) && gate.canSee(phone, ref.repo) && !!resumeBindingOf(store, task, run, new Date());
      expect(offered.includes("task.resume"), task).toBe(resumable);
      for (const method of ["task.steer", "task.pause", "task.stop"]) {
        const result = await work.call(phone, method, { task, run, idempotencyKey: randomUUID(),
          ...(method === "task.steer" ? { note: "Keep the receipt number." } : {}) }).then(reply =>
          // Replaying a stop acknowledges the existing request, without offering another Stop.
          (reply as { repeated?: boolean }).repeated ? "repeated" : "ok", error => {
          if (!(error instanceof CompanionWorkError)) throw error;
          return error.code;
        });
        expect(["ok", "repeated", "standing_revoked", "not_found", "cannot_steer", "refused", "attempt_ended", "stale"]).toContain(result);
        expect(offered.includes(method), task + " " + method + " " + result).toBe(result === "ok");
      }
    };
    for (const task of states) await compare(task);
    expect(activatePendingDevice(store, deviceId, new Date())).toBe("activated");
    await unlockPhone(store, () => new Date(), phone);
    for (const task of states) await compare(task);
    revokePairedDeviceRecord(store.handle, deviceId, new Date());
    for (const task of states) await compare(task);
  });
});


test("the local owner sees only eligible reviews and local actions", async () => {
  const local = openStore(join(evidenceRoot, "local.db"), { createdBy: "laptop" });
  const init = initLocalMode(local, { owner: "alex", fenceAvailable: true, now: new Date() });
  expect(init.ok).toBe(true);
  for (const phase of ["build", "plan", "review"] as const) local.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const root = join(evidenceRoot, "local-evidence");
  seedTasks(local, root);
  const app = matrixServer({ store: local, evidenceRoot: root, repo: repoA, allowedHosts, readWorkers: 0 });
  try {
    const link = app.mintLocalLink()!;
    const cookie = session((await serverRequest(app, link)).headers);
    await compareOwners(app, local, "local-owner", { cookie }, states);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
    local.close();
  }
});
