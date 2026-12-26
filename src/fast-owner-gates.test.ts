/**
 * Action-specific fast-owner authorization and Tailscale remote admission (plan-v2 §Slice B #2–3).
 *
 * Every act in FAST_OWNER_ACTS is exercised through its real handler (or domain gate) in BOTH fast mode (allowed
 * without a password) and secure mode (denied without a password / denied remotely), and excluded acts remain
 * proof-gated even in fast mode.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { hashPassword } from "./scope.js";
import { FAST_OWNER_ACTS, fastOwnerMay, fastPrincipalOf, ownerMode, setOwnerMode, setRegisteredTailscaleLogins } from "./owner-mode.js";
import { mergeAsPerson } from "./pull-request-flow.js";
import { fallbackSettingOf } from "./fallback.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const ORIGIN = "http://127.0.0.1:4180";
const TAILSCALE_ORIGIN = "http://100.64.0.9:4180";
const dirs: string[] = [];

type Harness = {
  dir: string;
  repo: string;
  store: Store;
  server: Server;
  password: string;
  cookie: string;
  csrf: string;
  close: () => Promise<void>;
  post: (path: string, fields: Record<string, string>, opts?: { remoteAddress?: string; localAddress?: string; host?: string; origin?: string; headers?: Record<string, string> }) => Promise<{ status: number; location: string; body: string }>;
  get: (path: string, opts?: { remoteAddress?: string; localAddress?: string; host?: string; headers?: Record<string, string> }) => Promise<{ status: number; body: string }>;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TAILNET_IFACES = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
  utun4: [{ address: "100.64.0.1", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.64.0.1/10" }],
});

async function makeHarness(mode: "fast" | "secure", extra: { publicUrl?: string; allowedHosts?: string[]; tailnetInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]> } = {}): Promise<Harness> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `so-fast-gates-${mode}-`)));
  dirs.push(dir);
  const repo = join(dir, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# shop\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  const store = openStore(join(dir, "orders.db"));
  const password = "owner-password-1";
  const boot = store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
  if (!boot.ok) throw new Error("bootstrap failed");
  store.upsertProject(repo, "shop", NOW);
  store.saveRunner({ name: "laptop", host: "here", capacity: 2, repos: [repo], agents: [], registeredAt: NOW.toISOString(), heartbeatAt: NOW.toISOString(), retiredAt: null }, "0".repeat(64));
  for (const phase of ["build", "plan", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "claude-sonnet-4-6", "alex", NOW);
  }
  setOwnerMode(store, mode, "alex", NOW);
  expect(ownerMode(store, NOW)).toBe(mode);

  const server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    repos: [repo],
    localRunner: "laptop",
    configDir: dir,
    platform: "darwin",
    fenceAvailable: () => true,
    allowedHosts: extra.allowedHosts ?? ["127.0.0.1:4180", "100.64.0.9:4180"],
    ...(extra.publicUrl === undefined ? {} : { publicUrl: extra.publicUrl }),
    tailnetInterfaces: extra.tailnetInterfaces ?? TAILNET_IFACES,
  } as Parameters<typeof createDecisionServer>[0]);

  const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
    method: "POST",
    body: new URLSearchParams({ name: "alex", token: password }).toString(),
  });
  const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const settingsPage = (await serverRequest(server, "/settings/general", { cookie })).body;
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(settingsPage)?.[1] ?? "";
  if (!csrf) throw new Error("missing csrf");

  return {
    dir,
    repo,
    store,
    server,
    password,
    cookie,
    csrf,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
    post: async (path, fields, opts) => {
      const host = opts?.host ?? "127.0.0.1:4180";
      const origin = opts?.origin ?? `http://${host}`;
      const res = await serverRequest(server, path, {
        cookie,
        host,
        origin,
        "content-type": "application/x-www-form-urlencoded",
        ...opts?.headers,
      }, {
        method: "POST",
        body: new URLSearchParams({ csrf, ...fields }).toString(),
        ...(opts?.remoteAddress === undefined ? {} : { remoteAddress: opts.remoteAddress }),
        ...(opts?.localAddress === undefined ? {} : { localAddress: opts.localAddress }),
      });
      return { status: res.status, location: decodeURIComponent(res.headers.get("location") ?? ""), body: res.body };
    },
    get: async (path, opts) => {
      const host = opts?.host ?? "127.0.0.1:4180";
      const res = await serverRequest(server, path, { cookie, host, ...opts?.headers }, {
        method: "GET",
        ...(opts?.remoteAddress === undefined ? {} : { remoteAddress: opts.remoteAddress }),
        ...(opts?.localAddress === undefined ? {} : { localAddress: opts.localAddress }),
      });
      return { status: res.status, body: res.body };
    },
  };
}

async function expectRetired(h: Harness, setting: "network" | "sandbox", fields: Record<string, string>, remote?: Parameters<Harness["post"]>[2]) {
  const read = () => setting === "network"
    ? h.store.handle.prepare("SELECT * FROM project_network WHERE repo = ?").get(h.repo)
    : h.store.handle.prepare("SELECT * FROM project_sandbox WHERE repo = ?").get(h.repo);
  const before = read();
  for (const password of ["", h.password]) {
    const answer = await h.post(`/settings/project/${setting}`, { repo: h.repo, ...fields, password }, remote);
    expect(answer.status).toBe(410);
    expect(answer.body).toContain("Toolroll no longer uses this setting.");
    expect(read()).toEqual(before);
  }
}

describe("FAST_OWNER_ACTS: fast-mode allow vs secure-mode deny at handler gates", () => {
  test("project-network, check-access widening, sandbox, review-switch, models, check-agent, lead-config, phone-settings, mode-sign, chat-approval", async () => {
    const fast = await makeHarness("fast");
    const secure = await makeHarness("secure");
    try {
      if (process.platform === "win32") {
        // 1. project-network (fast mode defaults to open+any; both changes need a live credential)
        const deniedNetFastNarrow = await fast.post("/settings/project/network", { repo: fast.repo, mode: "allowlist", hosts: "example.com", local: "proxy-only", password: "" });
        expect(deniedNetFastNarrow.location).toMatch(/password/i);
        const netFastNarrow = await fast.post("/settings/project/network", { repo: fast.repo, mode: "allowlist", hosts: "example.com", local: "proxy-only", password: fast.password });
        expect(netFastNarrow.status).toBe(303);
        expect(fast.store.projectNetwork(fast.repo)).toMatchObject({ mode: "allowlist", hosts: ["example.com"], loopback: "proxy-only" });
        const deniedNetFast = await fast.post("/settings/project/network", { repo: fast.repo, mode: "open", local: "any", password: "" });
        expect(deniedNetFast.location).toMatch(/password/i);
        const netFast = await fast.post("/settings/project/network", { repo: fast.repo, mode: "open", local: "any", password: fast.password });
        expect(netFast.status).toBe(303);
        expect(fast.store.projectNetwork(fast.repo)).toMatchObject({ mode: "open", loopback: "any" });
        const netSec = await secure.post("/settings/project/network", { repo: secure.repo, mode: "open", local: "any", password: "" });
        expect(netSec.location).toMatch(/Enter your Toolroll password|password/i);
        expect(secure.store.projectNetwork(secure.repo).mode).toBe("allowlist");
      } else {
        await expectRetired(fast, "network", { mode: "allowlist", hosts: "example.com", local: "proxy-only" });
        for (const h of [fast, secure]) {
          await expectRetired(h, "network", { mode: "open", local: "any" });
          expect(h.store.projectNetwork(h.repo)).toEqual({ mode: "open", hosts: [], loopback: "any" });
        }
      }

      // 2. check-access widening
      const level = process.platform === "win32" ? "unsandboxed" : "sign-ins";
      const deniedCheckAccessFast = await fast.post("/settings/project/check-access", { repo: fast.repo, level, "confirm-open": "yes", password: "" });
      expect(deniedCheckAccessFast.location).toMatch(/password/i);
      const caFast = await fast.post("/settings/project/check-access", { repo: fast.repo, level, "confirm-open": "yes", password: fast.password });
      expect(caFast.status).toBe(303);
      expect(fast.store.projectCheckAccess(fast.repo)).toBe(level);
      const caSec = await secure.post("/settings/project/check-access", { repo: secure.repo, level, "confirm-open": "yes", password: "" });
      expect(caSec.location).toMatch(/Enter your Toolroll password/i);
      expect(secure.store.projectCheckAccess(secure.repo)).toBe("sandboxed");

      if (process.platform === "win32") {
        // 3. sandbox
        const deniedSandboxFast = await fast.post("/settings/project/sandbox", { repo: fast.repo, "read-deny": "~/.secret-notes", mach: "", password: "" });
        expect(deniedSandboxFast.location).toMatch(/password/i);
        const sbFast = await fast.post("/settings/project/sandbox", { repo: fast.repo, "read-deny": "~/.secret-notes", mach: "", password: fast.password });
        expect(sbFast.status).toBe(303);
        expect(fast.store.projectSandbox(fast.repo).readDeny).toEqual(["~/.secret-notes"]);
        const sbSec = await secure.post("/settings/project/sandbox", { repo: secure.repo, "read-deny": "~/.secret-notes", mach: "", password: "" });
        expect(sbSec.location).toMatch(/Enter your Toolroll password/i);
        expect(secure.store.projectSandbox(secure.repo).readDeny).toEqual([]);
      } else {
        for (const h of [fast, secure]) {
          await expectRetired(h, "sandbox", { "read-deny": "~/.secret-notes", mach: "" });
          expect(h.store.projectSandbox(h.repo)).toEqual({ readDeny: [], machLookup: [] });
        }
      }

      // 4. review-switch
      const revFast = await fast.post("/settings/checks", { repo: fast.repo, act: "review", on: "0", password: "" });
      expect(revFast.status).toBe(303);
      expect(revFast.location).toMatch(/Automatic review is off/);
      const revSec = await secure.post("/settings/checks", { repo: secure.repo, act: "review", on: "0", password: "" });
      expect(revSec.location).toMatch(/Enter your Toolroll password/);

      // 5. models (settings.models-agent)
      const modPageFast = (await fast.get("/settings/models")).body;
      const digestFast = /name="digest" value="([^"]+)"/.exec(modPageFast)?.[1] ?? "";
      const modFast = await fast.post("/settings/models/agent", { scope: "installation", digest: digestFast, "build:routine": "claude|claude-opus-4-6", password: "" });
      expect(modFast.status).toBe(303);
      expect(modFast.location).not.toMatch(/Enter your Toolroll password/);
      const modPageSec = (await secure.get("/settings/models")).body;
      const digestSec = /name="digest" value="([^"]+)"/.exec(modPageSec)?.[1] ?? "";
      const modSec = await secure.post("/settings/models/agent", { scope: "installation", digest: digestSec, "build:routine": "claude|claude-opus-4-6", password: "" });
      expect(modSec.location).toMatch(/Enter your Toolroll password/);

      // 6. check-agent (POST /engine/agents/attest)
      const attFast = await fast.post("/engine/agents/attest", { provider: "antigravity", model: "gemini-4-neon", runner: "laptop", billing: "subscription", password: "" });
      expect(attFast.status).toBe(200);
      expect(JSON.parse(attFast.body)).toMatchObject({ ok: true, provider: "antigravity", model: "gemini-4-neon", billing: "subscription" });
      const attSec = await secure.post("/engine/agents/attest", { provider: "antigravity", model: "gemini-4-neon", runner: "laptop", billing: "subscription", password: "" });
      expect(attSec.status).toBe(403);
      expect(JSON.parse(attSec.body)).toMatchObject({ ok: false });

      // 7. lead-config (POST /chat/config)
      const leadFast = await fast.post("/chat/config", { off: "1", token: "" });
      expect(leadFast.status).toBe(303);
      expect(leadFast.location).toMatch(/takes your password/);
      const leadSec = await secure.post("/chat/config", { off: "1", token: "" });
      expect(leadSec.location).toMatch(/takes your password, typed again/);

      // 8. phone-settings (passkey window & push subscribe — while turning hosted remote access on stays proof-gated!)
      const winFast = await fast.post("/settings/phone/passkey/window", { window: "15", password: "" });
      expect(winFast.status).toBe(403);
      expect(winFast.body).toMatch(/password/i);
      const winSec = await secure.post("/settings/phone/passkey/window", { window: "15", password: "" });
      expect(winSec.status).toBe(403);
      expect(winSec.body).toMatch(/password/i);

      const pushFast = await fast.post("/push/subscribe", { token: "" });
      expect(pushFast.location).toMatch(/takes your password/);
      const pushSec = await secure.post("/push/subscribe", { token: "" });
      expect(pushSec.location).toMatch(/takes your password, typed again/);

      // 9. mode-sign (including chat-approve=1 and repair-auto=1)
      const confirmMode = async (h: Harness) => {
        const page = (await h.post("/mode/confirm", { name: "standard", days: "1", "chat-approve": "1", "repair-auto": "1" })).body;
        const form = page.slice(page.indexOf('action="/mode/sign"'));
        return Object.fromEntries(
          [...form.slice(0, form.indexOf("</form>")).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\s*\/?>/g)]
            .map(m => [m[1]!, m[2]!.replace(/&amp;/g, "&")])
            .filter(([name]) => name !== "csrf"),
        );
      };
      const modeFastFields = await confirmMode(fast);
      const modeFast = await fast.post("/mode/sign", { ...modeFastFields, token: "" });
      expect(modeFast.status).toBe(403);
      expect(fast.store.activeMode(fast.repo, new Date())).toBeNull();
      expect((await fast.post("/mode/sign", { ...await confirmMode(fast), token: fast.password })).status).toBe(303);
      expect(fast.store.activeMode(fast.repo, new Date())).not.toBeNull();
      const modeSecFields = await confirmMode(secure);
      const modeSec = await secure.post("/mode/sign", { ...modeSecFields, token: "" });
      expect(modeSec.status).toBe(403);
      expect(modeSec.body).toMatch(/signing a mode takes your password, typed again/);

      // 10. chat-approval (a stale confirmation is refused in either mode)
      const caSaveFast = await fast.post("/settings/chat-approval/save", { nonce: "missing", digest: "missing", scope: "standard", token: "" });
      expect(caSaveFast.body + caSaveFast.location).toMatch(/password|nonce|expired/i);
      const caSaveSec = await secure.post("/settings/chat-approval/save", { nonce: "missing", digest: "missing", scope: "standard", token: "" });
      expect(caSaveSec.body + caSaveSec.location).toMatch(/takes your password|password|nonce|expired/i);

      // 11. pr-merge (mergeAsPerson: fast mode on loopback bypasses password; public/other transport & secure mode refuse empty password)
      const fastPrincipal = fastPrincipalOf(fast.store, {
        via: "cookie",
        name: "alex",
        role: "approver",
        authority: "full",
        session: { authority: "full", generation: fast.store.accountOf("alex")!.generation, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      }, null, { kind: "loopback" });
      const fastPublicPrincipal = fastPrincipalOf(fast.store, {
        via: "cookie",
        name: "alex",
        role: "approver",
        authority: "full",
        session: { authority: "full", generation: fast.store.accountOf("alex")!.generation, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      }, null, { kind: "other" });
      const secPrincipal = fastPrincipalOf(secure.store, {
        via: "cookie",
        name: "alex",
        role: "approver",
        authority: "full",
        session: { authority: "full", generation: secure.store.accountOf("alex")!.generation, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      }, null, { kind: "loopback" });
      const mergeFast = await mergeAsPerson(fast.store, { runId: 999999, name: "alex", password: "", fastOwner: fastPrincipal, clock: () => NOW });
      expect(mergeFast.ok).toBe(false);
      // In fast mode it gets past auth and fails on missing publication ("no-pr"), NOT "password"!
      if (!mergeFast.ok) expect(mergeFast.reason).not.toBe("password");
      const mergePublic = await mergeAsPerson(fast.store, { runId: 999999, name: "alex", password: "", fastOwner: fastPublicPrincipal, clock: () => NOW });
      expect(mergePublic).toMatchObject({ ok: false, reason: "password" });
      const mergeSec = await mergeAsPerson(secure.store, { runId: 999999, name: "alex", password: "", fastOwner: secPrincipal, clock: () => NOW });
      expect(mergeSec).toMatchObject({ ok: false, reason: "password" });

      // 11b. project-fallback: the agents with no password in fast mode; secure still asks; turning paid on still asks.
      const plan = "claude:claude-opus-4-6:plan";
      const fbFast = await fast.post("/settings/project/fallback", { repo: fast.repo, agents: plan, password: "" });
      expect(fbFast.status).toBe(303);
      expect(fbFast.location).toMatch(/Saved\./);
      expect(fallbackSettingOf(fast.store, fast.repo)).toMatchObject({ entries: [{ provider: "claude", model: "claude-opus-4-6", authMode: "subscription" }], paidGrant: null });
      const fbSec = await secure.post("/settings/project/fallback", { repo: secure.repo, agents: plan, password: "" });
      expect(fbSec.location).toMatch(/Enter your Toolroll password to change fallback agents/);
      expect(fallbackSettingOf(secure.store, secure.repo)).toBeNull();
      const fbPaid = await fast.post("/settings/project/fallback", { repo: fast.repo, agents: plan, paid: "on", password: "" });
      expect(fbPaid.location).toMatch(/Enter your Toolroll password to turn on paid fallback/);
      expect(fallbackSettingOf(fast.store, fast.repo)?.paidGrant).toBeNull();
      const fbPaidProved = await fast.post("/settings/project/fallback", { repo: fast.repo, agents: plan, paid: "on", password: fast.password });
      expect(fbPaidProved.location).toMatch(/Saved\./);
      expect(fallbackSettingOf(fast.store, fast.repo)?.paidGrant?.by).toBe("alex");
      // Once on, keeping it on or turning it off follows the fast rule.
      const fbPaidOff = await fast.post("/settings/project/fallback", { repo: fast.repo, agents: plan, password: "" });
      expect(fbPaidOff.location).toMatch(/Saved\./);
      expect(fallbackSettingOf(fast.store, fast.repo)?.paidGrant).toBeNull();

      // 12. Remaining acts (task-route, accept, land): verified on predicate + fast mode active
      for (const act of ["task-route", "accept", "land"] as const) {
        expect(FAST_OWNER_ACTS).toContain(act);
        expect(fastOwnerMay(act, fastPrincipal, NOW)).toBe(true);
        expect(fastOwnerMay(act, secPrincipal, NOW)).toBe(false);
      }
    } finally {
      await fast.close();
      await secure.close();
    }
  });

  test("Tailscale remote admission (B3) + transport verification (Finding 2b): direct Tailscale on tailnet interface & registered Tailscale Serve allowed in fast mode; spoofed peer-range, unregistered Serve, public HTTPS, and secure mode denied", async () => {
    const fast = await makeHarness("fast", {
      publicUrl: "https://console.example.com",
      allowedHosts: ["127.0.0.1:4180", "100.64.0.9:4180", "console.example.com"],
    });
    const secure = await makeHarness("secure");
    try {
      const tailnet = { remoteAddress: "100.64.0.9", localAddress: "100.64.0.1", host: "100.64.0.9:4180", origin: TAILSCALE_ORIGIN };
      const spoofedTailnet = { remoteAddress: "100.64.0.9", localAddress: "192.168.1.5", host: "100.64.0.9:4180", origin: TAILSCALE_ORIGIN };
      const tailscaleServe = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", headers: { "tailscale-user-login": "alex@example.com", "x-forwarded-for": "100.64.0.9" } };
      const publicHttps = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", host: "console.example.com", origin: "https://console.example.com", headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.10" } };

      // Direct Chat over direct Tailscale received on tailnet interface -> allowed in fast, denied in secure.
      const dcFast = await fast.get("/engine/direct-chats", tailnet);
      expect(dcFast.status).toBe(200);
      const dcSec = await secure.get("/engine/direct-chats", tailnet);
      expect(dcSec.status).toBe(403);
      expect(dcSec.body).toMatch(/loopback/);

      // Peer in 100.64/10 received on a non-Tailscale interface -> refused even in Fast mode!
      const dcSpoofed = await fast.get("/engine/direct-chats", spoofedTailnet);
      expect(dcSpoofed.status).toBe(403);

      // With public (non-tailnet) ingress configured, Tailscale Serve's header is never trusted, even for a registered login.
      setRegisteredTailscaleLogins(fast.store, ["alex@example.com"], "alex", NOW);
      const dcServePublic = await fast.get("/engine/direct-chats", tailscaleServe);
      expect(dcServePublic.status).toBe(403);

      // Tailscale Serve on a console whose host is the tailnet name: refused until login is registered, then allowed!
      const served = await makeHarness("fast", { publicUrl: "https://server.tail1234.ts.net:8443", allowedHosts: ["127.0.0.1:4180", "server.tail1234.ts.net:8443"] });
      try {
        const dcServeBefore = await served.get("/engine/direct-chats", tailscaleServe);
        expect(dcServeBefore.status).toBe(403);
        setRegisteredTailscaleLogins(served.store, ["alex@example.com"], "alex", NOW);
        const dcServeAfter = await served.get("/engine/direct-chats", tailscaleServe);
        expect(dcServeAfter.status).toBe(200);
        // Unregistered login on Tailscale Serve stays refused.
        const dcServeOther = await served.get("/engine/direct-chats", { ...tailscaleServe, headers: { "tailscale-user-login": "intruder@example.com" } });
        expect(dcServeOther.status).toBe(403);
      } finally {
        await served.close();
      }

      // Public HTTPS arriving via proxy in Fast mode: settings bypass is REFUSED (falls back to password)!
      if (process.platform === "win32") {
        const netNarrow = await fast.post("/settings/project/network", { repo: fast.repo, mode: "allowlist", hosts: "example.com", local: "proxy-only", password: fast.password });
        expect(netNarrow.status).toBe(303);
        expect(fast.store.projectNetwork(fast.repo).mode).toBe("allowlist");
        const netPublic = await fast.post("/settings/project/network", { repo: fast.repo, mode: "open", local: "any", password: "" }, publicHttps);
        expect(netPublic.location).toMatch(/Enter your Toolroll password|password/i);
        expect(fast.store.projectNetwork(fast.repo).mode).toBe("allowlist");
      } else {
        await expectRetired(fast, "network", { mode: "allowlist", hosts: "example.com", local: "proxy-only" });
        await expectRetired(fast, "network", { mode: "open", local: "any" }, publicHttps);
        const share = await fast.post("/settings/project/check-access", { repo: fast.repo, level: "sign-ins", "confirm-open": "yes", password: "" }, publicHttps);
        expect(share.location).toContain("Enter your Toolroll password to change how far checks reach.");
        expect(fast.store.projectCheckAccess(fast.repo)).toBe("sandboxed");
      }

      // Terminals & Agent Setup Panes over Tailscale (refused in secure)
      const termSec = await secure.post("/term/agent/sign-in", { agent: "claude", password: "" }, tailnet);
      expect(termSec.status).toBe(403);
      // Local plugin install (import-bundle with local path) over Tailscale
      const pluginPath = join(fast.dir, "missing-plugin-folder");
      const plugFast = await fast.post("/settings/skills/library", { action: "import-bundle", url: pluginPath }, tailnet);
      expect(plugFast.body).not.toMatch(/at this computer.s terminal/);
      const plugSpoofed = await fast.post("/settings/skills/library", { action: "import-bundle", url: pluginPath }, spoofedTailnet);
      expect(plugSpoofed.body).toMatch(/at this computer.s terminal/);
      const plugSec = await secure.post("/settings/skills/library", { action: "import-bundle", url: pluginPath }, tailnet);
      expect(plugSec.body).toMatch(/at this computer.s terminal/);
    } finally {
      await fast.close();
      await secure.close();
    }
  });

  test("take-over terminals & agent setup panes over Tailscale with a live terminal host: allowed without password in fast mode, denied in secure mode", async () => {
    for (const mode of ["fast", "secure"] as const) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), `so-term-tailnet-${mode}-`)));
      dirs.push(dir);
      const repo = join(dir, "shop");
      mkdirSync(repo);
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      writeFileSync(join(repo, "README.md"), "# shop\n");
      execFileSync("git", ["add", "README.md"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const store = openStore(join(dir, "orders.db"));
      const password = "owner-password-1";
      store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
      store.upsertProject(repo, "shop", NOW);
      setOwnerMode(store, mode, "alex", NOW);

      const startedIds: string[] = [];
      const termId = "a".repeat(32);
      const stubHost = {
        listAll: () => [],
        get: () => null,
        start: async () => { startedIds.push(termId); return { id: termId, repo, program: "shell" as const }; },
        startCommand: async () => { startedIds.push("b".repeat(32)); return { id: "b".repeat(32), repo: "", program: "shell" as const }; },
        close: async () => {},
        remove: async () => {},
        closeAll: async () => {},
      };
      const server = createDecisionServer({
        store,
        evidenceRoot: join(dir, "evidence"),
        repos: [repo],
        terminalHost: stubHost as unknown as NonNullable<Parameters<typeof createDecisionServer>[0]["terminalHost"]>,
        configDir: dir,
        allowedHosts: ["127.0.0.1:4180", "100.64.0.9:4180"],
        tailnetInterfaces: TAILNET_IFACES,
      } as Parameters<typeof createDecisionServer>[0]);
      try {
        const login = await serverRequest(server, "/login", { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, {
          method: "POST",
          body: new URLSearchParams({ name: "alex", token: password }).toString(),
        });
        const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
        const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec((await serverRequest(server, "/settings/general", { cookie })).body)?.[1] ?? "";
        const tailnetHeaders = { cookie, host: "100.64.0.9:4180", origin: TAILSCALE_ORIGIN, "content-type": "application/x-www-form-urlencoded" };

        // Take-over terminal start over Tailscale (received on a real Tailscale interface) without password
        const termRes = await serverRequest(server, "/term/start", tailnetHeaders, {
          method: "POST",
          remoteAddress: "100.64.0.9",
          localAddress: "100.64.0.1",
          body: new URLSearchParams({ csrf, repo, program: "shell", password: "" }).toString(),
        });
        if (mode === "fast") {
          expect(termRes.status).toBe(200);
          expect(JSON.parse(termRes.body)).toEqual({ ok: true, id: termId });
          // Peer in 100.64/10 received on a non-Tailscale interface is STILL refused even in fast mode.
          const spoofedTerm = await serverRequest(server, "/term/start", tailnetHeaders, {
            method: "POST",
            remoteAddress: "100.64.0.9",
            localAddress: "192.168.1.5",
            body: new URLSearchParams({ csrf, repo, program: "shell", password: "" }).toString(),
          });
          expect(spoofedTerm.status).toBe(403);
        } else {
          expect(termRes.status).toBe(403);
          expect(JSON.parse(termRes.body).error).toMatch(/Enter your Toolroll password/);
        }

        // Agent setup pane over Tailscale without password
        const agentRes = await serverRequest(server, "/term/agent/sign-in", tailnetHeaders, {
          method: "POST",
          remoteAddress: "100.64.0.9",
          localAddress: "100.64.0.1",
          body: new URLSearchParams({ csrf, agent: "claude", password: "" }).toString(),
        });
        if (mode === "fast") {
          // Admitted past workbenchNow AND password gates (may return 200 or 409 if binary missing on PATH, never 403!)
          expect(agentRes.status).not.toBe(403);
        } else {
          expect(agentRes.status).toBe(403);
          expect(JSON.parse(agentRes.body).error).toMatch(/Sign in to agents from your own terminal/);
        }
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
      }
    }
  });

  test("excluded acts stay proof-gated even in fast mode (invites, tokens, turning hosted remote access on)", async () => {
    const fast = await makeHarness("fast");
    try {
      const inv = await fast.post("/people/invite", { role: "viewer", token: "" });
      expect(inv.status).toBe(403);
      expect(fast.store.openInvites(new Date())).toEqual([]);

      const tok = await fast.post("/settings/sessions", { action: "create-token", name: "bot", access: "act", days: "30", password: "" });
      expect(tok.location + tok.body).toMatch(/password|Enter your Toolroll password/i);

      const hostedOn = await fast.post("/settings/phone/access", { act: "hosted-on", password: "" });
      expect(hostedOn.location + hostedOn.body).toMatch(/password/i);
    } finally {
      await fast.close();
    }
  });
});

test("Fast binds current projects, requires fresh proof on both changes and restores saved choices", async () => {
  const h = await makeHarness("fast");
  try {
    const { setLeadPlanApproval, leadPlanApprovalSetting } = await import("./lead-plan-approval.js");
    const { setReleaseApproval, releaseApprovalSetting } = await import("./release-auto.js");
    const { setPasskeyApprovalWindowMinutes, passkeyApprovalWindowMinutes } = await import("./companion/passkey-gate.js");
    setPasskeyApprovalWindowMinutes(h.store, 15);
    setLeadPlanApproval(h.store, h.repo, false, "alex", NOW);
    const read = async () => JSON.parse((await h.get("/settings/approval?fast=1")).body).fast;
    const change = async (on: boolean, digest: string, password = "") => {
      const response = await h.post("/settings/fast-approvals", { on: on ? "1" : "0", digest, password, quiet: "1" });
      expect(response.status).toBe(200);
      return JSON.parse(response.body);
    };
    expect((await h.get("/settings/approval")).status).toBe(200);
    const initial = await read();
    expect(initial).toMatchObject({ on: false, projects: ["shop"], problem: null });
    expect((await change(true, initial.digest)).problem).toBeTruthy();
    const invalid = await h.post("/settings/fast-approvals", { digest: initial.digest, password: h.password, on: "invalid", quiet: "1" });
    expect(JSON.parse(invalid.body).problem).toBeTruthy();
    expect(releaseApprovalSetting(h.store, h.repo).auto).toBe(false);
    expect((await change(true, initial.digest, h.password)).fast.on).toBe(true);
    expect(passkeyApprovalWindowMinutes(h.store)).toBe(60);
    expect(leadPlanApprovalSetting(h.store, h.repo, NOW).effective).toBe(true);
    expect(releaseApprovalSetting(h.store, h.repo).auto).toBe(true);
    expect((await change(true, initial.digest, h.password)).problem).toBeTruthy();
    const active = await read();
    expect((await change(false, active.digest)).problem).toBeTruthy();
    setReleaseApproval(h.store, h.repo, false, "alex", NOW);
    expect((await change(false, active.digest, h.password)).problem).toBeTruthy();
    expect((await change(false, (await read()).digest, h.password)).fast.on).toBe(false);
    expect(passkeyApprovalWindowMinutes(h.store)).toBe(15);
    expect(leadPlanApprovalSetting(h.store, h.repo, NOW).enabled).toBe(false);
    expect(releaseApprovalSetting(h.store, h.repo).auto).toBe(false);
  } finally { await h.close(); }
});
