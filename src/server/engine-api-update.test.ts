/**
 * c5-status: the update's one status payload (update-status.ts) and the /engine/update routes' handlers, each payload
 * held to its schema (contracts/engine-api.ts ENGINE_UPDATE_RESPONSES), with section A's wording. A scratch install
 * (test/toolroll-update-kit.ts) gives real journals: scheduled, waiting for idle, cancelled, failed and done.
 */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverRequest } from "../../test/server-request.js";
import { createDecisionServer } from "../serve.js";
import { hashPassword } from "../scope.js";
import { openStore } from "../store.js";
import { fixture } from "../../test/toolroll-update-kit.js";
import { updateActedSchema, updateChangedEventSchema, updateRequestSchema, updateStatusSchema } from "../contracts/engine-api.js";
import { abandonRuntimeUpdate, prepareRuntimeUpdate, readRuntimeUpdate, runtimeUpdateStatus } from "../toolroll-update.js";
import { updateStatus, updateStatusLines, updateSummaryLine, type UpdateStatus } from "../update-status.js";
import { cancelUpdate, requestUpdate } from "../update-actions.js";
import { runUpdateCommand } from "../toolroll-update-cli.js";
import { createUpdateEngineHandlers, updateChangedEvent, updateChangeKey } from "./engine-api.js";
import type { HandlerContext } from "./handler-context.js";
import type { Who } from "./session.js";

const fixtures: ReturnType<typeof fixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const scratch = () => { const f = fixture(); fixtures.push(f); return f; };
const RELEASE = { version: "0.7.0", notes: "- **Faster.**", url: "https://github.com/ap9000/toolroll/releases/tag/v0.7.0", security: false };
const statusOf = (f: ReturnType<typeof fixture>, release: typeof RELEASE | null = RELEASE): UpdateStatus => {
  const status = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now(), release });
  const parsed = updateStatusSchema.safeParse(status);
  expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
  expect(parsed.data).toEqual(status);
  return status;
};
/** Rewrite the saved journal (a phase the updater would reach), as the updater's own save does. */
const journalAs = (f: ReturnType<typeof fixture>, change: Record<string, unknown>) => {
  const file = join(f.stateDir, "toolroll-update.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...change }), { mode: 0o600 });
};

test("c5: idle and available say section A's lines; carryingOver counts live agents when available", () => {
  const f = scratch();
  const idle = statusOf(f, null);
  expect(idle).toMatchObject({ state: "idle", from: "0.6.0", to: null, primary: "Toolroll 0.6.0 is up to date", secondary: "", cancellable: false, canEscalateNow: false });
  expect(updateSummaryLine(idle)).toBeNull();
  expect(statusOf(f)).toMatchObject({ state: "available", to: "0.7.0", primary: "Toolroll 0.7.0 is available", secondary: "Brief restart (~60s).", carryingOver: 0, notesUrl: RELEASE.url });
  f.startRun();
  const busy = statusOf(f, { ...RELEASE, security: true });
  expect(busy).toMatchObject({ state: "available", security: true, primary: "Toolroll 0.7.0 is available · security fix", secondary: "Brief restart (~60s). 1 running agent will continue.", carryingOver: 1 });
  expect(updateSummaryLine(busy)).toBe(`Update: Toolroll 0.7.0 is available · security fix. Brief restart (~60s). 1 running agent will continue. Run toolroll update --yes. What's new: ${RELEASE.url}`);
  // Never npm install -g: a managed or npm install updates with toolroll update.
  expect(JSON.stringify(busy)).not.toContain("npm install -g");
});

test("c5: scheduled, waiting for idle (with the task ids it waits on), cancelled and failed, in section A's words", () => {
  const f = scratch();
  const scheduled = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "at", at: "03:00" }, f.system.now());
  if ("refused" in scheduled) throw Error(scheduled.refused);
  const at = statusOf(f);
  expect(at).toMatchObject({ state: "scheduled", when: "at", cancellable: true, canEscalateNow: true, secondary: "Work continues normally. Running agents will continue at switch." });
  expect(at.primary).toMatch(/^Update to 0\.7\.0 scheduled for \d\d:\d\d$/);
  journalAs(f, { phase: "verifying", when: "when-idle", at: null });
  expect(statusOf(f)).toMatchObject({ state: "downloading", primary: "Downloading and verifying 0.7.0…", secondary: "Work continues normally. Expected restart: ~60s.", cancellable: true });
  f.startRun();
  journalAs(f, { phase: "waiting-for-idle", waitingOn: ["T-1"] });
  const waiting = statusOf(f);
  expect(waiting).toMatchObject({ state: "waiting-for-idle", waitingOn: ["T-1"], primary: "Waiting for idle to update to 0.7.0", secondary: "Waiting on 1 running agent (T-1). New work is not paused.", cancellable: true, canEscalateNow: true, carryingOver: 1 });
  expect(updateStatusLines(waiting)).toContain("Next: toolroll update --now, or toolroll update --cancel");
  expect(cancelUpdate({ stateDir: f.stateDir, now: f.system.now() }).ok).toBe(true);
  expect(statusOf(f)).toMatchObject({ state: "cancelled", primary: "Update to 0.7.0 cancelled", secondary: "Still on 0.6.0. Nothing changed.", cancellable: false, canEscalateNow: false });
  const again = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now", at: null }, f.system.now());
  if ("refused" in again) throw Error(again.refused);
  abandonRuntimeUpdate(f.stateDir, again.id, "The update could not start: launchd said no.", f.system.now());
  expect(statusOf(f)).toMatchObject({ state: "failed", primary: "Update to 0.7.0 did not start", secondary: "The update could not start: launchd said no. Still on 0.6.0; running work was untouched." });
  // A day later the finished update says nothing more: the status is back to what is available.
  const later = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: new Date(f.system.now().getTime() + 25 * 3600_000), release: RELEASE });
  expect(later.state).toBe("available");
});

test("c5: done says how many agents continued; a later available status never shows that stale carried count", async () => {
  const f = scratch();
  expect((await f.start()).ok).toBe(true);
  journalAs(f, { carried: { adopted: 2, closedOut: 1, retired: 0 } });
  const done = updateStatus({ stateDir: f.stateDir, current: "0.7.0", now: f.system.now(), release: null });
  expect(updateStatusSchema.safeParse(done).success).toBe(true);
  expect(done).toMatchObject({ state: "done", primary: "Updated to 0.7.0", secondary: "3 agents continued.", carryingOver: 3, rollbackTo: "0.6.0", notesUrl: "https://github.com/ap9000/toolroll/releases/tag/v0.7.0" });
  expect(runtimeUpdateStatus(f.stateDir, f.system.now()).carryingOver).toBe(3);
  const launched: string[] = [];
  const rollback = createUpdateEngineHandlers({
    store: { databaseFile: () => f.databaseFile, isInstanceOperator: () => true } as never,
    clock: f.system.now, checkRelease: async () => ({ version: "0.7.0" }),
    options: { updates: { current: "0.7.0", method: { kind: "npm", updateCommand: "toolroll update --yes" },
      launch: async job => { launched.push(job.id); } } },
    authenticate: (_who, password) => password === "pw",
  })["engine.update.rollback"];
  const reviewed = { version: "0.6.0", attemptId: done.rollbackAttemptId!, password: "pw" };
  expect((await call(rollback, { ...reviewed, password: "wrong" })).status).toBe(403);
  for (const fields of [{ password: "pw" }, { ...reviewed, attemptId: "stale" }, { ...reviewed, version: "0.5.0" }]) {
    expect((await call(rollback, fields)).status).toBe(409);
  }
  expect(launched).toEqual([]);
  // Dismissed: a newer release is available and the count is what runs now (none), never the last update's 3.
  journalAs(f, { seen: true });
  const next = updateStatus({ stateDir: f.stateDir, current: "0.7.0", now: f.system.now(), release: { ...RELEASE, version: "0.8.0" } });
  expect(next).toMatchObject({ state: "available", to: "0.8.0", carryingOver: 0 });
  expect(runtimeUpdateStatus(f.stateDir, f.system.now()).carryingOver).toBe(0);
  expect((await call(rollback, reviewed)).status).toBe(200);
  expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ kind: "rollback", id: launched[0], restoreFrom: { updateId: reviewed.attemptId } });
});

test("c5: toolroll update --status [--json] prints the same payload and lines as the builder", async () => {
  const f = scratch();
  const prepared = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "when-idle", at: null }, f.system.now());
  if ("refused" in prepared) throw Error(prepared.refused);
  journalAs(f, { phase: "waiting-for-idle", waitingOn: [] });
  const lines: string[] = [];
  expect(await runUpdateCommand(["--status", "--json"], line => lines.push(line), { system: f.system, current: f.current, databaseFile: f.databaseFile })).toBe(0);
  const json = JSON.parse(lines[0]!) as UpdateStatus;
  expect(updateStatusSchema.safeParse(json).success).toBe(true);
  expect(json).toEqual(updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now() }));
  expect(json).toMatchObject({ state: "waiting-for-idle", secondary: "Waiting on chat or coding work to finish. New work is not paused." });
  lines.length = 0;
  expect(await runUpdateCommand(["--status"], line => lines.push(line), { system: f.system, current: f.current, databaseFile: f.databaseFile })).toBe(0);
  expect(lines.slice(0, 2)).toEqual([json.primary, json.secondary]);
  // --now while it waits: the wait ends (escalated), the same switch follows; once asked it is not asked again.
  lines.length = 0;
  expect(await runUpdateCommand(["--now"], line => lines.push(line), { system: f.system, current: f.current, databaseFile: f.databaseFile })).toBe(0);
  expect(lines).toEqual(["Updating to 0.7.0 now. Running agents will continue."]);
  expect(updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now() }).canEscalateNow).toBe(false);
});

type Sent = { status: number; body: unknown };
function call(handler: (ctx: HandlerContext) => Promise<void>, fields: Record<string, string> = {}, query = ""): Promise<Sent> {
  let sent: Sent = { status: 0, body: null };
  const response = {
    getHeader: () => undefined,
    writeHead: (status: number) => { sent = { ...sent, status }; return response; },
    end: (text: string) => { sent = { ...sent, body: JSON.parse(text) }; },
  };
  const ctx = { url: new URL(`http://localhost/engine/update${query}`), who: { name: "ada" } as unknown as Who, response, posted: new URLSearchParams(fields) } as unknown as HandlerContext;
  return handler(ctx).then(() => sent);
}

test("c5: GET /engine/update, POST /engine/update (now, when-idle, at HH:MM, escalate), /cancel, /rollback and /check answer their schemas", async () => {
  const f = scratch();
  const launched: string[] = [];
  const operators = new Set(["ada"]);
  const handlers = createUpdateEngineHandlers({
    store: { databaseFile: () => f.databaseFile, isInstanceOperator: (name: string) => operators.has(name) } as never,
    clock: () => f.system.now(),
    checkRelease: async () => ({ version: "0.7.0" }),
    options: { updates: { current: "0.6.0", dist: f.oldDist, method: { kind: "npm", updateCommand: "toolroll update --yes" }, launch: async args => { launched.push(args.id); } } },
    authenticate: (_who, password) => password === "pw",
  });
  const read = await call(handlers["engine.update"]);
  expect(read.status).toBe(200);
  expect(updateStatusSchema.parse(read.body)).toMatchObject({ state: "idle" });
  expect((await call(handlers["engine.update"], {}, "?x=1")).status).toBe(400);
  const acted = (sent: Sent) => updateActedSchema.parse(sent.body);
  // A step-up: no password, nothing starts.
  expect(acted(await call(handlers["engine.update.start"], { when: "now", version: "0.7.0" }))).toMatchObject({ ok: false, error: "password" });
  expect(acted(await call(handlers["engine.update.start"], { when: "at", at: "25:00", version: "0.7.0", password: "pw" }))).toMatchObject({ ok: false, error: "request" });
  // /check reads the release server; then Schedule for a custom time.
  expect(acted(await call(handlers["engine.update.check"]))).toMatchObject({ ok: true, message: "Toolroll 0.7.0 is available." });
  const scheduled = acted(await call(handlers["engine.update.start"], { when: "at", at: "04:30", version: "0.7.0", password: "pw" }));
  expect(scheduled).toMatchObject({ ok: true, message: "Update to 0.7.0 scheduled for 04:30. Work continues normally.", status: { state: "scheduled", canEscalateNow: true } });
  expect(launched).toHaveLength(1);
  expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ when: "at", actor: "ada" });
  // Update now while it is scheduled ends the wait (the same as escalate, which needs no second password); asking again is a no-op.
  expect((await call(handlers["engine.update.start"], { when: "now", version: "0.7.0", password: "pw" })).status).toBe(200);
  const escalated = acted(await call(handlers["engine.update.start"], { escalate: "true" }));
  expect(escalated).toMatchObject({ ok: true, message: "The update to 0.7.0 is already starting now.", status: { canEscalateNow: false } });
  // Cancel before the switch; then when-idle starts a new one.
  expect(acted(await call(handlers["engine.update.cancel"]))).toMatchObject({ ok: true, status: { state: "cancelled" } });
  expect(acted(await call(handlers["engine.update.start"], { when: "when-idle", version: "0.7.0", password: "pw" }))).toMatchObject({ ok: true, message: "Update to 0.7.0 will start when no agent is running. New work is not paused." });
  expect(acted(await call(handlers["engine.update.cancel"]))).toMatchObject({ ok: true });
  expect(acted(await call(handlers["engine.update.cancel"]))).toMatchObject({ ok: false, error: "nothing" });
  // Nothing completed: rollback has nothing to return to.
  expect(acted(await call(handlers["engine.update.rollback"], { password: "pw" }))).toMatchObject({ ok: false, error: "nothing", message: "There is no completed update to roll back." });
  // Not an instance operator: refused.
  operators.clear();
  expect((await call(handlers["engine.update"])).status).toBe(403);
});

test("c5: POST /engine/update's body and SSE update.changed hold to their schemas; a change is keyed by what a person sees", () => {
  expect(updateRequestSchema.safeParse({ when: "now" }).success).toBe(true);
  expect(updateRequestSchema.safeParse({ when: "at", at: "03:00" }).success).toBe(true);
  expect(updateRequestSchema.safeParse({ escalate: true }).success).toBe(true);
  expect(updateRequestSchema.safeParse({ when: "quick" }).success).toBe(false);
  expect(updateRequestSchema.safeParse({ when: "at", at: "3am" }).success).toBe(false);
  const f = scratch();
  const status = statusOf(f);
  const frame = updateChangedEvent(status);
  expect(frame.startsWith("event: update.changed\ndata: ")).toBe(true);
  expect(updateChangedEventSchema.parse(JSON.parse(frame.split("data: ")[1]!.trim()))).toEqual({ event: "update.changed", status });
  expect(updateChangeKey(status)).toBe(updateChangeKey({ ...status, updatedAt: "later" }));
  expect(updateChangeKey(status)).not.toBe(updateChangeKey({ ...status, state: "downloading" }));
});

test("c2-no-pause: starting an update from the console's acts installs no admission trigger", async () => {
  const f = scratch();
  f.startRun();
  const started = await requestUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, method: { kind: "npm", updateCommand: "toolroll update --yes" }, actor: "ada", now: f.system.now(), launch: async () => {}, release: RELEASE }, { when: "when-idle" });
  expect(started.ok).toBe(true);
  expect(f.gates()).toEqual([]);
  expect(f.paused()).toBe(false);
});

test("c5: the console serves the update routes to an instance operator and sends update.changed on its live stream", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-update-served-")));
  const store = openStore(join(dir, "orders.db"));
  const NOW = new Date();
  const password = "owner-password-1";
  expect(store.bootstrapApproverIfNone("alex", hashPassword(password), NOW)).toEqual({ ok: true });
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repos: [], configDir: join(dir, "config"), allowedHosts: ["127.0.0.1:4180"],
    updates: { current: "0.6.0", method: { kind: "npm", updateCommand: "toolroll update --yes" }, launch: async () => {} } } as Parameters<typeof createDecisionServer>[0]);
  try {
    const head = { origin: "http://127.0.0.1:4180", host: "127.0.0.1:4180" };
    // Signed out: refused before any handler runs.
    expect((await serverRequest(server, "/engine/update", head)).status).not.toBe(200);
    const login = await serverRequest(server, "/login", { ...head, "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() });
    const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const read = await serverRequest(server, "/engine/update", { ...head, cookie });
    expect(read.status, read.body).toBe(200);
    expect(updateStatusSchema.parse(JSON.parse(read.body))).toMatchObject({ state: "idle", from: "0.6.0", primary: "Toolroll 0.6.0 is up to date" });
    const page = await serverRequest(server, "/settings/updates", { ...head, cookie });
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page.body)![1]!;
    const post = (path: string, body: Record<string, unknown>) => serverRequest(server, path, { ...head, cookie, "content-type": "application/json" }, { method: "POST", body: JSON.stringify({ csrf, ...body }) });
    // A JSON post: the guard fields ride along, the strict body still parses; a wrong password starts nothing.
    const refused = await post("/engine/update", { when: "now", version: "0.7.0", password: "wrong-password" });
    expect(refused.status, refused.body).toBe(403);
    expect(updateActedSchema.parse(JSON.parse(refused.body))).toMatchObject({ ok: false, error: "password", status: { state: "idle" } });
    const scheduled = await post("/engine/update", { when: "at", at: "04:30", version: "0.7.0", password });
    expect(scheduled.status, scheduled.body).toBe(200);
    expect(updateActedSchema.parse(JSON.parse(scheduled.body))).toMatchObject({ ok: true, status: { state: "scheduled", when: "at" } });
    // The live stream: an operator hears update.changed with the same status GET reads.
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const event = await new Promise<string>((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/live?room=workspace", method: "GET",
        headers: { host: "127.0.0.1:4180", cookie, accept: "text/event-stream" } }, response => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", chunk => {
          text += chunk;
          const found = /event: update\.changed\ndata: ([^\n]*)\n/.exec(text)?.[1];
          if (found !== undefined) { request.destroy(); resolve(found); }
        });
      });
      request.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error); });
      request.end();
    });
    const sent = updateChangedEventSchema.parse(JSON.parse(event));
    expect(sent.status).toEqual(updateStatusSchema.parse(JSON.parse((await serverRequest(server, "/engine/update", { ...head, cookie })).body)));
    expect(sent.status.state).toBe("scheduled");
    const cancelled = await post("/engine/update/cancel", {});
    expect(updateActedSchema.parse(JSON.parse(cancelled.body))).toMatchObject({ ok: true, status: { state: "cancelled" } });
  } finally {
    await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); if (!server.listening) resolve(); });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
