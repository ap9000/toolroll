/** The overview route answers within the caller's own projects: a blocker elsewhere is never named. */
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Server } from "node:http";
import { mintApiToken } from "../api-tokens.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { workIndexTask } from "../work-index.js";

const MINE = "/repo/mine", OTHER = "/repo/other";
let store: Store, server: Server, base: string, operatorToken: string;

const tokenFor = (account: string, projects?: string[]): string => {
  const minted = mintApiToken();
  store.createApiToken({ id: minted.id, account, name: `read-${minted.id}`, secretHash: minted.hash, access: "read",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: account, ...(projects ? { projects } : {}) }, new Date());
  return minted.token;
};

beforeEach(async () => {
  store = openStore(":memory:");
  const now = new Date();
  const operator = addApprover(store, "operator", now);
  if (!operator.ok) throw new Error("operator");
  operatorToken = operator.token;
  for (const [id, repo] of [["waiting-task", MINE], ["secret-blocker", OTHER]] as const) {
    store.createTask({ id, title: id }, now);
    store.placeTask(store.refFor("built-in", id).id, repo);
  }
  store.addEdge("waiting-task", "secret-blocker");
  server = createDecisionServer({ store, evidenceRoot: "/unused-overview-evidence", repos: [MINE, OTHER] });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
});

const read = async (token: string, id = "waiting-task") => {
  const answer = await fetch(`${base}/api/tasks/${id}/overview`, { headers: { authorization: `Bearer ${token}` }, redirect: "manual" });
  return { status: answer.status, body: await answer.text() };
};

test("an unlimited reader sees which task blocks this one", async () => {
  const seen = await read(tokenFor("operator"));
  expect(seen.status).toBe(200);
  expect(seen.body).toContain("secret-blocker");
});

test("a token limited to one project is turned away here", async () => {
  const seen = await read(tokenFor("operator", [MINE]));
  expect(seen.status).not.toBe(200);
  expect(seen.body).not.toContain("secret-blocker");
});

test("an account limited to this project never reads the blocker's name", async () => {
  const limited = addApprover(store, "limited", new Date(), { name: "operator", token: operatorToken });
  if (!limited.ok) throw new Error("limited");
  expect(store.setAccountProjects("limited", [MINE], "operator", new Date())).toEqual({ ok: true });
  const token = tokenFor("limited"), seen = await read(token);
  expect(seen.status).toBe(200);
  expect(seen.body).toContain("another project");
  expect(seen.body).not.toContain("secret-blocker");
  expect((await read(token, "secret-blocker")).status).toBe(404);
});

test("a cancelled task replaced from another project never names its replacement to a limited account", async () => {
  const now = new Date();
  store.createTask({ id: "old-task", title: "old-task" }, now);
  store.placeTask(store.refFor("built-in", "old-task").id, MINE);
  expect(store.setTaskState("old-task", "cancelled", now, {}, undefined, "secret-blocker")).toEqual({ ok: true });
  expect((await read(tokenFor("operator"), "old-task")).body).toContain("Replaced by secret-blocker");
  const limited = addApprover(store, "limited", now, { name: "operator", token: operatorToken });
  if (!limited.ok) throw new Error("limited");
  expect(store.setAccountProjects("limited", [MINE], "operator", now)).toEqual({ ok: true });
  const token = tokenFor("limited"), seen = await read(token, "old-task");
  expect(seen.status).toBe(200);
  expect(seen.body).toContain("Replaced by a task in another project");
  expect(seen.body).not.toContain("secret-blocker");
  const access = { principal: "operator", repos: [MINE] } as const;
  expect(JSON.stringify(workIndexTask(store, "old-task", now, { principal: "operator", repos: null }))).toContain("Open secret-blocker");
  expect(JSON.stringify(workIndexTask(store, "old-task", now, access))).not.toContain("secret-blocker");
});
