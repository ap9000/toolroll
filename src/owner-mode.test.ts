/**
 * Owner mode (`fast` | `secure`) precedence, persistence, Settings → General switch, and `fastOwnerMay` contract
 * (plan-v2 §Slice B #1–2, Decision 7).
 */
import { afterEach, describe, expect, test } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { serverRequest } from "../test/server-request.js";
import { openStore, initLocalMode, type Store } from "./store.js";
import { hashPassword } from "./scope.js";
import { mintApiToken } from "./api-tokens.js";
import { mintCoordinator } from "./coordinator.js";
import { ChatCore } from "./chat-core.js";
import { declareJustMe } from "./install-mode.js";
import { setPasswordless } from "./passwordless.js";
import { createDecisionServer } from "./serve.js";
import {
  FAST_OWNER_ACTS,
  OWNER_MODE_WARNING,
  fastOwnerMay,
  fastPrincipalOf,
  ownerMode,
  ownerModeSetting,
  setOwnerMode,
} from "./owner-mode.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const LATER = (ms: number) => new Date(NOW.getTime() + ms);
const dirs: string[] = [];

function scratch(prefix = "owner-mode-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function singleOwnerStore(file = ":memory:"): { store: Store; password: string } {
  const store = openStore(file);
  const password = "owner-password-1";
  const added = store.bootstrapApproverIfNone("alex", hashPassword(password), NOW);
  if (!added.ok) throw new Error("failed to create alex");
  return { store, password };
}

describe("ownerMode(store) precedence rules", () => {
  test("no saved choice: fast when Solo now (one active approver, no other accounts/invites/chat approvers/external tokens); lead token ignored", () => {
    const { store } = singleOwnerStore();
    try {
      expect(ownerMode(store, NOW)).toBe("fast");
      expect(ownerModeSetting(store, NOW)).toMatchObject({ mode: "fast", explicit: false, reason: "solo-now" });

      // Lead token does not count against fast mode.
      store.mintLeadCredential("alex", "alex", NOW);
      expect(ownerMode(store, NOW)).toBe("fast");

      // Owner's own single chat pairing does not count as another chat identity.
      const chat = new ChatCore(store, "telegram");
      chat.savePairing({ hash: "c1", installation: "bot-1", approver: "alex", generation: store.accountOf("alex")!.generation, by: "alex" }, NOW);
      expect(chat.consumePairing({ hash: "c1", installation: "bot-1", team: "t", app: "a", member: "m1", channel: "dm-1", event: null }, NOW).ok).toBe(true);
      expect(ownerMode(store, NOW)).toBe("fast");
    } finally {
      store.close();
    }
  });

  test("no saved choice: any other unrevoked account, pending invite, second chat identity, chat group, or external token yields secure", () => {
    // Pending invite
    {
      const { store } = singleOwnerStore();
      store.mintInvite("viewer", "alex", NOW);
      expect(ownerMode(store, NOW)).toBe("secure");
      store.close();
    }
    // Second active account (viewer)
    {
      const { store } = singleOwnerStore();
      const inv = store.mintInvite("viewer", "alex", NOW);
      expect(store.consumeInviteAndCreateAccount({ tokenValue: inv.token, name: "sam", credentialHash: hashPassword("sam-pw-1") }, NOW).ok).toBe(true);
      expect(ownerMode(store, NOW)).toBe("secure");
      // Revoking the second account stays secure (never widens silently) until the owner declares solo again.
      store.revokeAccount("sam", "alex", LATER(1_000));
      expect(ownerMode(store, LATER(2_000))).toBe("secure");
      expect(declareJustMe(store, "alex", LATER(2_000))).toEqual({ ok: true });
      expect(ownerMode(store, LATER(3_000))).toBe("fast");
      store.close();
    }
    // External person API token
    {
      const { store } = singleOwnerStore();
      const tok = mintApiToken();
      store.createApiToken({ id: tok.id, account: "alex", name: "ci-bot", secretHash: tok.hash, access: "act", expiresAt: LATER(86_400_000).toISOString(), by: "alex" }, NOW);
      expect(ownerMode(store, NOW)).toBe("secure");
      store.close();
    }
    // Coordinator token
    {
      const { store } = singleOwnerStore();
      expect(mintCoordinator(store, { name: "ci", repos: ["/repo/a"], by: "alex", now: NOW }).ok).toBe(true);
      expect(ownerMode(store, NOW)).toBe("secure");
      store.close();
    }
    // Second chat identity (e.g. a Slack pairing alongside Telegram)
    {
      const { store } = singleOwnerStore();
      const tg = new ChatCore(store, "telegram");
      const sl = new ChatCore(store, "slack");
      const gen = store.accountOf("alex")!.generation;
      tg.savePairing({ hash: "c1", installation: "bot-1", approver: "alex", generation: gen, by: "alex" }, NOW);
      expect(tg.consumePairing({ hash: "c1", installation: "bot-1", team: "t", app: "a", member: "m1", channel: "dm-1", event: null }, NOW).ok).toBe(true);
      sl.savePairing({ hash: "c2", installation: "bot-2", approver: "alex", generation: gen, by: "alex" }, NOW);
      expect(sl.consumePairing({ hash: "c2", installation: "bot-2", team: "t2", app: "a2", member: "m2", channel: "dm-2", event: null }, NOW).ok).toBe(true);
      expect(ownerMode(store, NOW)).toBe("secure");
      store.close();
    }
  });

  test("existing settings: explicit Passwordless-off maps to secure; explicit owner_mode choice always wins and survives reopen and backup copy", () => {
    const dir = scratch();
    const file = join(dir, "orders.db");
    const { store } = singleOwnerStore(file);
    try {
      expect(ownerMode(store, NOW)).toBe("fast");
      setPasswordless(store, false, "alex", NOW);
      expect(ownerModeSetting(store, NOW)).toMatchObject({ mode: "secure", explicit: false, reason: "passwordless-off" });

      // Explicit choice overrides Passwordless-off.
      setOwnerMode(store, "fast", "alex", LATER(1_000));
      expect(ownerModeSetting(store, LATER(1_000))).toMatchObject({ mode: "fast", explicit: true, reason: "explicit" });

      // Explicit secure choice overrides Solo-now and Passwordless-on.
      setPasswordless(store, true, "alex", LATER(2_000));
      setOwnerMode(store, "secure", "alex", LATER(3_000));
      expect(ownerModeSetting(store, LATER(3_000))).toMatchObject({ mode: "secure", explicit: true, reason: "explicit" });
    } finally {
      store.close();
    }

    // Survives restart / reopen
    const reopened = openStore(file);
    try {
      expect(ownerModeSetting(reopened, LATER(4_000))).toMatchObject({ mode: "secure", explicit: true, updatedBy: "alex" });
    } finally {
      reopened.close();
    }

    // Survives backup restore copy
    const restoredFile = join(dir, "restored.db");
    copyFileSync(file, restoredFile);
    const restored = openStore(restoredFile);
    try {
      expect(ownerMode(restored, LATER(5_000))).toBe("secure");
    } finally {
      restored.close();
    }
  });

  test("fail closed: unreadable store returns secure", () => {
    expect(ownerMode({ handle: { prepare: () => { throw new Error("boom"); } } } as unknown as Store)).toBe("secure");
  });
});

describe("fastOwnerMay(act, principal)", () => {
  test("allows every act in FAST_OWNER_ACTS for owner full session in fast mode; denies in secure mode and denies excluded acts", () => {
    const { store } = singleOwnerStore();
    try {
      const gen = store.accountOf("alex")!.generation;
      const fullPrincipal = fastPrincipalOf(store, {
        name: "alex",
        via: "cookie",
        role: "approver",
        authority: "full",
        session: { authority: "full", generation: gen, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      });

      for (const act of FAST_OWNER_ACTS) {
        expect(fastOwnerMay(act, fullPrincipal, NOW), act).toBe(true);
      }

      // Excluded acts are always denied even in fast mode.
      for (const excluded of ["accounts", "invites", "tokens", "remote-access", "owner-mode-fast", "release-approve", "unknown"]) {
        expect(fastOwnerMay(excluded, fullPrincipal, NOW), excluded).toBe(false);
      }

      // Bearer / CLI / non-cookie principals are always denied even in fast mode.
      const bearer = fastPrincipalOf(store, { name: "alex", via: "bearer", role: "approver", generation: gen });
      expect(fastOwnerMay("project-network", bearer, NOW)).toBe(false);

      // In secure mode every act is denied.
      setOwnerMode(store, "secure", "alex", NOW);
      for (const act of FAST_OWNER_ACTS) {
        expect(fastOwnerMay(act, fullPrincipal, NOW), act).toBe(false);
      }
    } finally {
      store.close();
    }
  });

  test("admits standing local-owner session in fast mode and refuses once local mode turns off", () => {
    const store = openStore(":memory:");
    try {
      expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: NOW }).ok).toBe(true);
      const account = store.accountOf("alex")!;
      const localPrincipal = fastPrincipalOf(store, {
        name: "alex",
        via: "cookie",
        role: "approver",
        authority: "local-owner",
        session: { authority: "local-owner", generation: account.generation, localGeneration: 1, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      });
      expect(fastOwnerMay("project-network", localPrincipal, NOW)).toBe(true);

      // Stale local generation is denied.
      const stale = fastPrincipalOf(store, {
        name: "alex",
        via: "cookie",
        role: "approver",
        authority: "local-owner",
        session: { authority: "local-owner", generation: account.generation, localGeneration: 99, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      });
      expect(fastOwnerMay("project-network", stale, NOW)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("Settings → General Fast/Secure switch over HTTP", () => {
  test("shows plain warning, switches Fast → Secure in one tap, and requires password for Secure → Fast", async () => {
    const home = scratch("owner-mode-http-");
    const { store, password } = singleOwnerStore(join(home, "orders.db"));
    const server: Server = createDecisionServer({ store, evidenceRoot: join(home, "evidence"), repos: [home], terminalHost: null, configDir: home, allowedHosts: ["127.0.0.1:4180"] } as Parameters<typeof createDecisionServer>[0]);
    try {
      const origin = "http://127.0.0.1:4180";
      const login = await serverRequest(server, "/login", { origin, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: password }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const general = (await serverRequest(server, "/settings/general", { cookie })).body;
      expect(general).toContain(OWNER_MODE_WARNING);
      expect(general).toContain("Fast or Secure mode");
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(general)?.[1] ?? "";
      expect(csrf).not.toBe("");

      // Fast → Secure is one tap (no password needed).
      expect(ownerMode(store)).toBe("fast");
      const toSecure = await serverRequest(server, "/settings/owner-mode", { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, mode: "secure" }).toString(),
      });
      expect(toSecure.status).toBe(303);
      expect(ownerMode(store)).toBe("secure");

      // Secure → Fast refuses empty password.
      const refused = await serverRequest(server, "/settings/owner-mode", { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, mode: "fast", password: "" }).toString(),
      });
      expect(refused.status).toBe(303);
      expect(decodeURIComponent(refused.headers.get("location") ?? "")).toMatch(/problem=Enter your Toolroll password/);
      expect(ownerMode(store)).toBe("secure");

      // Secure → Fast succeeds with typed password.
      const toFast = await serverRequest(server, "/settings/owner-mode", { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, mode: "fast", password }).toString(),
      });
      expect(toFast.status).toBe(303);
      expect(decodeURIComponent(toFast.headers.get("location") ?? "")).toMatch(/said=Fast mode is on/);
      expect(ownerMode(store)).toBe("fast");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});
