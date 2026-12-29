import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { liveBuild, LIVE_REPO } from "../../test/live-steer-fixture.js";
import { serverRequest } from "../../test/server-request.js";
import { mintApiToken } from "../api-tokens.js";
import { injectBootIdentity } from "../boot-identity.js";
import { sessionInfoSchema, type SessionInfo } from "../contracts/engine-api.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { injectMachineIdentity } from "../machine-identity.js";
import { setOwnerMode } from "../owner-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { withSessionUsage } from "../session-usage.js";
import { openStore } from "../store.js";

const now = new Date("2026-12-02T12:00:00Z");
const start = "2026-12-02T11:59:00.000Z";
const end = "2026-12-02T11:59:30.000Z";
const host = "127.0.0.1:49211";
const machine = "a".repeat(32);
const boot = "00000000-0000-4000-8000-000000000001";

async function world(localRunner = "builder-1") {
  injectMachineIdentity({ ok: true, id: machine, source: "injected" }, ["here"]);
  injectBootIdentity({ ok: true, id: boot, source: "injected" });
  onTestFinished(() => { injectMachineIdentity(null); injectBootIdentity(null); });
  const root = mkdtempSync(join(tmpdir(), "session-info-"));
  const store = openStore(":memory:");
  const alex = addApprover(store, "alex", now);
  if (!alex.ok) throw Error("bootstrap failed");
  declareNewInstallSolo(store, "alex", now);
  const server = createDecisionServer({ store, configDir: root, evidenceRoot: root, allowedHosts: [host, "100.64.0.1:49211"],
    tailnetInterfaces: () => ({ utun4: [{ address: "100.64.0.1", family: "IPv4", internal: false, netmask: "255.192.0.0", mac: "00:00:00:00:00:00", cidr: "100.64.0.1/10" }] }),
    repo: LIVE_REPO, admittedRepos: () => [LIVE_REPO], localRunner, clock: () => now });
  onTestFinished(() => {
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function signIn(name: string, token: string) {
    const login = await serverRequest(server, "/login", { host, origin: "http://" + host, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams({ name, token }).toString() });
    expect(login.status).toBe(303);
    return login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  }
  const cookie = await signIn("alex", alex.token);
  const get = (path: string, extra = {}) => serverRequest(server, path, { host, cookie, ...extra });
  const remote = (path: string) => serverRequest(server, path, { host: "100.64.0.1:49211", cookie },
    { remoteAddress: "100.64.0.9", localAddress: "100.64.0.1" });
  const info = async (path: string, read = get) => {
    const res = await read(path);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain("private-value");
    return sessionInfoSchema.parse(JSON.parse(res.body));
  };
  return { store, get, info, signIn, alex, remote, server };
}

function expectHostHidden(session: SessionInfo) {
  expect(session.project).toBe("thing");
  expect.soft([session.folder, session.processes, session.moreProcesses]).toEqual([undefined, undefined, undefined]);
}

test("only an operator on the runner's computer can read its folder and process list", async () => {
  const { store, get, info, signIn, alex, remote, server } = await world();
  const { runId } = liveBuild(store, new Date(start), { worktree: "/Users/someone/Toolroll/work" });
  const path = `/agents/live/run/${runId}?session=1`;
  const insert = store.handle.prepare("INSERT INTO run_process(run, pid, host, process_group, observed_at) VALUES (?, ?, 'here', 1, ?)");
  for (let i = 0; i < 17; i++) insert.run(runId, fakePid(i), start);
  expect(await info(path)).toMatchObject({ folder: "/Users/someone/Toolroll/work", moreProcesses: true });
  expectHostHidden(await info(path, remote));
  const token = mintApiToken();
  store.createApiToken({ id: token.id, account: "alex", name: "remote", secretHash: token.hash, access: "read",
    expiresAt: "2026-12-03T12:00:00Z", by: "alex" }, now);
  const identity = store.workspaceIdentity();
  expectHostHidden(await info(path, url => serverRequest(server, url, { host, authorization: `Bearer ${token.token}`,
    "x-toolroll-client": "terminal-remote", "x-toolroll-workspace": identity.id, "x-toolroll-recovery": identity.recoveryGeneration })));
  for (const name of ["viewer", "limited"]) {
    const person = addApprover(store, name, now, { name: "alex", token: alex.token });
    if (!person.ok) throw Error("second account");
    if (name === "viewer") store.handle.prepare("UPDATE approver SET role='viewer' WHERE name=?").run(name);
    else expect(store.setAccountProjects(name, [LIVE_REPO], "alex", now)).toEqual({ ok: true });
    const cookie = await signIn(name, person.token);
    expectHostHidden(await info(path, url => get(url, { cookie })));
  }
  store.recordInstallationFact("demo", "1", now);
  expectHostHidden(await info(path));
});

test("even a local operator cannot read host details from another runner", async () => {
  const { store, info } = await world("another-runner");
  const { runId } = liveBuild(store, new Date(start));
  store.handle.prepare("INSERT INTO run_process(run, pid, host, process_group, observed_at) VALUES (?, ?, 'here', 1, ?)").run(runId, fakePid(), start);
  expectHostHidden(await info(`/agents/live/run/${runId}?session=1`));
});

test("a local PID keeps its measured group across duplicates and excludes other machines and boots", async () => {
  const { store, info } = await world();
  const { runId } = liveBuild(store, new Date(start));
  const insert = store.handle.prepare("INSERT INTO run_process(run, pid, host, process_group, observed_at, machine_id, boot_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const group = insert.run(runId, fakePid(), "old-name", 1, start, machine, boot);
  const usage = { cpuPercent: 14, rssBytes: 1024 };
  await withSessionUsage(store, [{ runId }], async () => new Map([[Number(group.lastInsertRowid), usage]]));
  for (const kind of [1, 0]) insert.run(runId, fakePid(), "here", kind, start, null, null);
  insert.run(runId, fakePid(1), "elsewhere", 1, start, null, null);
  insert.run(runId, fakePid(2), "here", 1, start, "b".repeat(32), boot);
  insert.run(runId, fakePid(3), "here", 1, start, machine, boot.slice(0, -1) + "2");
  const live = await info(`/agents/live/run/${runId}?session=1`);
  expect(live.processes).toEqual([{ pid: fakePid(), group: true, ...usage }]);
});

test("a project run exposes only its bounded open processes and stops the clock at finish", async () => {
  const { store, get, info, signIn, alex } = await world();
  const { runId } = liveBuild(store, new Date(start));
  const path = `/agents/live/run/${runId}?session=1`;
  const db = store.handle;
  const insert = db.prepare("INSERT INTO run_process(run, pid, host, process_group, observed_at, exited_at) VALUES (?, ?, 'here', 1, ?, ?)");
  for (let i = 0; i < 20; i++) insert.run(runId, fakePid(i), start, null);
  insert.run(runId, fakePid(20), start, end);
  insert.run(runId, null, start, null);
  const live = await info(path);
  expect(live).toMatchObject({ run: runId, live: true, project: "thing", elapsedMs: 60000, moreProcesses: true });
  expect(live.processes).toHaveLength(16);
  expect(live.processes?.every(p => p.pid < fakePid(20) && p.cpuPercent === undefined && p.rssBytes === undefined)).toBe(true);
  expect(live.tokensIn ?? live.tokensOut ?? live.costUsd ?? live.coveredByPlan ?? live.providerSessionId).toBeUndefined();
  expect((await get(path + "&file=sub")).status).toBe(400);
  db.prepare(`UPDATE run SET outcome='built', finished_at=?, session_id='agent-42', model_reported='sonnet',
    usage_json='{"effort":"high","other":"private-value"}', tokens_in=523, tokens_out=0, billing_basis='evidence', cost_usd=0.15 WHERE id=?`).run(end, runId);
  db.prepare("INSERT OR REPLACE INTO run_spend(run, billing, source, priced_at) VALUES (?, 'subscription', 'subscription', ?)").run(runId, end);
  store.recordRunNetwork(runId, { mode: "allowlist", phase: "agent" }, now);
  const done = await info(path);
  expect(done).toMatchObject({ live: false, elapsedMs: 30000, finishedAt: end, providerSessionId: "agent-42",
    model: "sonnet", effort: "high", tokensIn: 523, tokensOut: 0, costUsd: 0.15, coveredByPlan: true, network: "allowlist" });
  expect(done.processes).toBeUndefined();
  db.prepare("UPDATE run_spend SET billing='api-key', source='estimated', microusd=4321 WHERE run=?").run(runId);
  const paid = await info(path);
  expect(paid.costUsd).toBe(0.004321);
  expect(paid.coveredByPlan).toBeUndefined();
  db.prepare("UPDATE run SET cost_unknown=1, session_id='token=private-value' WHERE id=?").run(runId);
  expect((await info(path)).costUsd).toBeUndefined();
  const other = addApprover(store, "jordan", now, { name: "alex", token: alex.token });
  if (!other.ok) throw Error("second account");
  expect(store.setAccountProjects("jordan", ["/outside"], "alex", now)).toEqual({ ok: true });
  const cookie = await signIn("jordan", other.token);
  expect((await get(path, { cookie })).status).toBe(404);
  expect((await get(path)).status).toBe(200);
  store.placeTask(store.getRun(runId)!.taskRef, "/outside");
  expect((await get(path)).status).toBe(404);
});

test("direct session reads only the owner's admitted chat and excludes idle time, prompts and missing usage", async () => {
  const { store, get, info, remote } = await world();
  const thread = "a".repeat(32);
  const path = `/engine/direct-chats/${thread}?session=1`;
  const db = store.handle;
  db.prepare(`INSERT INTO direct_chat_thread(id, owner, account_generation, title, repo, clone_path, branch, base_sha,
    provider, model_id, effort, provider_session_id, created_at, updated_at, usage_json)
    VALUES (?, 'alex', 1, 'private-value', ?, '/work/copy', 'chat', '', 'codex', 'gpt-5', 'high', 'chat-42', ?, ?, ?)`)
    .run(thread, LIVE_REPO, start, end, '{"inputTokens":12,"costUsd":0.002}');
  const turn = db.prepare(`INSERT INTO direct_chat_turn(id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at, finished_at, pid)
    VALUES (?, ?, ?, 'private-value', '', '', ?, ?, ?, ?)`);
  turn.run("b".repeat(32), thread, 1, "completed", start, end, fakePid(1));
  turn.run("c".repeat(32), thread, 2, "running", "2026-12-02T11:59:50.000Z", null, fakePid(2));
  const chat = await info(path);
  expect(chat).toMatchObject({ threadId: thread, live: true, provider: "codex", model: "gpt-5", requestedEffort: "high",
    providerSessionId: "chat-42", project: "thing", folder: "/work/copy", branch: "chat", tokensIn: 12,
    costUsd: 0.002, elapsedMs: 40000, processes: [{ pid: fakePid(2) }] });
  expect(chat.tokensOut ?? chat.coveredByPlan).toBeUndefined();
  // After a restart its number can belong to any other program.
  db.prepare("UPDATE direct_chat_turn SET boot_id=? WHERE seq=2").run(boot.slice(0, -1) + "2");
  expect((await info(path)).processes).toBeUndefined();
  db.prepare("UPDATE direct_chat_turn SET boot_id=? WHERE seq=2").run(boot);
  expect((await get(path + "&session=1")).status).toBe(400);
  expect((await get(path, { "x-forwarded-for": "100.64.0.1" })).status).toBe(403);
  setOwnerMode(store, "fast", "alex", now);
  expectHostHidden(await info(path, remote));
  db.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=? WHERE seq=2").run(now.toISOString());
  db.prepare("INSERT INTO direct_chat_custody(turn_id, agent_pid, agent_pgid, agent_start) VALUES (?, ?, ?, ?)")
    .run("c".repeat(32), fakePid(3), fakePid(3), start);
  expect(await info(path)).toMatchObject({ live: true, processes: [{ pid: fakePid(3), group: true }, { pid: fakePid(2) }] });
  db.prepare("UPDATE direct_chat_custody SET settled_at=?").run(now.toISOString());
  db.prepare("UPDATE direct_chat_thread SET usage_json='broken', branch=?").run("x".repeat(5000));
  const finished = await info(path);
  expect(finished.live).toBe(false);
  expect(finished.processes ?? finished.tokensIn ?? finished.branch).toBeUndefined();
  for (let i = 3; i <= 129; i++) turn.run(i.toString(16).padStart(32, "0"), thread, i, "completed", start, end, null);
  expect(await info(path)).toMatchObject({ elapsedMs: 30000, latestTurnOnly: true });
  db.prepare("UPDATE direct_chat_thread SET owner='someone-else'").run();
  expect((await get(path)).status).toBe(404);
  db.prepare("UPDATE direct_chat_thread SET owner='alex', repo='/outside'").run();
  expect((await get(path)).status).toBe(404);
});
