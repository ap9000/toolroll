/**
 * HTTP + Engine API tests for Shared Browser (`browser.v1`) and Zero-Leak 1Password Credential Broker.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../api-tokens.js";
import { BrowserControlManager, type CdpTransport } from "../browser-control.js";
import { CredentialBroker } from "../credential-broker.js";
import { setLimitOverride } from "../request-budget.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { executeLeadTool, findLeadTools, LEAD_CORE_TOOLS } from "../lead-tools.js";
import { verifyApproverStanding } from "../principal.js";
import { createSharedBrowserLeadRunner } from "./shared-browser.js";

const SECRET = "s3cr3t-p@ss-zero-leak-http";
const USERNAME = "alex@example.com";
const OTP = "918273";

interface FakeElement {
  backendNodeId?: number;
  tagName: string;
  type: string;
  disabled: boolean;
  readOnly: boolean;
  value: string;
  events: string[];
  shadowRoot: { activeElement: FakeElement | null } | null;
  getAttribute(name: string): string | null;
  dispatchEvent(event: Event): boolean;
}

class FakeInputEvent extends Event {}

function makeInput(spec: { type?: string; autocomplete?: string; node?: number } = {}): FakeElement {
  const el: FakeElement = {
    ...(spec.node === undefined ? {} : { backendNodeId: spec.node }),
    tagName: "INPUT",
    type: spec.type ?? "password",
    disabled: false,
    readOnly: false,
    value: "",
    events: [],
    shadowRoot: null,
    getAttribute: name => (name === "autocomplete" ? spec.autocomplete ?? null : null),
    dispatchEvent: event => {
      el.events.push(event.type);
      return true;
    },
  };
  return el;
}

function mockCdp(initialUrl = "https://developer.apple.com/account") {
  let url = initialUrl;
  let title = "Apple Developer";
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const page = {
    focused: makeInput({ type: "password", autocomplete: "current-password", node: 102 }) as FakeElement | null,
  };
  const listeners = new Map<string, Set<(p: Record<string, unknown>) => void>>();
  const contexts: Array<Record<string, unknown>> = [];
  const objects = new Map<string, FakeElement>();
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

  const transport: CdpTransport = {
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set.add(listener));
      return () => {
        set.delete(listener);
      };
    },
    async send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "Runtime.enable":
          for (const context of contexts) {
            for (const one of listeners.get("Runtime.executionContextCreated") ?? []) one({ context });
          }
          return {};
        case "DOM.describeNode": {
          const node = objects.get(String(params["objectId"]))?.backendNodeId;
          return node === undefined ? {} : { node: { backendNodeId: node } };
        }
        case "Page.navigate":
          url = String(params["url"]);
          title = `Page ${url}`;
          return {};
        case "Page.getNavigationHistory":
          return { currentIndex: 0, entries: [{ id: 1, url, title }] };
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "main", url, securityOrigin: new URL(url).origin } } };
        case "Page.createIsolatedWorld":
          contexts.push({
            id: 7 + contexts.length,
            uniqueId: `unique-${contexts.length + 1}`,
            name: params["worldName"],
            auxData: { frameId: params["frameId"] },
          });
          return { executionContextId: 7 + contexts.length - 1 };
        case "Runtime.callFunctionOn": {
          // oxlint-disable-next-line typescript/no-implied-eval -- evaluates the CDP functionDeclaration the way Chrome does
          const fn = new Function(
            "document",
            "location",
            "window",
            "InputEvent",
            "Event",
            `return (${String(params["functionDeclaration"])});`,
          );
          const win: Record<string, unknown> = {};
          win["top"] = win;
          const run = fn(
            { activeElement: page.focused },
            { origin: new URL(url).origin },
            win,
            FakeInputEvent,
            Event,
          ) as (...args: unknown[]) => unknown;
          const out = run(...(params["arguments"] as Array<{ value: unknown }>).map(one => one.value));
          if (out !== null && typeof out === "object") {
            const objectId = `obj-${objects.size + 1}`;
            objects.set(objectId, out as FakeElement);
            return { result: { type: "object", objectId } };
          }
          return { result: { type: typeof out, value: out } };
        }
        case "Page.captureScreenshot":
          return { data: fakeJpeg.toString("base64") };
        default:
          return {};
      }
    },
    close() {},
  };
  return { transport, calls, page, fakeJpeg, setUrl: (next: string) => { url = next; } };
}

function mockBroker() {
  const opItems = [
    {
      id: "itemapple12345",
      title: "Apple Developer",
      vault: { name: "Work" },
      urls: [{ href: "https://developer.apple.com" }],
    },
    {
      id: "itemstripe1234",
      title: "Stripe",
      vault: { name: "Work" },
      urls: [{ href: "https://dashboard.stripe.com" }],
    },
  ];
  return new CredentialBroker({
    execOp: async args => {
      if (args[0] === "item" && args[1] === "list") return JSON.stringify(opItems);
      if (args[0] === "item" && args[1] === "get" && args.includes("--otp")) return `${OTP}\n`;
      if (args[0] === "item" && args[1] === "get" && args.some(a => a.includes("PASSWORD"))) {
        return JSON.stringify({ value: SECRET });
      }
      if (args[0] === "item" && args[1] === "get") return JSON.stringify({ value: USERNAME });
      return "";
    },
  });
}

interface TestHarness {
  server: Server;
  store: Store;
  port: number;
  dir: string;
  actToken: string;
  readToken: string;
  /** The operator's own signed-in browser session: the only caller the shared browser admits. */
  session: { cookie: string; csrf: string };
  cdp: ReturnType<typeof mockCdp>;
  manager: BrowserControlManager;
  req: (
    path: string,
    opts?: { method?: string; token?: string; asPerson?: boolean; body?: Record<string, unknown> },
  ) => Promise<{ status: number; headers: IncomingHttpHeaders; text: string; bytes: Buffer }>;
}

const harnesses: TestHarness[] = [];

async function startHarness(): Promise<TestHarness> {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-shared-browser-http-"));
  const store = openStore(":memory:");
  const now = new Date();
  const operator = addApprover(store, "operator", now);
  if (!operator.ok) throw new Error("operator");
  const mint = (access: "read" | "act") => {
    const minted = mintApiToken();
    store.createApiToken(
      {
        id: minted.id,
        account: "operator",
        name: access,
        secretHash: minted.hash,
        access,
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
        by: "operator",
      },
      now,
    );
    return minted.token;
  };
  const actToken = mint("act");
  const readToken = mint("read");
  setLimitOverride(store, "*", { readPerMinute: 600, actPerMinute: 600, perDay: 10_000 }, "operator", now);
  const cdp = mockCdp("https://developer.apple.com/account");
  const manager = new BrowserControlManager({
    home: () => dir,
    launchSession: async (_profile, url) => {
      cdp.setUrl(url);
      return { transport: cdp.transport, closeProcess: () => {} };
    },
  });
  const server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    repo: "/repo/main",
    browserManager: manager,
    credentialBroker: mockBroker(),
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "operator", token: operator.token }), redirect: "manual" });
  if (login.status !== 303) throw new Error(`operator sign-in answered ${login.status}`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const page = await (await fetch(`${base}/chat`, { headers: { cookie } })).text();
  const csrf = (page.match(/name="csrf" value="([^"]+)"/) ?? page.match(/data-csrf="([^"]+)"/))?.[1];
  if (csrf === undefined) throw new Error("no csrf token on /chat");
  const session = { cookie, csrf };

  const req: TestHarness["req"] = (path, opts = {}) =>
    new Promise((resolve, reject) => {
      const method = opts.method ?? "GET";
      const payload = opts.body ? JSON.stringify(opts.body) : undefined;
      const r = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            host: `127.0.0.1:${port}`,
            connection: "close",
            accept: "application/json",
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            ...(opts.asPerson ? { cookie: session.cookie, origin: `http://127.0.0.1:${port}`, "x-csrf-token": session.csrf } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          },
        },
        res => {
          const chunks: Buffer[] = [];
          res.on("data", chunk => chunks.push(chunk as Buffer));
          res.on("end", () => {
            const bytes = Buffer.concat(chunks);
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text: bytes.toString("utf8"),
              bytes,
            });
          });
        },
      );
      r.on("error", reject);
      r.end(payload);
    });

  const harness: TestHarness = { server, store, port, dir, actToken, readToken, session, cdp, manager, req };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop()!;
    h.manager.closeAll();
    if (h.server.listening) await new Promise<void>(resolve => h.server.close(() => resolve()));
    h.store.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

describe("Shared Browser HTTP & Engine API (/api/browser/* & /engine/browser/*)", () => {
  test.each(["/api/browser", "/engine/browser"] as const)(
    "%s: open, state, frame (nosniff), takeover + input, zero-leak credentials + fill, and close",
    async prefix => {
      const h = await startHarness();

      // Initial idle state
      const initial = await h.req(`${prefix}/state`, { asPerson: true });
      expect(initial.status).toBe(200);
      expect(JSON.parse(initial.text)).toMatchObject({
        activeSession: null,
        takeoverOwner: null,
        onePasswordAvailable: true,
        latestFrame: null,
      });

      // No frame when idle (still nosniff)
      const missingFrame = await h.req(`${prefix}/frame`, { asPerson: true });
      expect(missingFrame.status).toBe(404);
      expect(missingFrame.headers["x-content-type-options"]).toBe("nosniff");

      // Reject disallowed schemes & SSRF metadata hosts
      for (const badUrl of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "http://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://0.0.0.0:8080/",
      ]) {
        const refused = await h.req(`${prefix}/open`, {
          method: "POST",
          asPerson: true,
          body: { profile: "work", url: badUrl },
        });
        expect([400, 403], badUrl).toContain(refused.status);
      }

      // Open valid HTTPS URL
      const opened = await h.req(`${prefix}/open`, {
        method: "POST",
        asPerson: true,
        body: { profile: "work", url: "https://developer.apple.com/account" },
      });
      expect(opened.status).toBe(200);
      const openData = JSON.parse(opened.text) as { session: { id: string; url: string; origin: string; takeover: boolean } };
      expect(openData.session).toMatchObject({
        id: "br-work",
        url: "https://developer.apple.com/account",
        origin: "https://developer.apple.com",
        takeover: false,
      });

      // State reflects active session & agent owner
      const stateAfterOpen = await h.req(`${prefix}/state`, { asPerson: true });
      expect(stateAfterOpen.status).toBe(200);
      expect(JSON.parse(stateAfterOpen.text)).toMatchObject({
        activeSession: { id: "br-work", takeover: false },
        takeoverOwner: "agent",
        onePasswordAvailable: true,
        latestFrame: { url: `${prefix}/frame?session=br-work`, mime: "image/jpeg" },
      });

      // Frame returns raw JPEG with nosniff
      const frameRes = await h.req(`${prefix}/frame?session=br-work`, { asPerson: true });
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers["content-type"]).toBe("image/jpeg");
      expect(frameRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(frameRes.headers["cache-control"]).toBe("no-store");
      expect(frameRes.bytes.equals(h.cdp.fakeJpeg)).toBe(true);

      // Human input & fill are refused before takeover
      const preTap = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", kind: "click", x: 0.5, y: 0.5 },
      });
      expect(preTap.status).toBe(409);
      expect(JSON.parse(preTap.text)).toMatchObject({ code: "takeover_required" });

      const preFill = await h.req(`${prefix}/fill`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", itemId: "itemapple12345", field: "password" },
      });
      expect(preFill.status).toBe(409);
      expect(JSON.parse(preFill.text)).toMatchObject({ code: "takeover_required" });

      // Human takes over
      const taken = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", active: true, reason: "Signing in with 1Password" },
      });
      expect(taken.status).toBe(200);
      expect(JSON.parse(taken.text)).toMatchObject({
        session: { id: "br-work", takeover: true, takeoverReason: "Signing in with 1Password" },
        takeoverOwner: "human",
      });

      // Forward click, scroll, key, and secure text while taken over
      const clicked = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", kind: "click", x: 0.25, y: 0.5 },
      });
      expect(clicked.status).toBe(200);
      const typed = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", kind: "type", text: "my-secret-2fa", secure: true },
      });
      expect(typed.status).toBe(200);
      const keyed = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", kind: "key", key: "Enter" },
      });
      expect(keyed.status).toBe(200);
      const scrolled = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", kind: "scroll", x: 0.5, y: 0.5, deltaY: 240 },
      });
      expect(scrolled.status).toBe(200);

      // Credentials list returns ONLY domain-matched metadata — zero raw secrets!
      const credsRes = await h.req(`${prefix}/credentials?session=br-work`, { asPerson: true });
      expect(credsRes.status).toBe(200);
      expect(credsRes.text).not.toContain(SECRET);
      expect(credsRes.text).not.toContain(USERNAME);
      expect(credsRes.text).not.toContain(OTP);
      const creds = JSON.parse(credsRes.text) as { origin: string; available: boolean; items: Array<{ id: string; title: string }> };
      expect(creds.origin).toBe("https://developer.apple.com");
      expect(creds.available).toBe(true);
      expect(creds.items.map(i => i.id)).toEqual(["itemapple12345"]);

      // Origin-mismatched 1Password fill is refused (403 origin_mismatch)
      const mismatchFill = await h.req(`${prefix}/fill`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", itemId: "itemstripe1234", field: "password" },
      });
      expect(mismatchFill.status).toBe(403);
      expect(JSON.parse(mismatchFill.text)).toMatchObject({ code: "origin_mismatch" });
      expect(mismatchFill.text).not.toContain(SECRET);

      // Origin-matched 1Password fill writes directly into CDP field without echoing secret over HTTP!
      const goodFill = await h.req(`${prefix}/fill`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", itemId: "itemapple12345", field: "password" },
      });
      expect(goodFill.status).toBe(200);
      expect(goodFill.text).not.toContain(SECRET);
      expect(JSON.parse(goodFill.text)).toEqual({
        ok: true,
        filled: "password",
        origin: "https://developer.apple.com",
      });
      expect(h.cdp.page.focused?.value).toBe(SECRET);

      // Hand back to agent
      const handedBack = await h.req(`${prefix}/takeover`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work", active: false },
      });
      expect(handedBack.status).toBe(200);
      expect(JSON.parse(handedBack.text)).toMatchObject({
        session: { id: "br-work", takeover: false, takeoverReason: null },
        takeoverOwner: "agent",
      });

      // Close session
      const closed = await h.req(`${prefix}/close`, {
        method: "POST",
        asPerson: true,
        body: { session: "br-work" },
      });
      expect(closed.status).toBe(200);
      expect(JSON.parse(closed.text)).toEqual({ closed: true, sessionId: "br-work" });
    },
  );

  test("unauthenticated requests are rejected and read-only bearer tokens cannot mutate", async () => {
    const h = await startHarness();
    const unauth = await h.req("/api/browser/state");
    expect([401, 403, 302, 303]).toContain(unauth.status);

    const readWrite = await h.req("/api/browser/open", {
      method: "POST",
      token: h.readToken,
      body: { profile: "default", url: "https://developer.apple.com" },
    });
    expect(readWrite.status).toBe(403);
  });

  // A token is never the person: frames are the human view (a takeover can show a revealed password), and takeover and
  // fill act as the person. Neither an act nor a read token reaches any shared-browser route, on either prefix.
  test.each(["/api/browser", "/engine/browser"] as const)("%s refuses every bearer token, read and act alike", async prefix => {
    const h = await startHarness();
    const opened = await h.req(`${prefix}/open`, { method: "POST", asPerson: true, body: { profile: "work", url: "https://developer.apple.com/account" } });
    expect(opened.status).toBe(200);
    const session = (JSON.parse(opened.text) as { session: { id: string } }).session.id;
    const calls: [string, string, Record<string, unknown>?][] = [
      ["GET", `${prefix}/state`], ["GET", `${prefix}/frame?session=${session}`], ["GET", `${prefix}/credentials?session=${session}`],
      ["POST", `${prefix}/open`, { profile: "default", url: "https://developer.apple.com" }],
      ["POST", `${prefix}/takeover`, { session, active: true }],
      ["POST", `${prefix}/fill`, { session, itemId: "itemapple12345", field: "password" }],
      ["POST", `${prefix}/close`, { session }],
    ];
    for (const token of [h.actToken, h.readToken]) {
      for (const [method, path, body] of calls) {
        const res = await h.req(path, { method, token, ...(body ? { body } : {}) });
        expect([401, 403], `${method} ${path}`).toContain(res.status);
        expect(res.text).not.toContain(SECRET);
      }
    }
    expect(JSON.stringify(h.cdp.calls)).not.toContain(SECRET);
    expect(h.cdp.page.focused?.value ?? "").not.toContain(SECRET);
  });
});

describe("Deferred Lead tool: shared_browser", () => {
  test("stays deferred (not in LEAD_CORE_TOOLS), discoverable via find_tools keywords, and enforces zero-leak takeover flow", async () => {
    expect(LEAD_CORE_TOOLS.has("shared_browser")).toBe(false);
    for (const query of ["browser", "login", "1password", "screenshot", "takeover", "before after"]) {
      const hits = findLeadTools(query);
      expect(hits.some(one => one.name === "shared_browser"), `find_tools(${query})`).toBe(true);
    }

    const h = await startHarness();
    const acct = h.store.accountOf("operator")!;
    const who = verifyApproverStanding(h.store, "operator", acct.generation, ["/repo/main"]);
    if (!who.ok) throw new Error("standing");
    const runner = createSharedBrowserLeadRunner({
      manager: h.manager,
      broker: mockBroker(),
    });
    const ctx = {
      store: h.store,
      who: who.who,
      now: new Date(),
      step: 1,
      readDecisions: new Map<number, number>(),
      draft: () => null,
      sharedBrowser: runner,
    };

    // Initial status
    const status0 = executeLeadTool(ctx, "shared_browser", { action: "status" });
    expect(status0).toMatchObject({
      ok: true,
      body: { action: "status", activeSession: null, onePasswordAvailable: true },
    });

    // Open session via runner (as runLeadTurn prepares)
    const opened = await runner.open({ profile: "work", url: "https://developer.apple.com/account" });
    expect(opened.session).toMatchObject({ id: "br-work", takeover: false });

    // Even if a human fills a secret via 1Password, agent screenshot/snapshot NEVER leaks the secret!
    h.manager.setTakeover("br-work", true, "Human login");
    await h.manager.fillCredential("br-work", "itemapple12345", "password", mockBroker(), "human");
    h.manager.setTakeover("br-work", false);

    const shot = await runner.screenshot("br-work");
    const shotResult = executeLeadTool({ ...ctx, sharedBrowserResult: { ok: true, body: { action: "screenshot", ...shot } } }, "shared_browser", { action: "screenshot", session: "br-work" });
    expect(shotResult.ok).toBe(true);
    expect(JSON.stringify(shotResult)).not.toContain(SECRET);

    // Request human takeover flags the session cleanly so human can act on Mac/Web/iPhone
    const reqTakeover = executeLeadTool(ctx, "shared_browser", {
      action: "request_human_takeover",
      session: "br-work",
      reason: "2FA login required",
    });
    expect(reqTakeover).toMatchObject({
      ok: true,
      body: {
        action: "request_human_takeover",
        takeover: true,
        session: { id: "br-work", takeover: true, takeoverReason: "2FA login required" },
      },
    });

    // While human has takeover, agent cannot close the session
    const blockedClose = executeLeadTool(ctx, "shared_browser", { action: "close", session: "br-work" });
    expect(blockedClose.ok).toBe(false);

    // Once human hands back, agent can close
    h.manager.setTakeover("br-work", false);
    const closed = executeLeadTool(ctx, "shared_browser", { action: "close", session: "br-work" });
    expect(closed).toMatchObject({ ok: true, body: { action: "close", closed: true, sessionId: "br-work" } });

    // Unknown/credential actions are rejected by strict contract
    const badAction = executeLeadTool(ctx, "shared_browser", { action: "fill_password" });
    expect(badAction.ok).toBe(false);

    // A phone or chat-app turn carries no browser runner: the tool answers in words and nothing opens.
    const { sharedBrowser: _runner, ...phoneCtx } = ctx;
    for (const action of ["status", "open", "screenshot", "request_human_takeover", "close"] as const) {
      expect(executeLeadTool(phoneCtx, "shared_browser", { action, session: "br-work" })).toEqual({ ok: false, message: "Shared browser isn't available in this conversation." });
    }
  });
});
