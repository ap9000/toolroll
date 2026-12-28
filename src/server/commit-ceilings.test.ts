import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, onTestFinished, test, vi } from "vitest";
import { installSqlCounter, newTally, tallyRequests } from "../../test/perf/wire-probe.js";
import { serverRequest } from "../../test/server-request.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { mintApiToken } from "../api-tokens.js";
import { commitsSoFar } from "../sqlite-telemetry.js";
import { isWalWriteStatement, openStore } from "../store.js";
import { WORKSPACE_REVISION_KEY, workspaceCommitTables } from "../workspace-revision.js";
import { SAFETY } from "./http.js";

const limits = JSON.parse(readFileSync(new URL("../../test/perf/commit-ceilings.json", import.meta.url), "utf8")) as
  Record<string, { commits: number; jobs: number; writes: number }>;

test("console requests stay within their commit, read worker and write limits", async () => {
  // Keep token and session ages fixed and periodic budget flushes out of the requests.
  const now = new Date("2026-12-20T12:00:00Z");
  vi.useFakeTimers({ now, toFake: ["Date", "setInterval", "clearInterval"] });
  installSqlCounter();
  const root = mkdtempSync(join(tmpdir(), "so-commits-"));
  const store = openStore(join(root, "orders.db"));
  const host = "127.0.0.1:4180";
  const server = createDecisionServer({ store, configDir: root, evidenceRoot: join(root, "evidence"),
    repo: root, allowedHosts: [host], readWorkers: 1 });
  onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const alex = addApprover(store, "alex", now);
  if (!alex.ok) throw Error("bootstrap failed");
  store.createTask({ id: "one", title: "Review receipts" }, now);
  const api = mintApiToken();
  store.createApiToken({ id: api.id, account: "alex", name: "reader", secretHash: api.hash, access: "read",
    expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "alex" }, now);
  const post = (path: string, headers: Record<string, string>, fields: Record<string, string>) =>
    serverRequest(server, path, { "content-type": "application/x-www-form-urlencoded", ...headers },
      { method: "POST", body: new URLSearchParams(fields).toString() });
  const login = await post("/login", {}, { name: "alex", token: alex.token });
  expect(login.status).toBe(303);
  const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const probe = tallyRequests(server);
  const messages = vi.spyOn(Worker.prototype, "postMessage");

  const postSignals: string[] = [];
  async function measure(request: string, status: number, send: () => ReturnType<typeof serverRequest>) {
    const sql: string[] = [];
    const tally = newTally();
    tally.observeSql = statement => { if (isWalWriteStatement(statement)) sql.push(statement); };
    probe.expect(tally);
    messages.mockClear();
    let commits = -1;
    // Like the wire probe, stop before finish listeners record a slow request.
    server.prependOnceListener("request", (req, response) => {
      const start = commitsSoFar();
      const stop = store.onCommit(() => { if (req.method === "POST") postSignals.push(request); });
      response.once("finish", () => { stop(); commits = commitsSoFar() - start; });
    });
    const answer = await send();
    expect(answer.status, request).toBe(status);
    const jobs = messages.mock.calls.filter(([message]) => message?.job?.kind).length;
    const count = { commits, jobs, writes: sql.length };
    for (const key of ["commits", "jobs", "writes"] as const) {
      const limit = limits[request]?.[key];
      // Exact, so a counter that stopped counting fails too.
      if (count[key] !== limit) {
        throw Error(`${request} ${key}: limit ${limit}, counted ${count[key]}\nWrite SQL: ${sql.join("\n") || "(none)"}\n${count[key] > (limit ?? 0)
          ? "Remove the extra work, or disclose a justified limit change with Gate-change."
          : "If this request really does less now, lower its limit. Otherwise the counter is broken."}`);
      }
    }
    return answer;
  }

  const tasks = await measure("GET /tasks", 301, () => serverRequest(server, "/tasks", { cookie }));
  expect(tasks.headers.get("location")).toBe("/");
  for (const [key, value] of Object.entries(SAFETY)) expect(tasks.headers.get(key)).toBe(value);
  const home = await serverRequest(server, "/", { cookie });
  expect(home.status).toBe(200);
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(home.body)![1]!;
  // A kept list answers with no read at all until something is saved. A slow machine saved the visit above as a slow
  // request, a fast one saved nothing: save something here, so the count never depends on the machine's speed.
  store.createTask({ id: "two", title: "File receipts" }, now);
  await measure("GET / (warm)", 200, () => serverRequest(server, "/", { cookie }));

  const reader = { authorization: `Bearer ${api.token}` };
  const team = () => serverRequest(server, "/api/team", reader);
  expect((await team()).status).toBe(200);
  await store.requestWriter!.drain();
  expect(store.apiTokenSecret(api.id)?.row.lastUsedAt).toBe(now.toISOString());
  await measure("GET /api/team (repeat)", 200, team);

  const path = "/settings/advanced";
  const head = store.ledgerHeadId();
  const before = store.serviceCursor(WORKSPACE_REVISION_KEY);
  await measure("POST /settings/advanced (password bearer)", 403, () =>
    post(path, { authorization: `Bearer alex:${alex.token}` }, { advanced: "on" }));
  await measure("POST /settings/advanced (read token)", 403, () => post(path, reader, { advanced: "on" }));
  await store.requestWriter!.drain();
  expect(store.serviceCursor(WORKSPACE_REVISION_KEY)).toBe(before);
  await measure("POST /settings/advanced (browser)", 303, () => post(path, { cookie, origin: `http://${host}` }, { csrf, advanced: "on" }));
  expect(postSignals).toEqual(["POST /settings/advanced (browser)"]);
  const rows = store.handle.prepare("SELECT outcome FROM action_ledger WHERE id > ? ORDER BY id LIMIT 8").all(head);
  expect(rows.map(row => row["outcome"])).toEqual(["requested", "refused", "requested", "refused", "requested", "shown", "accepted"]);
  const audit = new Set(["action_ledger"]);
  expect(workspaceCommitTables(store.handle, before, store.serviceCursor(WORKSPACE_REVISION_KEY))).toEqual([
    audit, new Set(["view_preference", "action_ledger"]), audit,
  ]);
});
