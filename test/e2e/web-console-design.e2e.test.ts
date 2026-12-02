import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { pinnedAccent } from "../../src/accent-colors.js";
import { drawWorkspace, MAX_DRAWN_WORKSPACE, viewerOf } from "../../src/workspace-ssr.js";
import { createE2EWorld, HttpSession, REPO_ROOT } from "./harness.js";

const PASS = "e2e-pass-12345";
const VIEWER_PASS = "viewer-pass-12345";
const WARNING_HOMES = new Set(["design/tokens.css", "design/theme.css", "browser/terminal-app.tsx"]);
const AMBER_HOMES = new Set(["flows.ts", "contracts/flow.ts", "browser/views/flow-view.tsx", "design/no-amber.test.ts"]);

function walkSrc(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walkSrc(p);
    return /\.(?:ts|tsx|css)$/.test(e.name) ? [p] : [];
  });
}

describe("F1 & F2 — Web Console (SSR + React), Signal Accent & Zero-Amber UI", () => {
  const world = createE2EWorld();
  let baseUrl = "";
  let admin: HttpSession;
  let viewer: HttpSession;
  let taskId = "";

  beforeAll(async () => {
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
    const srv = await world.startServer();
    baseUrl = srv.baseUrl;
    admin = new HttpSession(baseUrl);
    await admin.login("owner", PASS);

    const addTask = await admin.postForm("/tasks/add", { title: "E2E SSR task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(addTask.status).toBe(303);
    taskId = (addTask.headers.get("location") ?? "").replace(/^\/t\//, "");
    expect(taskId.length).toBeGreaterThan(0);

    // Mint viewer account through real invite + join HTTP flow
    const inv = await admin.postForm("/people/invite", { role: "viewer", token: PASS });
    expect(inv.status).toBe(200);
    const joinMatch = /\/join\/([A-Za-z0-9_-]{16,64})/.exec(await inv.text());
    expect(joinMatch).not.toBeNull();
    const joinRes = await fetch(`${baseUrl}/join/${joinMatch![1]}`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "viewer1", password: VIEWER_PASS }),
    });
    expect([200, 303]).toContain(joinRes.status);
    viewer = new HttpSession(baseUrl);
    await viewer.login("viewer1", VIEWER_PASS);
  });

  afterAll(async () => { await world.cleanup(); });

  // ---- F1 Tier 1 (6 checks) ----
  describe("F1 Tier 1 — Happy paths", () => {
    test("1. GET / returns SSR React shell, strict CSP nonce, no-store, no <!--$!-->, valid workspace JSON", async () => {
      const res = await admin.get("/");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toMatch(/script-src[^;]*'nonce-[A-Za-z0-9+/=]+'/);
      const html = await res.text();
      expect(html).toContain('id="standing-orders-workspace"');
      expect(html).not.toContain("<!--$!-->");
      const m = /<script[^>]*id="standing-orders-workspace-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      expect(m).not.toBeNull();
      const ws = JSON.parse(m![1]!) as { version: number; view?: { kind?: string }; csrf?: string };
      expect(ws.version).toBe(1);
      expect(ws.view?.kind).toBe("work");
      expect(ws.csrf).toMatch(/^(?:m[0-9a-f]{128}|[0-9a-f]{64})$/);
    });

    test.each([
      ["/projects"], ["/flows"], ["/agents"], ["/search"], ["/people"], ["/settings"], ["/welcome"], ["/ledger"], ["/chat"],
    ])("2. GET %s renders 200 SSR/React shell without <!--$!-->", async (path) => {
      const res = await admin.get(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('id="standing-orders-workspace"');
      expect(html).not.toContain("<!--$!-->");
    });

    test("3. GET /t/:id and /review?result=:id render or redirect cleanly", async () => {
      const taskRes = await admin.get(`/t/${taskId}`);
      expect(taskRes.status).toBe(200);
      const taskHtml = await taskRes.text();
      expect(taskHtml).toContain("E2E SSR task");
      const revRes = await admin.get(`/review?result=${encodeURIComponent(taskId)}`);
      expect([200, 302, 303]).toContain(revRes.status);
    });

    test("4. GET /?format=workspace returns JSON with ETag and honors If-None-Match -> 304", async () => {
      const first = await admin.get("/?format=workspace", { "x-toolroll-read": "navigate" });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toContain("application/json");
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      const data = await first.json() as { version: number; view?: { kind?: string } };
      expect(data.version).toBe(1);
      expect(data.view?.kind).toBe("work");
      const second = await admin.get("/?format=workspace", { "x-toolroll-read": "navigate", "if-none-match": etag! });
      expect(second.status).toBe(304);
    });

    test("5. Viewer cookies (so-tz, so-vw) and headers (Accept-Language, User-Agent) drive SSR renderEnv", async () => {
      const v = viewerOf({ cookie: "so-tz=America/New_York; so-vw=390", "accept-language": "fr-FR,en;q=0.8", "user-agent": "iPhone" });
      expect(v).toEqual({ zone: "America/New_York", locale: "fr-FR", width: 390 });
      const res = await admin.get("/", { cookie: `${admin.cookie}; so-tz=America/New_York; so-vw=390`, "user-agent": "iPhone" });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("<!--$!-->");
    });

    test("6. Linked /assets/workspace*.js and /fonts/geist-sans-400.woff2 serve 200 with nosniff", async () => {
      const html = await (await admin.get("/")).text();
      const jsPath = /src="(\/assets\/workspace\.[0-9a-f]{64}\.js)"/.exec(html)?.[1];
      expect(jsPath).toBeTruthy();
      const jsRes = await admin.get(jsPath!);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await jsRes.text()).length).toBeGreaterThan(1_000);
      const fontRes = await admin.get("/fonts/geist-sans-400.woff2");
      expect(fontRes.status).toBe(200);
      expect((await fontRes.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
    });
  });

  // ---- F1 Tier 2 (6 boundary/error checks) ----
  describe("F1 Tier 2 — Boundaries & errors", () => {
    test.each([
      ["unauthenticated GET / redirects 303 to /login", async () => {
        const r = await fetch(`${baseUrl}/`, { redirect: "manual" });
        expect(r.status).toBe(303);
        expect(r.headers.get("location")).toBe("/login");
      }],
      ["invalid so-tz falls back to UTC", () => {
        expect(viewerOf({ cookie: "so-tz=../../etc/passwd" }).zone).toBe("UTC");
      }],
      ["out-of-range so-vw falls back to 1280 (desktop) or 390 (mobile)", () => {
        expect(viewerOf({ cookie: "so-vw=50" }).width).toBe(1280);
        expect(viewerOf({ cookie: "so-vw=99999", "user-agent": "iPhone" }).width).toBe(390);
      }],
      ["workspace JSON > MAX_DRAWN_WORKSPACE skips SSR (drawWorkspace returns null)", () => {
        const huge = { version: 1, pad: "x".repeat(MAX_DRAWN_WORKSPACE + 1024) } as unknown as Parameters<typeof drawWorkspace>[0];
        expect(drawWorkspace(huge, { zone: "UTC", locale: "en-US", width: 1280 })).toBeNull();
      }],
      ["viewer cannot open operator-only /settings/monitoring or /spend (403)", async () => {
        expect((await viewer.get("/settings/monitoring")).status).toBe(403);
        expect((await viewer.get("/spend")).status).toBe(403);
      }],
      ["unknown task /t/nonexistent-task returns 404", async () => {
        expect((await admin.get("/t/nonexistent-task-id")).status).toBe(404);
      }],
    ])("%s", async (_label, run) => { await run(); });
  });

  // ---- F2 Tier 1 (5 checks) ----
  describe("F2 Tier 1 — Unified Signal Accent & Zero-Amber", () => {
    test("1. src/design/tokens.css binds --so-needs to --so-signal", () => {
      const tokens = readFileSync(join(REPO_ROOT, "src", "design", "tokens.css"), "utf8");
      expect(tokens).toMatch(/--so-needs:\s*var\(--so-signal\);/);
      expect(tokens).toMatch(/--so-needs-soft:\s*var\(--so-signal-soft\);/);
    });

    test("2. GET / with so-accent=3b82f6 injects <style data-accent>", async () => {
      const res = await admin.get("/", { cookie: `${admin.cookie}; so-accent=3b82f6` });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-accent="#3b82f6"');
      expect(html).toContain("--so-signal:");
      expect(html).toContain("--so-accent:");
    });

    test("3. GET / with so-theme=dark renders data-theme=\"dark\" without amber tokens", async () => {
      const res = await admin.get("/", { cookie: `${admin.cookie}; so-theme=dark` });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('data-theme="dark"');
      expect(html).not.toMatch(/#ab6400|#ffca16|#fff4d5|--so-warning/i);
    });

    test("4. POST /settings/appearance persists so-accent cookie", async () => {
      const res = await admin.postForm("/settings/appearance", { accent: "009473", theme: "light", return: "/settings" });
      expect(res.status).toBe(303);
      const setCookies = res.headers.getSetCookie?.().join("; ") ?? "";
      expect(setCookies).toContain("so-accent=009473");
    });

    test("5. Served /assets/workspace CSS has zero amber/warning consumption", async () => {
      const html = await (await admin.get("/")).text();
      const bundlePath = /href="(\/assets\/workspace\.[0-9a-f]+\.css)"/.exec(html)?.[1];
      const basePath = /href="(\/assets\/workspace-[0-9a-f]+\.css)"/.exec(html)?.[1];
      expect(bundlePath).toBeTruthy();
      expect(basePath).toBeTruthy();
      const bundleRes = await admin.get(bundlePath!);
      expect(bundleRes.status).toBe(200);
      const bundleWithoutThemeVar = (await bundleRes.text())
        .replace(/--color-warning(?:-soft)?:\s*var\(--so-warning(?:-soft)?\);?/g, "");
      expect(bundleWithoutThemeVar).not.toMatch(
        /var\(--(?:so|color)-warning|\.(?:text|bg|border|ring|outline|fill|stroke|decoration|from|to|via)-warning\b|#ab6400|#ffca16|#fff4d5/i,
      );
      const baseRes = await admin.get(basePath!);
      expect(baseRes.status).toBe(200);
      const baseCss = await baseRes.text();
      expect(baseCss).toMatch(/--so-needs:\s*var\(--so-signal\)/);
      const baseWithoutTokenDefs = baseCss
        .replace(/--so-warning(?:-soft)?:\s*(?:#ab6400|#ffca16|#fff4d5|rgb\(255 202 22 \/ \.12\));?/gi, "");
      expect(baseWithoutTokenDefs).not.toMatch(
        /var\(--so-warning|\b(?:text|bg|border|ring|outline|fill|stroke|decoration|from|to|via)-warning\b|#ab6400|#ffca16|#fff4d5/i,
      );
    });
  });

  // ---- F2 Tier 2 (5 boundary/error checks) ----
  describe("F2 Tier 2 — Boundaries & invariants", () => {
    const srcRoot = join(REPO_ROOT, "src");
    const files = walkSrc(srcRoot);

    test.each([
      ["non-hex so-accent=zz1122 is ignored", "so-accent=zz1122"],
      ["CSS-injection so-accent=123456%3Bbackground:url(x) is ignored", "so-accent=123456%3Bbackground:url(x)"],
      ["3-char hex so-accent=abc is ignored", "so-accent=abc"],
    ])("%s", async (_label, cookiePart) => {
      expect(pinnedAccent(cookiePart)).toBeNull();
      const html = await (await admin.get("/", { cookie: `${admin.cookie}; ${cookiePart}` })).text();
      expect(html).not.toContain("data-accent=");
      expect(html).not.toContain("background:url(x)");
    });

    test("invalid so-theme=neon is ignored (never rendered as data-theme=\"neon\")", async () => {
      const html = await (await admin.get("/", { cookie: `${admin.cookie}; so-theme=neon` })).text();
      expect(html).not.toContain('data-theme="neon"');
    });

    test("no production TS/TSX/CSS file outside allowlist uses warning or amber tokens", () => {
      const warning = /--so-warning|--color-warning|\b(?:text|bg|border|ring|outline|fill|stroke|decoration|from|to|via)-warning\b|#ab6400|#ffca16|#fff4d5/i;
      const badWarn = files.flatMap(p => {
        const rel = relative(srcRoot, p).split("\\").join("/");
        if (WARNING_HOMES.has(rel) || /\.test\.tsx?$/.test(rel)) return [];
        return readFileSync(p, "utf8").split("\n").flatMap((l, i) => warning.test(l) ? [`${rel}:${i + 1}`] : []);
      });
      const badAmber = files.flatMap(p => {
        const rel = relative(srcRoot, p).split("\\").join("/");
        if (AMBER_HOMES.has(rel)) return [];
        return readFileSync(p, "utf8").split("\n").flatMap((l, i) => /amber/i.test(l) ? [`${rel}:${i + 1}`] : []);
      });
      expect(badWarn).toEqual([]);
      expect(badAmber).toEqual([]);
    });
  });
});
