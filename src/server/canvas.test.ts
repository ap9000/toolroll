import { expect, test, vi } from "vitest";
import { join } from "node:path";
import { canvasWorld, dropCanvasWorld } from "../../test/canvas-fixture.js";
import { approveServer, approveStatic } from "../../test/canvas-capture-fixture.js";
import { serverRequest } from "../../test/server-request.js";
import { stopCanvasStateWorker } from "../canvas-freshness.js";
import * as targets from "../canvas-target.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";

test("web and Mac callers need a person, the current project, CSRF and the approved target", async () => {
  const w = canvasWorld();
  const { repo, home } = w;
  vi.stubEnv("HOME", home);
  const reachedBrowser = Promise.withResolvers<void>();
  const browser = vi.spyOn(targets, "installedCaptureBrowser").mockImplementation(() => {
    reachedBrowser.resolve();
    return null;
  });
  const store = openStore(join(w.base, "orders.db"));
  const owner = addApprover(store, "alex", new Date());
  if (!owner.ok) throw new Error("bootstrap failed");
  store.upsertProject(repo, "Studio", new Date());
  const server = createDecisionServer({ store, repos: [repo], evidenceRoot: join(w.base, "evidence"), configDir: w.base, allowedHosts: ["127.0.0.1:4180"] });
  try {
    const head = { origin: "http://127.0.0.1:4180" };
    const url = "/engine/canvas/status?repo=" + encodeURIComponent(repo);
    expect((await serverRequest(server, url, head)).status).not.toBe(200);
    const login = await serverRequest(server, "/login", { ...head, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams({ name: "alex", token: owner.token }).toString() });
    const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const read = () => serverRequest(server, url, { ...head, cookie });
    const page = await serverRequest(server, "/settings/project?repo=" + encodeURIComponent(repo), { ...head, cookie });
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page.body)?.[1];
    expect(csrf).toBeTruthy();
    const post = (body: Record<string, string>) => serverRequest(server, "/engine/canvas/capture", { ...head, cookie, "content-type": "application/json" },
      { method: "POST", body: JSON.stringify({ csrf, repo, ...body }) });
    expect(JSON.parse((await read()).body)).toMatchObject({ state: "idle", digest: null });
    approveServer(home, repo, { command: "node app.js", script: "", port: 4180 });
    expect((await post({})).status).toBe(409);
    approveStatic(home, repo);
    const { digest } = JSON.parse((await read()).body);
    expect(digest).toHaveLength(64);
    expect((await post({ digest, repo: home })).status).toBe(403);
    expect((await post({ digest, csrf: "" })).status).toBe(403);
    expect((await post({ digest, port: "4180" })).status).toBe(400);
    approveStatic(home, repo, "<h1>Changed</h1>");
    expect((await post({ digest })).status).toBe(409);
    expect(browser).not.toHaveBeenCalled();
    const next = JSON.parse((await read()).body);
    const started = await post({ digest: next.digest });
    expect(started.status, started.body).toBe(200);
    expect(JSON.parse(started.body)).toMatchObject({ state: "running" });
    await reachedBrowser.promise;
    await vi.waitFor(async () => expect(JSON.parse((await read()).body)).toMatchObject({ state: "failed", digest: next.digest }));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await stopCanvasStateWorker();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    store.close();
    dropCanvasWorld(w);
  }
});
