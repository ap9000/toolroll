/**
 * Unit + Noise E2EE wire tests for Shared Browser Control, Remote Takeover, and Host-Side 1Password Broker (ADR 0007).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BrowserControlManager, type CdpTransport } from "./browser-control.js";
import { CredentialBroker, domainMatchesOrigin } from "./credential-broker.js";
import { createCompanionBrowser } from "./companion/browser.js";
import { BROWSER_FEATURE, CompanionDaemonEngine } from "./companion/daemon.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { EngineWire, PairingPhone, PhoneSession } from "../test/companion-phone.js";

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mockCdp(initialUrl = "https://developer.apple.com/account") {
  let url = initialUrl;
  let title = "Apple Developer";
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport: CdpTransport = {
    async send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "Page.navigate":
          url = String(params["url"]);
          title = `Page ${url}`;
          return {};
        case "Page.getNavigationHistory":
          return { currentIndex: 0, entries: [{ id: 1, url, title }] };
        case "Page.captureScreenshot":
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { ignored: false, role: { value: "textbox" }, name: { value: "Apple ID" }, value: { value: "alex@example.com" }, backendDOMNodeId: 101, properties: [{ name: "focused", value: { value: true } }] },
              { ignored: false, role: { value: "textbox" }, name: { value: "Password" }, value: { value: "super-secret-pw" }, backendDOMNodeId: 102, properties: [{ name: "isPassword", value: { value: true } }] },
              { ignored: false, role: { value: "button" }, name: { value: "Sign In" }, backendDOMNodeId: 103, properties: [] },
            ],
          };
        case "DOM.getBoxModel":
          return { model: { content: [100, 200, 200, 200, 200, 240, 100, 240] } };
        default:
          return {};
      }
    },
    close() {},
  };
  return { transport, calls, setUrl: (next: string) => { url = next; } };
}

function mockBroker() {
  const opItems = [
    { id: "itemapple12345", title: "Apple Developer", vault: { name: "Work" }, urls: [{ href: "https://apple.com" }, { href: "https://developer.apple.com" }] },
    { id: "itemstripe1234", title: "Stripe", vault: { name: "Work" }, urls: [{ href: "https://dashboard.stripe.com" }] },
  ];
  return new CredentialBroker({
    execOp: async args => {
      if (args[0] === "item" && args[1] === "list") return JSON.stringify(opItems);
      if (args[0] === "item" && args[1] === "get" && args.includes("--otp")) return "482910\n";
      if (args[0] === "item" && args[1] === "get" && args.some(a => a.includes("PASSWORD"))) return JSON.stringify({ value: "s3cr3t-p@ss-never-leaves-host" });
      if (args[0] === "item" && args[1] === "get") return JSON.stringify({ value: "alex@example.com" });
      return "";
    },
  });
}

describe("1Password domain anti-phishing checks", () => {
  test("matches exact domain, subdomains, and sibling subdomains on HTTPS; rejects lookalikes and HTTP downgrades", () => {
    expect(domainMatchesOrigin("https://idmsa.apple.com", ["apple.com"])).toBe(true);
    expect(domainMatchesOrigin("https://idmsa.apple.com", ["developer.apple.com"])).toBe(true);
    expect(domainMatchesOrigin("https://notapple.com", ["apple.com"])).toBe(false);
    expect(domainMatchesOrigin("https://evil.com", ["apple.com"])).toBe(false);
    expect(domainMatchesOrigin("http://apple.com", ["apple.com"])).toBe(false);
    expect(domainMatchesOrigin("http://localhost:3000", ["localhost"])).toBe(true);
    expect(domainMatchesOrigin("https://evil.co.uk", ["co.uk"])).toBe(false);
  });
});

describe("BrowserControlManager + CredentialBroker", () => {
  test("masks password values in AX snapshots, enforces takeover lock on agent batches, and enforces origin allowlist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-"));
    dirs.push(dir);
    const cdp = mockCdp("https://developer.apple.com/account");
    const manager = new BrowserControlManager({
      home: () => dir,
      launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }),
    });
    manager.setProfileAllowedOrigins("work", ["https://developer.apple.com"]);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });

    // AX snapshot strips password text
    const snap = await manager.snapshot(session.id);
    expect(snap.nodes).toHaveLength(3);
    expect(snap.nodes[1]).toMatchObject({ role: "textbox", name: "Password", value: "••••••" });
    expect(JSON.stringify(snap)).not.toContain("super-secret-pw");

    // Batched agent actions run cleanly
    const acted = await manager.actBatch(session.id, [
      { op: "type", ref: "e1", text: "hello" },
      { op: "click", ref: "e3" },
    ], "agent");
    expect(acted.stepsRun).toBe(2);

    // Disallowed origin refused
    await expect(manager.actBatch(session.id, [{ op: "navigate", url: "https://evil.com" }], "agent"))
      .rejects.toMatchObject({ code: "origin_blocked" });

    // Human takeover blocks agent mutations until handed back
    manager.setTakeover(session.id, true, "Signing in with 2FA");
    await expect(manager.actBatch(session.id, [{ op: "click", ref: "e3" }], "agent"))
      .rejects.toMatchObject({ code: "takeover_active" });
    manager.setTakeover(session.id, false);
    const resumed = await manager.actBatch(session.id, [{ op: "click", ref: "e3" }], "agent");
    expect(resumed.stepsRun).toBe(1);

    // 1Password host fill injects via CDP on matching domain and refuses mismatched domain
    const broker = mockBroker();
    const filled = await manager.fillCredential(session.id, "itemapple12345", "password", broker);
    expect(filled).toEqual({ ok: true, filled: "password", origin: "https://developer.apple.com" });
    expect(cdp.calls.some(c => c.method === "Input.insertText" && c.params["text"] === "s3cr3t-p@ss-never-leaves-host")).toBe(true);
    await expect(manager.fillCredential(session.id, "itemstripe1234", "password", broker))
      .rejects.toMatchObject({ code: "origin_mismatch" });

    manager.closeAll();
  });
});

describe("companion browser.v1 over Noise E2EE wire", () => {
  test("advertises browser.v1, streams frames, forwards human takeover input, and fills 1Password without leaking secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-wire-"));
    dirs.push(dir);
    const store = openStore(join(dir, "toolroll.db"));
    stores.push(store);
    if (!addApprover(store, "owner", new Date()).ok) throw new Error("approver");
    const cdp = mockCdp("https://developer.apple.com/account");
    const manager = new BrowserControlManager({
      home: () => dir,
      launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }),
    });
    const browser = createCompanionBrowser({
      runtime: { store, managedRepos: () => [], visible: () => false, clock: () => new Date("2026-11-30T10:00:00Z") },
      manager,
      credentials: mockBroker(),
    });
    const engine = new CompanionDaemonEngine({
      store,
      paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
      handlers: { deviceHello: p => ({ deviceId: p.deviceId }), workRows: () => ({}), taskSteps: () => ({}), taskDiff: () => ({}), taskApprovalRead: () => ({}), runWindowRead: () => ({}) },
      browser,
    });

    const started = engine.startPairing("owner", "owner:s", store.accountOf("owner")!.generation);
    if (!started.ok) throw new Error(started.error);
    const pairing = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
    await pairing.ready();
    await engine.confirmPairing(started.qr.pairSessionId, "owner:s");
    const outcome = await pairing.answer(1);
    if (!outcome || !outcome.ok) throw new Error("pair failed");
    const phone = pairing.paired(outcome.result);
    await pairing.done(phone.deviceId);
    await pairing.answer(3);

    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    const hello = await session.call("device.hello");
    expect(hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining([BROWSER_FEATURE]) } });

    const profiles = await session.call("browser.profiles");
    expect(profiles).toMatchObject({ ok: true, result: { onePasswordAvailable: true } });

    const opened = await session.call("browser.open", { profile: "work", url: "https://developer.apple.com/account" });
    expect(opened).toMatchObject({ ok: true, result: { session: { id: "br-work", origin: "https://developer.apple.com" } } });

    const frame = await session.call("browser.frame", { session: "br-work" });
    expect(frame).toMatchObject({ ok: true, result: { frame: { mime: "image/jpeg", origin: "https://developer.apple.com" } } });

    const taken = await session.call("browser.takeover", { session: "br-work", active: true });
    expect(taken).toMatchObject({ ok: true, result: { session: { takeover: true } } });

    const tapped = await session.call("browser.input", { session: "br-work", kind: "tap", x: 0.5, y: 0.5 });
    expect(tapped).toMatchObject({ ok: true });

    const creds = await session.call("browser.credentials", { session: "br-work" });
    expect(creds).toMatchObject({ ok: true, result: { origin: "https://developer.apple.com", available: true, items: [expect.objectContaining({ id: "itemapple12345", title: "Apple Developer" })] } });
    expect(JSON.stringify(creds)).not.toContain("s3cr3t");

    const filled = await session.call("browser.credential.fill", { session: "br-work", itemId: "itemapple12345", field: "password" });
    expect(filled).toEqual({ ok: true, result: { ok: true, filled: "password", origin: "https://developer.apple.com" } });
    expect(JSON.stringify(filled)).not.toContain("s3cr3t");

    const wrongOrigin = await session.call("browser.credential.fill", { session: "br-work", itemId: "itemstripe1234", field: "password" });
    expect(wrongOrigin).toMatchObject({ ok: false, code: "origin_mismatch" });

    engine.handleRelayDisconnected();
    browser.closeAll();
  });
});
