import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  engineContractDigest,
  helloSchema,
  linkRedemptionRequestSchema,
  projectsSchema,
  resultDiffSchema,
  stepCardsSchema,
  taskResultSchema,
  workRowsSchema,
} from "../../src/contracts/engine-api.js";
import { RETIRED_ROUTES } from "../../src/server/retired-routes.js";
import { createE2EWorld, HttpSession } from "./harness.js";

const PASS = "e2e-guards-pass-12345";

describe("F4 & F5 — HTTP/SSE Route Table, Guards & Engine API", () => {
  const world = createE2EWorld();
  let baseUrl = "";
  let port = 0;
  let admin: HttpSession;
  let taskId = "";
  let readBearer = "";
  let actBearer = "";

  beforeAll(async () => {
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
    const tRead = await world.cli(["tokens", "create", "--as", "owner", "--name", "ro", "--access", "read", "--days", "30", "--password-stdin", "--db", world.db, "--json"], { input: `${PASS}\n` });
    const tAct = await world.cli(["tokens", "create", "--as", "owner", "--name", "rw", "--access", "act", "--days", "30", "--password-stdin", "--db", world.db, "--json"], { input: `${PASS}\n` });
    expect(tRead.code).toBe(0);
    expect(tAct.code).toBe(0);
    readBearer = String(tRead.json?.["token"]);
    actBearer = String(tAct.json?.["token"]);

    const srv = await world.startServer();
    baseUrl = srv.baseUrl;
    port = srv.port;
    admin = new HttpSession(baseUrl);
    await admin.login("owner", PASS);

    const add = await admin.postForm("/tasks/add", { title: "Guard & Engine task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(add.status).toBe(303);
    taskId = (add.headers.get("location") ?? "").replace(/^\/t\//, "");
  });

  afterAll(async () => { await world.cleanup(); });

  // ---- F4 Tier 1 (8 checks) ----
  describe("F4 Tier 1 — Route table, retired 301s, guards & SSE /live", () => {
    test("1. GET /healthz and /__instance respond fail-closed", async () => {
      const hz = await fetch(`${baseUrl}/healthz`);
      expect(hz.status).toBe(200);
      expect(await hz.json()).toEqual({ status: "ok" });
      const inst = await fetch(`${baseUrl}/__instance`);
      expect(inst.status).toBe(404);
      expect(await inst.json()).toEqual({ error: "not-up" });
    });

    test.each([
      ["/work?layout=board&evil=1", "/?view=board"],
      ["/inbox?project=p1", "/?project=p1"],
      ["/tasks?template=t1", "/tasks/new?template=t1"],
      ["/done", "/?view=done"],
      ["/review", "/?view=ready"],
      ["/settings/advanced?said=ok", "/settings/general?said=ok&section=advanced&open=1"],
    ])("2. Retired GET %s returns 301 -> %s", async (from, expectedLoc) => {
      const res = await admin.get(from);
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe(expectedLoc);
      expect(Object.keys(RETIRED_ROUTES).length).toBeGreaterThanOrEqual(6);
    });

    test("3. POST /login issues HttpOnly SameSite=Strict session cookie", async () => {
      const res = await fetch(`${baseUrl}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "owner", token: PASS }),
      });
      expect([200, 303]).toContain(res.status);
      const sc = res.headers.getSetCookie?.().find(c => c.startsWith("standing-orders_session=")) ?? "";
      expect(sc).toContain("HttpOnly");
      expect(sc).toContain("SameSite=Strict");
    });

    test("4. POST /tasks/add with cookie, Origin, csrf & x-toolroll-key succeeds (303)", async () => {
      const res = await admin.postForm("/tasks/add", { title: "Guard created task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toMatch(/^\/t\//);
    });

    test("5. Step-up route POST /settings/local-mode/off or /settings/appearance succeeds with password/key", async () => {
      const res = await admin.postForm("/settings/appearance", { theme: "system", scheme: "auto", interface: "glass", accent: "auto" });
      expect(res.status).toBe(303);
      const step = await admin.postForm("/people/invite", { role: "viewer", token: PASS });
      expect(step.status).toBe(200);
    });

    test("6. Bearer act token succeeds on /api/cli read/status without cookie", async () => {
      const res = await fetch(`${baseUrl}/api/cli`, {
        method: "POST",
        headers: { authorization: `Bearer ${actBearer}`, "content-type": "application/json" },
        body: JSON.stringify({ argv: ["status", "--json"] }),
      });
      expect(res.status).toBe(200);
    });

    test("7 & 8. SSE GET /live?room=workspace emits hello, change on mutation, and pong on /live/ping", async () => {
      const ac = new AbortController();
      const sse = await fetch(`${baseUrl}/live?room=workspace&room=summary`, {
        headers: { cookie: admin.cookie, accept: "text/event-stream", "x-toolroll-live": "1" },
        signal: ac.signal,
      });
      expect(sse.status).toBe(200);
      expect(sse.headers.get("content-type")).toContain("text/event-stream");
      const reader = sse.body!.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      const readUntil = async (needle: string) => {
        const deadline = Date.now() + 8_000;
        while (!seen.includes(needle) && Date.now() < deadline) {
          const { value, done } = await reader.read();
          if (done) break;
          seen += decoder.decode(value, { stream: true });
        }
      };
      await readUntil("event: hello");
      expect(seen).toContain("event: hello");
      const connMatch = /"conn":"([0-9a-f]{24})"/.exec(seen);
      expect(connMatch).not.toBeNull();
      const pingRes = await admin.get(`/live/ping?conn=${connMatch![1]}&n=1`);
      expect(pingRes.status).toBe(204);
      await readUntil("event: pong");
      expect(seen).toContain("event: pong");
      await admin.postForm("/tasks/add", { title: "SSE trigger task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
      await readUntil("event: change");
      expect(seen).toContain("event: change");
      ac.abort();
    });
  });

  // ---- F4 Tier 2 (9 boundary/error checks) ----
  describe("F4 Tier 2 — Guard refusals", () => {
    test.each([
      ["undeclared path /nope -> 404", async () => expect((await admin.get("/no-such-route-e2e")).status).toBe(404)],
      ["wrong Host header -> 421", async () => {
        const { request } = await import("node:http");
        const status = await new Promise<number>(res => {
          const req = request({ host: "127.0.0.1", port, path: "/login", headers: { host: "evil.example" } }, r => { r.resume(); res(r.statusCode ?? 0); });
          req.end();
        });
        expect(status).toBe(421);
      }],
      ["?token= in URL query -> 400", async () => {
        const r = await admin.get("/?token=so_secret_leak");
        expect(r.status).toBe(400);
        expect(await r.text()).toContain("credentials never travel in URLs");
      }],
      ["POST /tasks/add with application/json -> 415", async () => {
        const r = await fetch(`${baseUrl}/tasks/add`, {
          method: "POST",
          headers: { cookie: admin.cookie, origin: baseUrl, "content-type": "application/json", ...(admin.key ? { "x-toolroll-key": admin.key } : {}) },
          body: JSON.stringify({ title: "x" }),
        });
        expect(r.status).toBe(415);
      }],
      ["duplicated csrf field -> 400 duplicated csrf field", async () => {
        const body = `csrf=${admin.csrf}&csrf=${admin.csrf}&title=dup&repo=${encodeURIComponent(world.repo)}`;
        const r = await fetch(`${baseUrl}/tasks/add`, {
          method: "POST",
          headers: { cookie: admin.cookie, origin: baseUrl, "content-type": "application/x-www-form-urlencoded", ...(admin.key ? { "x-toolroll-key": admin.key } : {}) },
          body,
        });
        expect(r.status).toBe(400);
        expect(await r.text()).toContain("duplicated csrf field");
      }],
      ["bad Origin -> 403 origin not allowed", async () => {
        const r = await admin.postForm("/tasks/add", { title: "bad-origin", repo: world.repo }, { origin: "https://evil.test" });
        expect(r.status).toBe(403);
        expect(await r.text()).toContain("origin not allowed");
      }],
      ["bad CSRF token -> 403 stale form", async () => {
        const r = await admin.postForm("/tasks/add", { title: "bad-csrf", repo: world.repo, csrf: "0".repeat(64) });
        expect(r.status).toBe(403);
      }],
      ["missing/wrong x-toolroll-key -> 403", async () => {
        const r = await admin.postForm("/tasks/add", { title: "bad-key", repo: world.repo }, { "x-toolroll-key": "f".repeat(64) });
        expect(r.status).toBe(403);
      }],
      ["read-only Bearer token on mutating POST /tasks/add -> 403", async () => {
        const r = await fetch(`${baseUrl}/tasks/add`, {
          method: "POST",
          headers: { authorization: `Bearer ${readBearer}`, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ title: "ro-post", repo: world.repo }),
        });
        expect(r.status).toBe(403);
      }],
    ])("%s", async (_label, fn) => { await fn(); });
  });

  // ---- F5 Tier 1 (6 checks) ----
  describe("F5 Tier 1 — Engine API schemas & endpoints", () => {
    test("1. GET /engine/hello matches helloSchema and engineContractDigest()", async () => {
      const r = await admin.getJson("/engine/hello");
      expect(r.status).toBe(200);
      const parsed = helloSchema.parse(r.data);
      expect(parsed.version).toBe(1);
      expect(parsed.contract).toBe(engineContractDigest());
    });

    test("2. GET /engine/agents, /engine/models, /engine/projects, /engine/automations, /engine/chat return 200", async () => {
      for (const path of ["/engine/agents", "/engine/models", "/engine/projects", "/engine/automations", "/engine/chat"]) {
        const r = await admin.getJson(path);
        expect(r.status, path).toBe(200);
      }
      const proj = await admin.getJson("/engine/projects");
      expect(() => projectsSchema.parse(proj.data)).not.toThrow();
    });

    test("3. GET /work/rows matches workRowsSchema and contains created task", async () => {
      const r = await admin.getJson("/work/rows");
      expect(r.status).toBe(200);
      const parsed = workRowsSchema.parse(r.data);
      expect(parsed.rows.some(row => row.id === taskId)).toBe(true);
    });

    test("4. GET /t/:task/steps, /result, and /diff match Engine schemas", async () => {
      const steps = await admin.getJson(`/t/${taskId}/steps`);
      expect(steps.status).toBe(200);
      stepCardsSchema.parse(steps.data);

      const diff = await admin.getJson(`/t/${taskId}/diff`);
      expect(diff.status).toBe(200);
      resultDiffSchema.parse(diff.data);

      const res = await admin.getJson(`/t/${taskId}/result`);
      expect(res.status).toBe(200);
      taskResultSchema.parse(res.data);
    });

    test("5. linkRedemptionRequestSchema strictly validates 43-char code and rejects extra fields", () => {
      expect(linkRedemptionRequestSchema.safeParse({ code: "A".repeat(43) }).success).toBe(true);
      expect(linkRedemptionRequestSchema.safeParse({ code: "A".repeat(43), extra: 1 }).success).toBe(false);
    });

    test("6. Read Bearer token can query /engine/hello and /work/rows", async () => {
      const h = await fetch(`${baseUrl}/engine/hello`, { headers: { authorization: `Bearer ${readBearer}` } });
      expect(h.status).toBe(200);
      helloSchema.parse(await h.json());
      const w = await fetch(`${baseUrl}/work/rows`, { headers: { authorization: `Bearer ${readBearer}` } });
      expect(w.status).toBe(200);
      workRowsSchema.parse(await w.json());
    });
  });

  // ---- F5 Tier 2 (6 boundary/error checks) ----
  describe("F5 Tier 2 — Engine API boundaries", () => {
    test.each([
      ["GET /engine/hello?extra=1 -> 400 {error:\"request\"}", async () => {
        const r = await admin.getJson("/engine/hello?extra=1");
        expect(r.status).toBe(400);
        expect(r.data).toEqual({ error: "request" });
      }],
      ["Bearer token on cookie-only /engine/agents -> 403", async () => {
        const r = await fetch(`${baseUrl}/engine/agents`, { headers: { authorization: `Bearer ${readBearer}` } });
        expect(r.status).toBe(403);
        expect(await r.text()).toContain("browser sign-in");
      }],
      ["GET /t/:task/approval without terminal key -> 403 {error:\"key\"}", async () => {
        const r = await admin.getJson(`/t/${taskId}/approval`);
        expect(r.status).toBe(403);
        expect(r.data).toEqual({ error: "key" });
      }],
      ["POST /login/once with Origin header -> 403 browser refusal", async () => {
        const r = await fetch(`${baseUrl}/login/once`, {
          method: "POST",
          headers: { origin: baseUrl, "content-type": "application/json", "x-toolroll-client": "terminal" },
          body: JSON.stringify({ code: "A".repeat(43) }),
        });
        expect(r.status).toBe(403);
      }],
      ["POST /login/once with extra JSON property or bad code -> 400/410", async () => {
        const { request } = await import("node:http");
        const postTerminal = (payload: unknown) => new Promise<{ status: number }>((res, rej) => {
          const req = request(
            { host: "127.0.0.1", port, method: "POST", path: "/login/once", headers: { "content-type": "application/json", "x-toolroll-client": "terminal" } },
            r => { r.resume(); res({ status: r.statusCode ?? 0 }); },
          );
          req.on("error", rej);
          req.end(JSON.stringify(payload));
        });
        expect((await postTerminal({ code: "A".repeat(43), evil: true })).status).toBe(400);
        expect((await postTerminal({ code: "B".repeat(43) })).status).toBe(410);
      }],
      ["GET /t/:task/diff?run=1&file=0&from=1&count=500 (> DIFF_CONTEXT_MAX=100) -> 400", async () => {
        const r = await admin.getJson(`/t/${taskId}/diff?run=1&file=0&from=1&count=500`);
        expect(r.status).toBe(400);
        expect(r.data).toEqual({ error: "request" });
      }],
    ])("%s", async (_label, fn) => { await fn(); });
  });
});

describe("The page key and this computer's tailnet name", () => {
  // Easy-start C2 (serve.ts protectedHost): only a console no other device can open by name asks a browser for its key.
  test.each([
    ["no tailnet: a change with no key is refused", null, 403],
    ["a tailnet name: no key is given or asked for, and the other guards stand", "box.tail9.ts.net", 303],
  ] as const)("%s", async (_label, tailnetName, withoutKey) => {
    const world = createE2EWorld({ tailnetName });
    try {
      expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
      expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
      const { baseUrl, port } = await world.startServer();
      const { request } = await import("node:http");
      const byName = () => new Promise<number>((res, rej) => {
        const req = request({ host: "127.0.0.1", port, path: "/login", headers: { host: `box.tail9.ts.net:${port}` } }, r => { r.resume(); res(r.statusCode ?? 0); });
        req.on("error", rej);
        req.end();
      });
      // The name is read just after the start; the console answers to it once it has it.
      if (tailnetName !== null) await expect.poll(byName, { timeout: 10_000 }).toBe(200);
      else expect(await byName()).not.toBe(200);
      const session = new HttpSession(baseUrl);
      await session.login("owner", PASS);
      expect(session.key !== "").toBe(tailnetName === null);
      session.key = "";
      const add = (title: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
        session.postForm("/tasks/add", { title, repo: world.repo, "planning-policy": "choice", "plan-first": "1", ...fields }, headers).then(r => r.status);
      expect(await add("no key")).toBe(withoutKey);
      expect(await add("bad csrf", { csrf: "0".repeat(64) })).toBe(403);
      expect(await add("bad origin", {}, { origin: "https://evil.test" })).toBe(403);
    } finally { await world.cleanup(); }
  });
});
