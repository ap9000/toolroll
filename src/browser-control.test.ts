/**
 * Unit + Noise E2EE wire tests for Shared Browser Control, Remote Takeover, and Host-Side 1Password Broker (ADR 0007).
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BrowserControlManager, type BrowserBatchAction, type CdpTransport } from "./browser-control.js";
import { CredentialBroker, domainMatchesOrigin } from "./credential-broker.js";
import { createCompanionBrowser } from "./companion/browser.js";
import { protectedStorageNames } from "./protected-storage.js";
import { BROWSER_FEATURE, CompanionDaemonEngine } from "./companion/daemon.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./companion/store.js";
import { phoneSecretDigest } from "./companion/passkey-gate.js";
import { createCompanionActions } from "./companion/actions.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../test/webauthn-test-support.js";
import { derivePasskeyUserHandle } from "./companion/webauthn.js";
import type { CompanionReadRuntime } from "./companion/reads.js";
import { EngineWire, PairingPhone, PhoneSession } from "../test/companion-phone.js";

const dirs: string[] = [];
/** Stand-in browser pids this file started: killed by exact pid if a test left one running. */
const strays: number[] = [];
const stores: Store[] = [];
afterEach(() => {
  while (strays.length > 0) { const pid = strays.pop()!; try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A page element as the in-page fill check sees it (`document.activeElement`, or a frame's own <iframe> element). */
interface FakeElement {
  backendNodeId?: number;
  tagName: string; type: string; disabled: boolean; readOnly: boolean; value: string; events: string[];
  shadowRoot: { activeElement: FakeElement | null } | null;
  getAttribute(name: string): string | null;
  dispatchEvent(event: Event): boolean;
}
function element(tagName: string, spec: { type?: string; autocomplete?: string; disabled?: boolean; readOnly?: boolean; node?: number } = {}): FakeElement {
  const el: FakeElement = {
    ...(spec.node === undefined ? {} : { backendNodeId: spec.node }),
    tagName, type: spec.type ?? "text", disabled: spec.disabled ?? false, readOnly: spec.readOnly ?? false, value: "", events: [], shadowRoot: null,
    getAttribute: name => (name === "autocomplete" ? spec.autocomplete ?? null : null),
    dispatchEvent: event => { el.events.push(event.type); return true; },
  };
  return el;
}
class FakeInputEvent extends Event {}

function mockCdp(initialUrl = "https://developer.apple.com/account") {
  let url = initialUrl;
  let title = "Apple Developer";
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const onCall: (method: string, params: Record<string, unknown>) => void = () => {};
  /** The page: what has focus, whether the fill's world is the top frame, extra AX nodes, a hook on every call. */
  const page = {
    focused: element("INPUT", { type: "password", autocomplete: "current-password", node: 102 }) as FakeElement | null,
    topFrame: true,
    extraNodes: [] as Array<Record<string, unknown>>,
    onCall,
  };
  const listeners = new Map<string, Set<(p: Record<string, unknown>) => void>>();
  const contexts: Array<Record<string, unknown>> = [];
  const objects = new Map<string, FakeElement>();
  let closed: () => void = () => {};
  const transport: CdpTransport = {
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set.add(listener));
      return () => { set.delete(listener); };
    },
    onClose(listener) { closed = listener; },
    async send(method, params = {}) {
      calls.push({ method, params });
      page.onCall(method, params);
      switch (method) {
        case "Runtime.enable":
          for (const context of contexts) for (const one of listeners.get("Runtime.executionContextCreated") ?? []) one({ context });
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
          contexts.push({ id: 7 + contexts.length, uniqueId: `unique-${contexts.length + 1}`, name: params["worldName"], auxData: { frameId: params["frameId"] } });
          return { executionContextId: 7 + contexts.length - 1 };
        case "Runtime.callFunctionOn": {
          // The real in-page check, run against this fake page's DOM.
          const fn = new Function("document", "location", "window", "InputEvent", "Event", `return (${String(params["functionDeclaration"])});`); // oxlint-disable-line typescript/no-implied-eval -- Exercise the isolated-world script that Chrome requires as a string.
          const win: Record<string, unknown> = {};
          win["top"] = page.topFrame ? win : {};
          const run = fn({ activeElement: page.focused }, { origin: new URL(url).origin }, win, FakeInputEvent, Event) as (...args: unknown[]) => unknown;
          if (params["uniqueContextId"] !== contexts.at(-1)?.["uniqueId"] || "executionContextId" in params) return { exceptionDetails: { text: "no such context" } };
          const out = run(...(params["arguments"] as Array<{ value: unknown }>).map(one => one.value));
          if (out !== null && typeof out === "object") {
            const objectId = `obj-${objects.size + 1}`;
            objects.set(objectId, out as FakeElement);
            return { result: { type: "object", objectId } };
          }
          return { result: { type: typeof out, value: out } };
        }
        case "Page.captureScreenshot":
          return { data: Buffer.from("fake-jpeg").toString("base64") };
        case "Accessibility.getFullAXTree":
          return {
            nodes: [
              { ignored: false, role: { value: "textbox" }, name: { value: "Apple ID" }, value: { value: "alex@example.com" }, backendDOMNodeId: 101, properties: [{ name: "focused", value: { value: true } }] },
              { ignored: false, role: { value: "textbox" }, name: { value: "Password" }, value: { value: "super-secret-pw" }, backendDOMNodeId: 102, properties: [{ name: "isPassword", value: { value: true } }] },
              { ignored: false, role: { value: "button" }, name: { value: "Sign In" }, backendDOMNodeId: 103, properties: [] },
              ...page.extraNodes,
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
  return { transport, calls, page, setUrl: (next: string) => { url = next; }, setTitle: (next: string) => { title = next; }, crash: () => closed() };
}

const SECRET = "s3cr3t-p@ss-never-leaves-host";
function mockBroker(onGet: () => void = () => {}) {
  const opItems = [
    { id: "itemapple12345", title: "Apple Developer", vault: { name: "Work" }, urls: [{ href: "https://apple.com" }, { href: "https://developer.apple.com" }] },
    { id: "itemstripe1234", title: "Stripe", vault: { name: "Work" }, urls: [{ href: "https://dashboard.stripe.com" }] },
  ];
  return new CredentialBroker({
    execOp: async args => {
      if (args[0] === "item" && args[1] === "list") return JSON.stringify(opItems);
      if (args[0] === "item" && args[1] === "get") onGet();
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

  test("uses the Public Suffix List: one customer's site on a shared host never matches another's", () => {
    // [item domain, someone else's site on the same suffix]
    const lookalikes: Array<[string, string]> = [
      ["alice.github.io", "https://mallory.github.io"],
      ["github.io", "https://mallory.github.io"],
      ["my-app.vercel.app", "https://evil-app.vercel.app"],
      ["my-app.herokuapp.com", "https://evil.herokuapp.com"],
      ["bucket.s3.amazonaws.com", "https://evil-bucket.s3.amazonaws.com"],
      ["s3.amazonaws.com", "https://evil-bucket.s3.amazonaws.com"],
      ["site.pages.dev", "https://phish.pages.dev"],
      ["site.netlify.app", "https://phish.netlify.app"],
      ["login.example.co.uk", "https://evil.co.uk"],
      ["shop.example.com.au", "https://evil.com.au"],
      ["app.corp.internal", "https://evil.corp.internal"],
      ["10.0.0.5", "https://10.0.0.6"],
      ["localhost", "http://evil.localhost"],
    ];
    for (const [item, site] of lookalikes) expect(domainMatchesOrigin(site, [item]), `${item} must not fill on ${site}`).toBe(false);
    // The customer's own site, its subdomains, and an ordinary registrable domain's siblings still match.
    expect(domainMatchesOrigin("https://alice.github.io", ["alice.github.io"])).toBe(true);
    expect(domainMatchesOrigin("https://docs.alice.github.io", ["alice.github.io"])).toBe(true);
    expect(domainMatchesOrigin("https://github.io", ["github.io"])).toBe(true);
    expect(domainMatchesOrigin("https://app.example.co.uk", ["login.example.co.uk"])).toBe(true);
    expect(domainMatchesOrigin("https://app.corp.internal", ["app.corp.internal"])).toBe(true);
    expect(domainMatchesOrigin("https://github.com", ["github.io"])).toBe(false);
    // A trailing dot is the same host on both sides, never a way around the list.
    expect(domainMatchesOrigin("https://apple.com.", ["apple.com"])).toBe(true);
    expect(domainMatchesOrigin("https://mallory.github.io.", ["alice.github.io."])).toBe(false);
    // An IPv6 literal matches its exact host only.
    expect(domainMatchesOrigin("https://[::1]:8443", ["https://[::1]:8443"])).toBe(true);
    expect(domainMatchesOrigin("http://[::1]:3000", ["[::1]"])).toBe(true);
    expect(domainMatchesOrigin("https://[2001:db8::2]", ["https://[2001:db8::1]"])).toBe(false);
    expect(domainMatchesOrigin("https://[::1]", ["::1"])).toBe(false);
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
    expect(cdp.page.focused).toMatchObject({ value: SECRET, events: ["input", "change"] });
    expect(cdp.calls.some(c => c.method === "Runtime.callFunctionOn" && JSON.stringify(c.params).includes(SECRET))).toBe(true);
    await expect(manager.fillCredential(session.id, "itemstripe1234", "password", broker))
      .rejects.toMatchObject({ code: "origin_mismatch" });

    manager.closeAll();
  });
});

function managerWith(cdp: ReturnType<typeof mockCdp>) {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-"));
  dirs.push(dir);
  return new BrowserControlManager({ home: () => dir, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
}
const filledWith = (cdp: ReturnType<typeof mockCdp>, value: string) => cdp.calls.some(c => JSON.stringify(c.params).includes(value));

describe("1Password fill goes only into the focused field of its kind, in the verified top frame", () => {
  test.each([
    ["a password into a text field", "password", element("INPUT", { type: "text" })],
    ["a password into an email field", "password", element("INPUT", { type: "email", autocomplete: "username" })],
    ["a password into a textarea", "password", element("TEXTAREA")],
    ["a password into a contenteditable region", "password", element("DIV")],
    ["a password into a cross-origin iframe (top focus is the <iframe>)", "password", element("IFRAME")],
    ["a password into a disabled password field", "password", element("INPUT", { type: "password", disabled: true })],
    ["a password into a read-only password field", "password", element("INPUT", { type: "password", readOnly: true })],
    ["a password with nothing focused", "password", null],
    ["a username into a password field", "username", element("INPUT", { type: "password" })],
    ["a username into a text field marked current-password", "username", element("INPUT", { type: "text", autocomplete: "current-password" })],
    ["a username into a textarea", "username", element("TEXTAREA")],
    ["a one-time code into a new-password field", "otp", element("INPUT", { type: "password", autocomplete: "new-password" })],
    ["a one-time code into a hidden input", "otp", element("INPUT", { type: "hidden" })],
  ] as const)("refuses %s, before reading 1Password", async (_label, field, focused) => {
    const cdp = mockCdp();
    cdp.page.focused = focused;
    let reads = 0;
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await expect(manager.fillCredential(session.id, "itemapple12345", field, mockBroker(() => { reads += 1; })))
      .rejects.toMatchObject({ code: "field_mismatch" });
    expect(reads).toBe(0);
    expect(focused?.value ?? "").toBe("");
    manager.closeAll();
  });

  test("refuses a fill whose world isn't the top frame, and one where focus moved to a text box while 1Password answered", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    cdp.page.topFrame = false;
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker())).rejects.toMatchObject({ code: "field_mismatch" });
    cdp.page.topFrame = true;
    const textBox = element("INPUT", { type: "text" });
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(() => { cdp.page.focused = textBox; })))
      .rejects.toMatchObject({ code: "field_mismatch" });
    expect(textBox.value).toBe("");
    manager.closeAll();
  });

  test("refuses when the page navigated to another site while 1Password answered", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(() => cdp.setUrl("https://developer.apple.com.evil.example/"))))
      .rejects.toMatchObject({ code: "field_mismatch" });
    expect(cdp.page.focused?.value).toBe("");
    manager.closeAll();
  });

  test("fills a username, a one-time code, and a password inside an open shadow root", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    const user = element("INPUT", { type: "email", autocomplete: "username" });
    cdp.page.focused = user;
    await manager.fillCredential(session.id, "itemapple12345", "username", mockBroker());
    expect(user.value).toBe("alex@example.com");
    const code = element("INPUT", { type: "tel", autocomplete: "one-time-code" });
    cdp.page.focused = code;
    await manager.fillCredential(session.id, "itemapple12345", "otp", mockBroker());
    expect(code.value).toBe("482910");
    const inner = element("INPUT", { type: "password" });
    const host = element("LOGIN-FORM");
    host.shadowRoot = { activeElement: inner };
    cdp.page.focused = host;
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker());
    expect(inner.value).toBe(SECRET);
    manager.closeAll();
  });

  test("an agent can't read a filled secret back: masked in snapshots even once revealed or echoed, and no script action exists", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker());
    // The page's "show password" turned the field into a text box, and a banner echoes it mid-sentence.
    cdp.page.extraNodes = [
      { ignored: false, role: { value: "textbox" }, name: { value: "Your key" }, value: { value: SECRET }, backendDOMNodeId: 104, properties: [] },
      { ignored: false, role: { value: "heading" }, name: { value: `${"x".repeat(130)} ${SECRET} welcome` }, backendDOMNodeId: 105, properties: [] },
      { ignored: false, role: { value: "link" }, name: { value: `Hi ${SECRET.slice(0, 10)}` }, backendDOMNodeId: 106, properties: [] },
    ];
    const snap = await manager.snapshot(session.id);
    expect(JSON.stringify(snap)).not.toContain(SECRET);
    expect(snap.nodes.slice(3).map(n => [n.name, n.value])).toEqual([["Your key", "••••••"], ["••••••", null], ["••••••", null]]);
    // Every agent action is input-only: no script evaluation, no DOM read, and an unknown op is refused.
    const before = cdp.calls.length;
    await manager.actBatch(session.id, [
      { op: "click", ref: "e1" }, { op: "type", ref: "e1", text: "hi" }, { op: "press", key: "Enter" },
      { op: "scroll", deltaY: 100 }, { op: "wait", ms: 0 }, { op: "navigate", url: "https://developer.apple.com/x" },
    ]);
    await expect(manager.actBatch(session.id, [{ op: "evaluate", expression: "document.querySelector('input').value" } as unknown as BrowserBatchAction]))
      .rejects.toMatchObject({ code: "invalid_params" });
    await expect(manager.actBatch(session.id, [{ op: "navigate", url: "javascript:alert(document.forms[0].password.value)" }]))
      .rejects.toMatchObject({ code: "invalid_params" });
    for (const url of ["file:///private/orders.db", "unix:///engine-ipc/cli.sock", "http+unix://owner.sock/"]) {
      await expect(manager.openSession({ profile: "work", url })).rejects.toMatchObject({ code: "invalid_params" });
      await expect(manager.actBatch(session.id, [{ op: "navigate", url }])).rejects.toMatchObject({ code: "invalid_params" });
    }
    const agentMethods = new Set(cdp.calls.slice(before).map(c => c.method));
    expect([...agentMethods].filter(m => m.startsWith("Runtime.") || m.startsWith("DOM.") && m !== "DOM.getBoxModel")).toEqual([]);
    manager.closeAll();
  });

  test("an agent can't fill or keep filling once a person takes over, and a person fills only while taken over", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(), "human")).rejects.toMatchObject({ code: "takeover_required" });
    // A person takes over while 1Password answers the agent's fill: nothing is written.
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(() => { manager.setTakeover(session.id, true); })))
      .rejects.toMatchObject({ code: "takeover_active" });
    expect(cdp.page.focused?.value).toBe("");
    expect(filledWith(cdp, SECRET)).toBe(false);
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker())).rejects.toMatchObject({ code: "takeover_active" });
    // The caller's standing is proved again right before the write.
    await expect(manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(), "human", () => { throw Object.assign(new Error("revoked"), { code: "standing_revoked" }); }))
      .rejects.toMatchObject({ code: "standing_revoked" });
    expect(filledWith(cdp, SECRET)).toBe(false);
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker(), "human");
    expect(cdp.page.focused?.value).toBe(SECRET);
    manager.closeAll();
  });
});

describe("everything an agent gets back is masked", () => {
  const runsOf = (secret: string) => Array.from({ length: secret.length - 3 }, (_, i) => secret.slice(i, i + 4));

  test("every agent-facing result and error masks any 4-character run of a remembered secret, url and origin included", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker());
    const typed = "zq7wx9ab";
    manager.setTakeover(session.id, true);
    await manager.humanInput(session.id, { kind: "text", text: typed, secure: true });
    manager.setTakeover(session.id, false);
    // The page reflects runs of both in its address, origin and title.
    cdp.setUrl(`https://${typed}.apple.com/?q=${SECRET.slice(0, 12)}`);
    cdp.setTitle(`Welcome ${SECRET.slice(1)}`);
    const responses: Record<string, unknown> = {};
    const settle = async (name: string, call: () => unknown) => {
      try { responses[name] = await call(); } catch (err) { responses[name] = { error: (err as Error & { code?: string }).code, message: (err as Error).message, stack: (err as Error).stack }; }
    };
    await settle("openSession (existing)", () => manager.openSession({ profile: "work" }));
    await settle("snapshot", () => manager.snapshot(session.id));
    await settle("actBatch", () => manager.actBatch(session.id, [{ op: "wait", ms: 0 }]));
    await settle("verifiedOrigin", () => manager.verifiedOrigin(session.id));
    await settle("listProfiles", () => manager.listProfiles());
    await settle("fillCredential (result)", () => manager.fillCredential(session.id, "itemapple12345", "password", mockBroker()));
    await settle("fillCredential (origin_mismatch)", () => manager.fillCredential(session.id, "itemstripe1234", "password", mockBroker()));
    await settle("fillCredential (field_mismatch)", () => manager.fillCredential(session.id, "itemapple12345", "username", mockBroker()));
    await settle("frame", () => manager.frame(session.id));
    await settle("openSession (navigate)", () => manager.openSession({ profile: "work", url: `https://${typed}.apple.com/again` }));
    expect(Object.keys(responses)).toHaveLength(10);
    expect(responses["frame"]).toMatchObject({ error: "not_allowed" });
    expect(responses["fillCredential (origin_mismatch)"]).toMatchObject({ error: "origin_mismatch", message: "••••••" });
    expect(responses["snapshot"]).toMatchObject({ session: { url: "••••••", origin: "••••••", title: "••••••" } });
    const text = JSON.stringify(responses);
    expect(text).toContain("Sign In"); // ordinary text still comes through
    for (const run of [...runsOf(SECRET), ...runsOf(typed)]) expect(text, run).not.toContain(run);
    // A person's own views are unmasked: the phone shows the real address.
    expect(manager.listProfiles("human").find(p => p.id === "work")?.activeSession?.url).toBe(`https://${typed}.apple.com/again`);
    manager.closeAll();
  });

  test("partial read-back: halves, all but the first or last character, embedded runs, a secret split across two nodes", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker());
    const half = Math.floor(SECRET.length / 2);
    const shown = [SECRET.slice(0, half), SECRET.slice(half), SECRET.slice(0, -1), SECRET.slice(1), `see ${SECRET.slice(5, 9)} here`, `${"y".repeat(138)}${SECRET.slice(0, 6)}`];
    cdp.page.extraNodes = shown.map((value, i) => ({ ignored: false, role: { value: "textbox" }, name: { value: i % 2 ? value : "Field" }, value: { value }, backendDOMNodeId: 200 + i, properties: [] }));
    const snap = await manager.snapshot(session.id);
    expect(snap.nodes.slice(3).map(n => n.value)).toEqual(shown.map(() => "••••••"));
    expect(snap.nodes.slice(3).filter((_, i) => i % 2).map(n => n.name)).toEqual(["••••••", "••••••", "••••••"]);
    const text = JSON.stringify(snap);
    for (const run of runsOf(SECRET)) expect(text, run).not.toContain(run);
    manager.closeAll();
  });

  test("the element a secret went into is masked by identity, name and value, even empty or showing something else", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    cdp.page.focused = element("INPUT", { type: "tel", autocomplete: "one-time-code", node: 130 });
    await manager.fillCredential(session.id, "itemapple12345", "otp", mockBroker());
    cdp.page.extraNodes = [
      { ignored: false, role: { value: "textbox" }, name: { value: "Code from your phone" }, value: { value: "" }, backendDOMNodeId: 130, properties: [] },
      { ignored: false, role: { value: "textbox" }, name: { value: "Nickname" }, value: { value: "" }, backendDOMNodeId: 131, properties: [] },
    ];
    let snap = await manager.snapshot(session.id);
    expect(snap.nodes.slice(3).map(n => [n.name, n.value])).toEqual([["••••••", "••••••"], ["Nickname", ""]]);
    cdp.page.extraNodes[0] = { ...cdp.page.extraNodes[0]!, value: { value: "something else entirely" } };
    snap = await manager.snapshot(session.id);
    expect(snap.nodes[3]).toMatchObject({ name: "••••••", value: "••••••" });
    manager.closeAll();
  });

  test("the fill runs in a fresh isolated world named by its unique context id, never a reusable numeric id", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await manager.fillCredential(session.id, "itemapple12345", "password", mockBroker());
    const fills = cdp.calls.filter(c => c.method === "Runtime.callFunctionOn");
    expect(fills).toHaveLength(2);
    for (const one of fills) {
      expect(one.params["uniqueContextId"]).toBe("unique-1");
      expect("executionContextId" in one.params).toBe(false);
    }
    // A transport that can't report contexts can't fill: refused before 1Password is read.
    let reads = 0;
    const blind = mockCdp();
    const blindHome = mkdtempSync(join(tmpdir(), "toolroll-browser-"));
    dirs.push(blindHome);
    const blindManager = new BrowserControlManager({ home: () => blindHome, launchSession: async () => ({ transport: { send: (method, params) => blind.transport.send(method, params), close() {} }, closeProcess: () => {} }) });
    const other = await blindManager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await expect(blindManager.fillCredential(other.id, "itemapple12345", "password", mockBroker(() => { reads += 1; }))).rejects.toMatchObject({ code: "unavailable" });
    expect(reads).toBe(0);
    blindManager.closeAll();
    manager.closeAll();
  });
});

describe("remote takeover lock", () => {
  test("a person's input is refused until they take over; agents are refused while they have it, even mid-batch", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    for (const input of [{ kind: "tap", x: 0.5, y: 0.5 }, { kind: "text", text: "hi" }, { kind: "navigate", url: "https://example.com" }, { kind: "reload" }] as const) {
      await expect(manager.humanInput(session.id, input)).rejects.toMatchObject({ code: "takeover_required" });
    }
    await expect(manager.openSession({ profile: "work", url: "https://example.com" }, "human")).rejects.toMatchObject({ code: "takeover_required" });
    expect(cdp.calls.filter(c => c.method.startsWith("Input.") || c.method === "Page.navigate" || c.method === "Page.reload")).toEqual([]);

    manager.setTakeover(session.id, true);
    await expect(manager.snapshot(session.id)).rejects.toMatchObject({ code: "takeover_active" });
    await expect(manager.openSession({ profile: "work", url: "https://example.com" })).rejects.toMatchObject({ code: "takeover_active" });
    await manager.humanInput(session.id, { kind: "tap", x: 0.5, y: 0.5 });
    manager.setTakeover(session.id, false);

    // Taken over between two steps of one batch: the rest doesn't run.
    cdp.page.onCall = method => { if (method === "Input.dispatchMouseEvent") manager.setTakeover(session.id, true); };
    await expect(manager.actBatch(session.id, [{ op: "click", x: 1, y: 1 }, { op: "type", text: "after takeover" }])).rejects.toMatchObject({ code: "takeover_active" });
    expect(filledWith(cdp, "after takeover")).toBe(false);
    manager.closeAll();
  });

  test("an action already waiting on the page when a person takes over sends no input, and a snapshot read then returns nothing", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    await manager.snapshot(session.id);
    cdp.page.onCall = method => { if (method === "DOM.getBoxModel") manager.setTakeover(session.id, true); };
    await expect(manager.actBatch(session.id, [{ op: "type", ref: "e1", text: "injected" }])).rejects.toMatchObject({ code: "takeover_active" });
    expect(cdp.calls.filter(c => c.method.startsWith("Input."))).toEqual([]);
    manager.setTakeover(session.id, false);
    cdp.page.onCall = method => { if (method === "Accessibility.getFullAXTree") manager.setTakeover(session.id, true); };
    await expect(manager.snapshot(session.id)).rejects.toMatchObject({ code: "takeover_active" });
    manager.closeAll();
  });

  test("masking covers the page's URL and title, filled usernames, and every secret however many came after", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    const user = element("INPUT", { type: "email" });
    cdp.page.focused = user;
    await manager.fillCredential(session.id, "itemapple12345", "username", mockBroker());
    manager.setTakeover(session.id, true);
    await manager.humanInput(session.id, { kind: "text", text: "first-secure-text", secure: true });
    for (let i = 0; i < 40; i += 1) await manager.humanInput(session.id, { kind: "text", text: `later-secure-${i}`, secure: true });
    await manager.humanInput(session.id, { kind: "navigate", url: "https://developer.apple.com/search?q=first-secure-text" });
    manager.setTakeover(session.id, false);
    cdp.page.extraNodes = [{ ignored: false, role: { value: "textbox" }, name: { value: "Notes" }, value: { value: "first-secure-text" }, backendDOMNodeId: 120, properties: [] }];
    const snap = await manager.snapshot(session.id);
    expect(snap.session).toMatchObject({ url: "••••••", title: "••••••", origin: "https://developer.apple.com" });
    expect(snap.nodes[0]?.value).toBe("••••••"); // the filled username
    expect(snap.nodes[3]?.value).toBe("••••••");
    const acted = await manager.actBatch(session.id, [{ op: "wait", ms: 0 }]);
    expect(JSON.stringify([snap, acted])).not.toMatch(/first-secure-text|alex@example\.com/);
    manager.closeAll();
  });

  test("text a person types securely stays masked in later agent snapshots; ordinary text doesn't", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    manager.setTakeover(session.id, true);
    await manager.humanInput(session.id, { kind: "text", text: "my-recovery-answer", secure: true });
    await manager.humanInput(session.id, { kind: "text", text: "plain search words" });
    manager.setTakeover(session.id, false);
    cdp.page.extraNodes = [
      { ignored: false, role: { value: "textbox" }, name: { value: "Security answer" }, value: { value: "my-recovery-answer" }, backendDOMNodeId: 110, properties: [] },
      { ignored: false, role: { value: "searchbox" }, name: { value: "Search" }, value: { value: "plain search words" }, backendDOMNodeId: 111, properties: [] },
    ];
    const snap = await manager.snapshot(session.id);
    expect(JSON.stringify(snap)).not.toContain("my-recovery-answer");
    expect(snap.nodes.slice(3).map(n => n.value)).toEqual(["••••••", "plain search words"]);
    manager.closeAll();
  });
});

/** A stand-in browser that records its pid, arguments and environment (per profile) and answers CDP on fds 3 (in)
 * and 4 (out). `stubborn` ignores SIGTERM and holds a connection to `<dir>/w.sock` open for its life, so its exit is an
 * event the test can wait on. */
function fakeChrome(dir: string, stubborn = false): string {
  const bin = join(dir, stubborn ? "stubborn-chrome" : "fake-chrome");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
${stubborn ? `process.on("SIGTERM", () => {}); require("node:net").connect(${JSON.stringify(join(dir, "w.sock"))}).write(String(process.pid));` : ""}
const profile = process.argv.find(a => a.startsWith("--user-data-dir=")).split("/").pop();
fs.writeFileSync(${JSON.stringify(dir)} + "/launch-" + profile + ".json", JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: Object.keys(process.env) }));
const out = fs.createWriteStream(null, { fd: 4 });
let buf = "";
fs.createReadStream(null, { fd: 3 }).on("data", chunk => {
  buf += chunk.toString("utf8");
  for (let end = buf.indexOf("\\0"); end !== -1; end = buf.indexOf("\\0")) {
    const msg = JSON.parse(buf.slice(0, end)); buf = buf.slice(end + 1);
    const result = msg.method === "Target.getTargets" ? { targetInfos: [{ type: "page", targetId: "T1" }] }
      : msg.method === "Target.attachToTarget" ? { sessionId: "S1" }
      : msg.method === "Page.getNavigationHistory" ? { currentIndex: 0, entries: [{ id: 1, url: "about:blank", title: "", session: msg.sessionId }] } : {};
    if (!msg.method.startsWith("Target.") && msg.sessionId !== "S1") { out.write(JSON.stringify({ id: msg.id, error: { message: "no session" } }) + "\\0"); continue; }
    out.write(JSON.stringify({ id: msg.id, result }) + "\\0");
  }
});
`);
  chmodSync(bin, 0o755);
  return bin;
}
const launchOf = (dir: string, profile: string) => JSON.parse(readFileSync(join(dir, `launch-${profile}.json`), "utf8")) as { pid: number; args: string[]; env: string[] };
/** Each stubborn stand-in's exit, by pid: its connection to `<dir>/w.sock` closing. */
async function exits(dir: string): Promise<{ exited: (pid: number) => Promise<void>; close: () => void }> {
  const waits = new Map<number, Promise<void>>();
  const sockets: Socket[] = [];
  const pending = new Map<number, () => void>();
  const server = createServer(socket => {
    sockets.push(socket);
    socket.once("data", chunk => {
      const pid = Number(chunk.toString());
      if (!waits.has(pid)) waits.set(pid, new Promise(r => pending.set(pid, r)));
      socket.once("close", () => pending.get(pid)?.());
    });
  });
  await new Promise<void>(r => server.listen(join(dir, "w.sock"), r));
  return {
    exited: pid => waits.get(pid) ?? (waits.set(pid, new Promise(r => pending.set(pid, r))), waits.get(pid)!),
    close: () => { for (const one of sockets) one.destroy(); server.close(); },
  };
}

describe("Chrome launch", () => {
  test("drives Chrome over its own pipe: no debugging port, an isolated 0700 profile under Toolroll's folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-launch-"));
    dirs.push(dir);
    const manager = new BrowserControlManager({ home: () => dir, browserPath: () => fakeChrome(dir) });
    vi.stubEnv("OP_SESSION_test", "op-session-token");
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    const session = await manager.openSession({ profile: "work" }).finally(() => vi.unstubAllEnvs());
    expect(session).toMatchObject({ id: "br-work", url: "about:blank" });
    const { args, env } = launchOf(dir, "work");
    expect(env.filter(name => /^(OP_|SLACK_)/.test(name))).toEqual([]);
    const profileDir = join(dir, ".local", "share", "toolroll", "browser-profiles", "work");
    // The test home has no login keychain, even for a named profile.
    expect(args).toContain("--use-mock-keychain");
    expect(args).toContain("--password-store=basic");
    expect(args).toContain("--remote-debugging-pipe");
    expect(args).toContain(`--user-data-dir=${profileDir}`);
    expect(args.filter(a => /remote-debugging-(port|address)|profile-directory/.test(a))).toEqual([]);
    expect(args.filter(a => a.startsWith("--user-data-dir="))).toHaveLength(1);
    expect(statSync(profileDir).mode & 0o777).toBe(0o700);
    // An agent's fence denies the profiles (their signed-in sessions) like any other browser's.
    for (const platform of ["darwin", "linux"] as const) {
      expect(protectedStorageNames(dir, {}, platform)).toContain(join(realpathSync(dir), ".local", "share", "toolroll", "browser-profiles"));
    }
    manager.closeAll();
  });

  test("a browser that ignores SIGTERM is killed by its own pid after the grace; one that dies takes its session with it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-kill-"));
    dirs.push(dir);
    const watch = await exits(dir);
    let updated = () => {};
    const manager = new BrowserControlManager({ home: () => dir, browserPath: () => fakeChrome(dir, true), killGraceMs: 200, onUpdated: () => updated() });
    const work = await manager.openSession({ profile: "work" });
    await manager.openSession({ profile: "personal" });
    const workPid = launchOf(dir, "work").pid, personalPid = launchOf(dir, "personal").pid;
    strays.push(workPid, personalPid);
    const closedAt = Date.now();
    expect(manager.closeSession(work.id)).toBe(true);
    await watch.exited(workPid); // a test timeout here means SIGTERM alone was left to stop it
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(150); // it outlived SIGTERM: the deadline's SIGKILL ended it
    // The other browser dies on its own: its session is unregistered.
    await new Promise<void>(resolve => {
      updated = () => { if (manager.listProfiles().every(p => p.activeSession === null)) resolve(); };
      process.kill(personalPid, "SIGKILL");
    });
    await expect(manager.snapshot("br-personal")).rejects.toMatchObject({ code: "not_found" });
    manager.closeAll();
    watch.close();
  });

  test("a mock transport's failure unregisters its session too", async () => {
    const cdp = mockCdp();
    const manager = managerWith(cdp);
    const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    cdp.crash();
    await expect(manager.snapshot(session.id)).rejects.toMatchObject({ code: "not_found" });
    manager.closeAll();
  });
});

describe("companion browser.v1 over Noise E2EE wire", () => {
  // The shared browser is instance-wide (any project's sites and their 1Password sign-ins): an approver limited to some
  // projects is refused every browser RPC from its phone, as the web refuses it (route-table.ts SHARED_BROWSER).
  test("password input without a secure flag cannot ride a phone session", async () => {
    const store = openStore(":memory:"), now = new Date("2026-12-28T00:00:00Z");
    stores.push(store);
    expect(addApprover(store, "owner", now).ok).toBe(true);
    loadOrCreateCompanionHostKeys(store.handle, now);
    const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
    const phone = { kind: "paired-device" as const, workspaceId, recoveryGeneration, deviceId: "browser", accountName: "owner", requestFromThisComputer: false as const };
    savePendingDevice(store.handle, { ...phone, deviceName: "phone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
      devicePsk: Buffer.alloc(32, 3), accountGeneration: store.accountOf("owner")!.generation, createdAt: now.toISOString() });
    expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
    const runtime = { store, managedRepos: () => [], visible: () => true, clock: () => now };
    const actions = createCompanionActions({ runtime: runtime as unknown as CompanionReadRuntime, workspaceLabel: () => "Shop" });
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(workspaceId, "owner");
    await enrollAndUnlock(actions, phone, key, handle, { unlock: false });
    const { challenge } = await actions.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(phone, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle) });
    const cdp = mockCdp("https://developer.apple.com/account"), manager = managerWith(cdp);
    const browser = createCompanionBrowser({ runtime, manager, credentials: mockBroker() });
    const s = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    manager.setTakeover(s.id, true, null);
    await expect(browser.call(phone, "browser.input", { session: s.id, kind: "text", text: "private", secure: false }))
      .rejects.toMatchObject({ code: "passkey_step_up_required" });
    expect(filledWith(cdp, "private")).toBe(false);
    browser.closeAll();
  });

  test("a project-limited approver's phone is refused every shared-browser RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toolroll-browser-wire-limited-"));
    dirs.push(dir);
    const store = openStore(join(dir, "toolroll.db"));
    stores.push(store);
    const owner = addApprover(store, "owner", new Date());
    if (!owner.ok) throw new Error("approver");
    if (!addApprover(store, "sam", new Date(), { name: "owner", token: owner.token }).ok) throw new Error("second approver");
    expect(store.setAccountProjects("sam", ["/repo/a"], "owner", new Date())).toEqual({ ok: true });
    const cdp = mockCdp("https://developer.apple.com/account");
    const manager = new BrowserControlManager({ home: () => dir, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
    await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
    const browser = createCompanionBrowser({
      runtime: { store, managedRepos: () => ["/repo/a"], visible: () => true, clock: () => new Date("2026-11-30T10:00:00Z") },
      manager,
      credentials: mockBroker(),
    });
    const engine = new CompanionDaemonEngine({
      store,
      paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
      handlers: { deviceHello: p => ({ deviceId: p.deviceId }), workRows: () => ({}), taskSteps: () => ({}), taskDiff: () => ({}), taskApprovalRead: () => ({}), runWindowRead: () => ({}) },
      browser,
    });
    const started = engine.startPairing("sam", "sam:s", store.accountOf("sam")!.generation);
    if (!started.ok) throw new Error(started.error);
    const pairing = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
    await pairing.ready();
    await engine.confirmPairing(started.qr.pairSessionId, "sam:s");
    const outcome = await pairing.answer(1);
    if (!outcome || !outcome.ok) throw new Error("pair failed");
    const phone = pairing.paired(outcome.result);
    await pairing.done(phone.deviceId);
    await pairing.answer(3);
    const session = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await session.call("device.hello");

    for (const [method, params] of [
      ["browser.profiles", {}], ["browser.open", { profile: "work" }], ["browser.frame", { session: "br-work" }],
      ["browser.takeover", { session: "br-work", active: true }], ["browser.credentials", { session: "br-work" }],
      ["browser.credential.fill", { session: "br-work", itemId: "itemapple12345", field: "password" }],
    ] as const) {
      const refused = await session.call(method, params);
      expect(refused, method).toMatchObject({ ok: false, code: "not_approver" });
      expect(JSON.stringify(refused)).not.toContain("s3cr3t");
    }
    engine.handleRelayDisconnected();
    browser.closeAll();
  });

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
    const hello = await session.call("device.hello", { features: ["passkey.act.v1"] });
    expect(hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining([BROWSER_FEATURE]) } });

    const profiles = await session.call("browser.profiles");
    expect(profiles).toMatchObject({ ok: true, result: { onePasswordAvailable: true } });

    // An address changes what the browser shows, so it waits for the unlock and opens nothing before it.
    const address = { profile: "work", url: "https://developer.apple.com/account" };
    expect(await session.call("browser.open", address)).toMatchObject({ ok: false, code: "phone_session_required" });
    expect((await session.call("browser.profiles") as { result: { profiles: { active?: boolean }[] } }).result.profiles.some(profile => profile.active)).toBe(false);

    const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
    const principal = { kind: "paired-device" as const, workspaceId, recoveryGeneration, deviceId: phone.deviceId, accountName: "owner", requestFromThisComputer: false as const };
    const runtime = { store, managedRepos: () => [], visible: () => true, clock: () => new Date("2026-11-30T10:00:00Z") };
    const actions = createCompanionActions({ runtime: runtime as unknown as CompanionReadRuntime, workspaceLabel: () => "Shop" });
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(workspaceId, "owner");
    await enrollAndUnlock(actions, principal, key, handle, { unlock: false });
    const { challenge } = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(principal, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle) });
    const opened = await session.call("browser.open", address);
    // Before taking over, the phone's input is refused.
    expect(await session.call("browser.input", { session: "br-work", kind: "tap", x: 0.5, y: 0.5 })).toMatchObject({ ok: false, code: "takeover_required" });
    expect(await session.call("browser.credential.fill", { session: "br-work", itemId: "itemapple12345", field: "password" })).toMatchObject({ ok: false, code: "takeover_required" });
    expect(opened).toMatchObject({ ok: true, result: { session: { id: "br-work", origin: "https://developer.apple.com" } } });

    const frame = await session.call("browser.frame", { session: "br-work" });
    expect(frame).toMatchObject({ ok: true, result: { frame: { mime: "image/jpeg", origin: "https://developer.apple.com" } } });

    const taken = await session.call("browser.takeover", { session: "br-work", active: true });
    expect(taken).toMatchObject({ ok: true, result: { session: { takeover: true } } });

    const proved = async (method: string, params: Record<string, unknown>) => {
      const salt = "s".repeat(32), digest = phoneSecretDigest(salt, method, params);
      const { challenge } = await actions.approvalChallenge(principal, { verb: "policy", action: "secret", digest }) as { challenge: string };
      const secretProof = JSON.stringify({ salt, challenge, assertion: assertionPayload(key, challenge, handle) });
      return session.call(method, { ...params, secretProof });
    };
    expect(await session.call("browser.input", { session: "br-work", kind: "text", text: "private", secure: false })).toMatchObject({ ok: false, code: "phone_live_required" });
    const tapped = await session.call("browser.input", { session: "br-work", kind: "tap", x: 0.5, y: 0.5 });
    expect(tapped).toMatchObject({ ok: true });
    const typed = await proved("browser.input", { session: "br-work", kind: "text", text: "phone-typed-secret-42", secure: true });
    expect(typed).toMatchObject({ ok: true });
    expect(JSON.stringify(typed)).not.toContain("phone-typed-secret-42");

    const creds = await proved("browser.credentials", { session: "br-work" });
    expect(creds).toMatchObject({ ok: true, result: { origin: "https://developer.apple.com", available: true, items: [expect.objectContaining({ id: "itemapple12345", title: "Apple Developer" })] } });
    expect(JSON.stringify(creds)).not.toContain("s3cr3t");

    const filled = await proved("browser.credential.fill", { session: "br-work", itemId: "itemapple12345", field: "password" });
    expect(filled).toEqual({ ok: true, result: { ok: true, filled: "password", origin: "https://developer.apple.com" } });
    expect(JSON.stringify(filled)).not.toContain("s3cr3t");

    const wrongOrigin = await proved("browser.credential.fill", { session: "br-work", itemId: "itemstripe1234", field: "password" });
    expect(wrongOrigin).toMatchObject({ ok: false, code: "origin_mismatch" });

    // Neither the 1Password secret nor the phone's secure text reaches the ledger or anything else on disk.
    const onDisk = ["toolroll.db", "toolroll.db-wal"].map(f => join(dir, f)).filter(f => existsSync(f)).map(f => readFileSync(f).toString("latin1")).join("");
    expect(onDisk).toContain("1Password credential filled in remote browser");
    expect(onDisk).not.toContain("s3cr3t");
    expect(onDisk).not.toContain("phone-typed-secret-42");

    engine.handleRelayDisconnected();
    browser.closeAll();
  });
});
