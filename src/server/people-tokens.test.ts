import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";
import { keyHashOf } from "./mutation-key.js";
import { SESSION_COOKIE } from "./session.js";

afterEach(() => { vi.useRealTimers(); });

const host = "127.0.0.1:49321";
const workflow = "/flows/new/blank";
const rekey = "/login/rekey";
const link = rekey + "?return=" + encodeURIComponent(workflow);
const close = (server: ReturnType<typeof createDecisionServer>) => new Promise<void>(done => server.close(() => done()));

async function afterRestart(parallel: boolean, run: (world: {
  get: (path: string) => ReturnType<typeof serverRequest>;
  reconnect: (correct: boolean) => ReturnType<typeof serverRequest>;
  store: ReturnType<typeof openStore>;
  epoch: string;
}) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reconnect-")));
  const now = new Date("2026-12-29T12:00:00Z");
  // The startup sweep also reads the system clock.
  vi.setSystemTime(now);
  const store = openStore(parallel ? join(root, "console.db") : ":memory:");
  const start = () => {
    const server = createDecisionServer({ store, repos: [root], evidenceRoot: root, clock: () => now, browserKey: true, readWorkers: 1 });
    server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 49321 });
    return server;
  };
  let server = start();
  try {
    const owner = addApprover(store, "alex", now);
    if (!owner.ok) throw Error("Fixture account missing");
    // Home on a first run without work leads straight to Chat.
    store.createTask({ id: "stock", title: "Check stock" }, now);
    const post = (path: string, fields: Record<string, string>, cookie = "") => serverRequest(server, path,
      { host, cookie, origin: "http://" + host, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams(fields).toString() });
    const login = await post("/login", { name: "alex", token: owner.token });
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]!).find(value => value.startsWith(SESSION_COOKIE + "="));
    if (!cookie || login.status !== 200) throw Error("Fixture sign-in failed");
    const previous = server.keyEpoch;
    await close(server);
    server = start();
    expect(server.keyEpoch).not.toBe(previous);
    const get = (path: string) => serverRequest(server, path, { host, cookie, accept: "text/html" });
    const stale = await get(workflow + "?format=workspace");
    expect([stale.status, stale.headers.get("location")]).toEqual([200, null]);
    expect(JSON.parse(stale.body).reconnect).toEqual({ kind: "password", href: link });
    const form = await get(link);
    const field = 'name="return" value="' + workflow + '"';
    expect(form.body.includes(field)).toBe(true);
    const reconnect = (correct: boolean) => post(rekey, { token: correct ? owner.token : "wrong-fixture-password", return: workflow }, cookie);
    const wrong = await reconnect(false);
    expect(wrong.status).toBe(403);
    expect(wrong.body.includes(field)).toBe(true);
    expect(store.webSessions("alex")[0]?.keyEpoch).toBe(previous);
    await run({ store, get, reconnect, epoch: server.keyEpoch });
  } finally {
    await close(server);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([false, true])("reconnect keeps Home and the workflow signed in (concurrent tab read: %s)", async parallel => {
  await afterRestart(parallel, async ({ get, reconnect, store, epoch }) => {
    const answer = await reconnect(true);
    expect(answer.status).toBe(200);
    const delivery = JSON.parse(/var d=(\{.*?\});try/.exec(answer.body)![1]!);
    expect(delivery.to).toBe(workflow);
    const key = JSON.parse(delivery.value);
    expect(key.epoch).toBe(epoch);
    const readDraft = () => get(workflow + "?format=workspace");
    // In the browser, key delivery wakes the draft tab while the other tab is navigating.
    const [home, draft, page] = parallel
      ? await Promise.all([get("/"), readDraft(), get(workflow)])
      : [await get("/"), await readDraft(), await get(workflow)];
    expect([home.status, home.headers.get("location")]).toEqual([200, null]);
    expect(draft.status).toBe(200);
    expect(JSON.parse(draft.body).reconnect).toBeUndefined();
    expect(page.status).toBe(200);
    expect(page.body.includes("data-gallery-use")).toBe(true);
    expect(page.body.includes('data-reconnect="password"')).toBe(false);
    const saved = store.webSessions("alex");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.keyEpoch).toBe(epoch);
    expect(saved[0]?.keyHash === keyHashOf(key.key)).toBe(true);
  });
});

test("pressing Reconnect twice stays signed in, with the last key working", async () => {
  await afterRestart(false, async ({ get, reconnect, store, epoch }) => {
    const answers = await Promise.all([reconnect(true), reconnect(true)]);
    expect(answers.map(one => one.status)).toEqual([200, 200]);
    const keys = answers.map(one => JSON.parse(JSON.parse(/var d=(\{.*?\});try/.exec(one.body)![1]!).value));
    const saved = store.webSessions("alex");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.keyEpoch).toBe(epoch);
    expect(keys).toHaveLength(2);
    expect(keys.filter(one => keyHashOf(one.key) === saved[0]?.keyHash)).toHaveLength(1);
    expect((await get("/")).status).toBe(200);
  });
});

test("a password cannot replace a different saved session binding", async () => {
  await afterRestart(false, async ({ store, get, reconnect }) => {
    const original = store.webSessions("alex")[0]!;
    for (const change of [{ keyHash: "a".repeat(64) }, { keyEpoch: "another-start" },
      { role: "viewer" }, { generation: original.generation + 1 }]) {
      const row = { ...original, ...change };
      store.handle.prepare("UPDATE web_session SET key_epoch=?,key_hash=?,role=?,generation=? WHERE id_hash=?")
        .run(row.keyEpoch, row.keyHash, row.role, row.generation, row.idHash);
      const denied = await reconnect(true);
      expect(denied.headers.get("location")).toBe("/login?return=%2Fflows%2Fnew%2Fblank");
      expect((await get("/")).headers.get("location")).toBe("/login");
      expect(store.webSession(row.idHash)).toMatchObject(change);
    }
    store.dropWebSession(original.idHash);
    expect((await reconnect(true)).status).toBe(303);
    expect(store.webSessions("alex")).toHaveLength(0);
  });
});
