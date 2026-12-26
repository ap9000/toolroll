import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import { SESSION_IDLE_MS } from "./server/session.js";

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setup(start: Date) {
  const dir = mkdtempSync(join(tmpdir(), "guards-clock-"));
  dirs.push(dir);
  const store: Store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", start);
  if (!alex.ok) throw new Error(alex.reason);
  let now = start;
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "ev"), repos: [], configDir: dir, clock: () => now });
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); });
  cleanups.push(() => new Promise<void>(res => server.close(() => res())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const setNow = (at: Date) => { now = at; };
  return { store, base, password: alex.token, setNow };
}

const HOUR = 60 * 60_000;

test("identify() judges API-token expiry by the injected clock, not the wall clock", async () => {
  // The injected clock sits a year behind the wall clock, so a wall-clock read would disagree with it.
  const start = new Date(Date.now() - 365 * 24 * HOUR);
  const { store, base, setNow } = await setup(start);
  const tok = mintApiToken();
  store.createApiToken({ id: tok.id, account: "alex", name: "clock", secretHash: tok.hash, access: "act",
    expiresAt: new Date(start.getTime() + 2 * HOUR).toISOString(), by: "alex" }, start);
  const read = async () => { const r0 = await fetch(base + "/engine/roadmap", { headers: { authorization: "Bearer " + tok.token } }); return { status: r0.status, json: (r0.headers.get("content-type") ?? "").includes("application/json") }; };

  setNow(new Date(start.getTime() + HOUR));
  expect(await read()).toEqual({ status: 200, json: true });
  setNow(new Date(start.getTime() + 3 * HOUR));
  expect((await read()).json).toBe(false);
});

test("identify() judges cookie session lifetime by the injected clock, not the wall clock", async () => {
  // The injected clock starts at the wall clock and then jumps past the idle limit, which the wall clock never reaches.
  const start = new Date();
  const { base, password, setNow } = await setup(start);
  const login = await fetch(base + "/login", {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base, "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({ name: "alex", token: password }).toString(),
  });
  const cookie = login.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  expect(cookie).not.toBe("");
  const read = async () => { const r0 = await fetch(base + "/engine/roadmap", { headers: { authorization: "", cookie } }); return { status: r0.status, json: (r0.headers.get("content-type") ?? "").includes("application/json") }; };

  setNow(new Date(start.getTime() + HOUR));
  expect(await read()).toEqual({ status: 200, json: true });
  setNow(new Date(start.getTime() + SESSION_IDLE_MS + 2 * HOUR));
  expect((await read()).json).toBe(false);
});
