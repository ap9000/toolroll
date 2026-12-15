import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { workVisit } from "./work-visit.js";
import type { WorkRead } from "./work-read.js";

/** A workspace that changes during every read, as it does while agents are building. */
function busy(options: { kind?: "order" | "deck"; placementMoves?: boolean; accessMovesAt?: number; fails?: boolean; via?: "cookie" | "bearer" } = {}) {
  let revision = 1, placement = 1, reads = 0, access = "all";
  const now = new Date("2026-12-15T12:00:00.000Z");
  const result = { kind: options.kind ?? "order", fragment: true, title: "modulo" };
  const runtime = {
    store: {}, clock: () => now, liveCeiling: () => access, workAccess: () => ({}), managedRepos: () => [],
    workRevision: { current: () => String(revision), placement: () => String(placement), expiresAt: () => now.getTime() + 60_000 },
    workReader: { dataVersion: () => null, snapshot: async (job: { now: string }) => {
      reads++;
      if (options.fails) throw new Error("the worker stopped");
      const answer = { now: job.now, revision: String(revision), placement: String(placement), expiresAt: now.getTime() + 60_000, pages: [], work: result };
      revision++;
      if (options.placementMoves) placement++;
      if (reads === options.accessMovesAt) access = "none";
      return answer;
    } },
  };
  const sent: { status?: number; headers: Record<string, unknown>; body?: string } = { headers: {} };
  const response = Object.assign(new EventEmitter(), {
    setHeader: (name: string, value: unknown) => { sent.headers[name.toLowerCase()] = value; },
    getHeader: (name: string) => sent.headers[name.toLowerCase()],
    writeHead: (status: number, headers: Record<string, unknown> = {}) => { sent.status = status; for (const [k, v] of Object.entries(headers)) sent.headers[k.toLowerCase()] = v; return response; },
    end: (body?: unknown) => { sent.body = String(body ?? ""); return response; },
    destroyed: false, writableEnded: false,
  });
  const visit = (headers: Record<string, string> = { "sec-fetch-dest": "document" }) => workVisit(runtime as never,
    { now, response, request: { headers }, url: new URL("http://127.0.0.1/"), who: { name: "alex", via: options.via ?? "cookie" }, proveWork: () => true } as never,
    () => ({ kind: options.kind ?? "order", fragment: true, access: {} }) as unknown as WorkRead, got => got);
  return { visit, sent, reads: () => reads, result };
}

test("Work opens as a page while the workspace changes during every read", async () => {
  const world = busy();
  expect(await world.visit()).toEqual(world.result);
  expect(world.reads()).toBe(3); // a current read is still tried for first
  expect(world.sent.status).toBeUndefined();
});

test("the app's own reads still refuse a workspace that never settles: they try again by themselves", async () => {
  const world = busy();
  expect(await world.visit({ "sec-fetch-dest": "empty" })).toBeNull();
  expect(world.sent.status).toBe(503);
});

test("a read overtaken by a move between projects, or by lost access, is never shown", async () => {
  const moved = busy({ placementMoves: true });
  expect(await moved.visit()).toBeNull();
  expect(moved.sent.status).toBe(503);
  const lost = busy({ accessMovesAt: 3 });
  expect(await lost.visit()).toBeNull();
  expect(lost.sent.status).toBe(403);
});

test("the phone's rows still need a current read: their Archive stamps come from the live store", async () => {
  const phone = busy({ via: "bearer" });
  expect(await phone.visit()).toBeNull();
  expect(phone.sent.status).toBe(503);
});

test("decision cards still need a current read", async () => {
  const deck = busy({ kind: "deck" });
  expect(await deck.visit()).toBeNull();
  expect(deck.sent.status).toBe(503);
});

test("a page that can't be read says so in words and tries again; the app's own reads keep JSON", async () => {
  const page = busy({ fails: true });
  await page.visit({ "sec-fetch-dest": "document", accept: "text/html" });
  expect(page.sent.status).toBe(503);
  expect(String(page.sent.headers["content-type"])).toContain("text/html");
  expect(page.sent.headers["refresh"]).toBe("2");
  expect(page.sent.body).not.toContain("{\"error\"");
  expect(page.sent.body).toContain("Work is busy");
  const tailnet = busy({ fails: true }); // plain HTTP: no Sec-Fetch-Dest
  await tailnet.visit({ accept: "text/html,application/xhtml+xml" });
  expect(tailnet.sent.body).toContain("Work is busy");
  const app = busy({ fails: true });
  await app.visit({ "sec-fetch-dest": "empty" });
  expect(app.sent.body).toBe(JSON.stringify({ error: "Work is unavailable. Try again shortly." }));
});
