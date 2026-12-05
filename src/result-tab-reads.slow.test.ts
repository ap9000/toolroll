/**
 * The Result tab reads each fact once per request (work-reads.ts): its statement count is pinned here, in the ordinary
 * suite, so a change that makes the page re-read what it already read fails a PR's own checks instead of only the
 * advisory wire budgets job.
 *
 * Why it is pinned: 0.9.135 added owner mode's per-check "has anything changed?" read. The request's saved reads treated
 * every read they couldn't save as a possible write and dropped everything saved, about 21 times per request, so the
 * task page's facts were built three times and the Result tab ran ~1,000 statements (0.9.134: ~630). Owner mode's check
 * also cost a statement each time it was asked.
 */
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { background, installSqlCounter, newTally, tallyRequests, withTally, type Tally } from "../test/perf/wire-probe.js";
import { seeded, seedWireWorld, WIRE_NOW, type WireWorld } from "../test/wire-world.js";
import { openStore, type Store } from "./store.js";
import { createDecisionServer, type DecisionServer } from "./serve.js";

/** The Result tab's in-place read in the small world below: 643 statements with the fix, 1,024 on 0.9.140 without it
 * (and 1,027 asked again). Held with a little room; raise it only with the reason in the commit, the way
 * test/perf/wire-ceilings.json is raised. */
const RESULT_READ_CEILING = 680;

let root: string, store: Store, server: DecisionServer, world: WireWorld, port: number, cookie = "";
let probe: ReturnType<typeof tallyRequests>;
const realRandom = Math.random;

function send(path: string, headers: Record<string, string>, method = "GET", body?: string): Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders; tally: Tally }> {
  const tally = newTally();
  probe.expect(tally);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => setImmediate(() => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8"), headers: response.headers, tally })));
    });
    request.on("error", reject);
    request.end(body);
  });
}

beforeAll(async () => {
  Math.random = seeded(7);
  vi.useFakeTimers({ toFake: ["Date"], now: WIRE_NOW });
  installSqlCounter();
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-result-reads-")));
  store = openStore(join(root, "config", "orders.db"));
  world = seedWireWorld(store, root, { tasks: 300 });
  const refuse = async (): Promise<never> => { throw Error("this test never calls a model or the network"); };
  server = withTally(background, () => createDecisionServer({
    store, evidenceRoot: world.evidenceRoot, repos: world.repos, clock: () => new Date(WIRE_NOW), connectionHome: root, toolHome: root, fenceAvailable: () => false,
    connectionProbe: async () => ({ code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false }),
    modelCatalogFetcher: refuse as typeof fetch, chatFetcher: refuse as typeof fetch, subscriptionChatRunner: refuse,
    modelRunner: async () => ({ code: 1, stdout: "", stderr: "" }),
    firstTaskRunner: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    ghList: async () => ({ ok: false, reason: "gh-missing", message: "gh is not installed" }) as never,
  }));
  probe = tallyRequests(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  const login = await send("/login", { "content-type": "application/x-www-form-urlencoded", origin: `http://127.0.0.1:${port}` }, "POST",
    new URLSearchParams({ name: "alex", token: world.people["alex"]! }).toString());
  if (login.status !== 303) throw Error(`sign-in: ${login.status}`);
  cookie = String(login.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
}, 300_000);

afterAll(async () => {
  Math.random = realRandom;
  vi.useRealTimers();
  if (server?.listening) { server.closeAllConnections?.(); await new Promise<void>(resolve => server.close(() => resolve())); }
  store?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

test("the Result tab reads each fact once: its statement count stays within its pin", async () => {
  const path = `/t/${encodeURIComponent(world.resultTask)}?tab=result&format=workspace`;
  const headers = { cookie, accept: "application/json", "x-toolroll-read": "navigate", "x-toolroll-work": "1" };
  const first = await send(path, headers);
  expect(first.status).toBe(200);
  expect(first.tally.statements, "Result tab in-place read: SQL statements").toBeLessThanOrEqual(RESULT_READ_CEILING);
  const again = await send(path, headers);
  expect(again.status).toBe(200);
  expect(again.tally.statements, "asked again at once").toBeLessThanOrEqual(first.tally.statements);
});
