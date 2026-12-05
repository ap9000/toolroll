/**
 * Owner mode (`fast` | `secure`) precedence, persistence, Settings → General switch, and `fastOwnerMay` contract
 * (plan-v2 §Slice B #1–2, Decision 7).
 */
import { afterEach, describe, expect, test } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { serverRequest } from "../test/server-request.js";
import { openStore, initLocalMode, type Store } from "./store.js";
import { hashPassword } from "./scope.js";
import { mintApiToken } from "./api-tokens.js";
import { mintCoordinator } from "./coordinator.js";
import { ChatCore } from "./chat-core.js";
import { sessionStandsIn } from "./install-mode.js";
import { setPasswordless } from "./passwordless.js";
import { createDecisionServer } from "./serve.js";
import {
  FAST_OWNER_ACTS,
  OWNER_MODE_OTHER_ACCESS_WORDS,
  OWNER_MODE_WARNING,
  fastOwnerMay,
  fastPrincipalOf,
  ownerMode,
  ownerModeSetting,
  setOwnerMode,
  setRegisteredTailscaleLogins,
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
      expect(ownerModeSetting(store, NOW)).toMatchObject({ mode: "secure", reason: "other-access", otherAccess: true, owner: null });
      // Live facts: once the second account is revoked and no other access remains, single-owner Fast mode resumes.
      store.revokeAccount("sam", "alex", LATER(1_000));
      expect(ownerMode(store, LATER(2_000))).toBe("fast");
      store.close();
    }
    // External person API token: both ownerMode and sessionStandsIn agree on Secure (Finding 7)
    {
      const { store } = singleOwnerStore();
      const tok = mintApiToken();
      store.createApiToken({ id: tok.id, account: "alex", name: "ci-bot", secretHash: tok.hash, access: "act", expiresAt: LATER(86_400_000).toISOString(), by: "alex" }, NOW);
      // The owner's own token (their account, made by them) is not another person's access: Fast stays on, and Fast-mode
      // authority never comes from a token anyway (only the owner's own session on this computer or Tailscale).
      expect(ownerMode(store, NOW)).toBe("fast");
      expect(sessionStandsIn(store)).toBe(true);
      // A token made by, or for, anyone else turns Fast off, and both readings agree.
      store.handle.prepare("UPDATE credential SET created_by = 'someone-else' WHERE id = ?").run(tok.id);
      expect(ownerMode(store, NOW)).toBe("secure");
      expect(sessionStandsIn(store)).toBe(false);
      store.close();
    }
    // Coordinator token: the owner's own (their account, made by them) keeps Fast; one made by someone else doesn't.
    {
      const { store } = singleOwnerStore();
      expect(mintCoordinator(store, { name: "ci", repos: ["/repo/a"], by: "alex", now: NOW }).ok).toBe(true);
      expect(ownerMode(store, NOW)).toBe("fast");
      store.handle.prepare("UPDATE credential SET created_by = 'someone-else' WHERE kind = 'coordinator'").run();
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

  test("explicit Fast mode is overridden to Secure when another person or token has access, and restored backups re-evaluate live (Finding 2a)", () => {
    const dir = scratch();
    const file = join(dir, "orders.db");
    const { store } = singleOwnerStore(file);
    try {
      setOwnerMode(store, "fast", "alex", NOW);
      expect(ownerModeSetting(store, NOW)).toMatchObject({ mode: "fast", explicit: true, reason: "explicit", owner: "alex", otherAccess: false });

      // Adding a second unrestricted approver forces Secure even when Fast was explicitly saved.
      store.saveApprover("robin", hashPassword("robin-pw-1"), LATER(1_000));
      expect(ownerModeSetting(store, LATER(1_000))).toMatchObject({ mode: "secure", reason: "other-access", owner: null, otherAccess: true });
      const alexGen = store.accountOf("alex")!.generation;
      const robinGen = store.accountOf("robin")!.generation;
      const alexPrincipal = fastPrincipalOf(store, {
        name: "alex", via: "cookie", role: "approver", authority: "full",
        session: { authority: "full", generation: alexGen, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      }, null, { kind: "loopback" });
      const robinPrincipal = fastPrincipalOf(store, {
        name: "robin", via: "cookie", role: "approver", authority: "full",
        session: { authority: "full", generation: robinGen, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      }, null, { kind: "loopback" });
      expect(fastOwnerMay("project-network", alexPrincipal, LATER(1_000))).toBe(false);
      expect(fastOwnerMay("project-network", robinPrincipal, LATER(1_000))).toBe(false);
    } finally {
      store.close();
    }

    // Restored backup with owner_mode = 'fast' and 2nd approver re-evaluates live to Secure.
    const restoredFile = join(dir, "restored-fast.db");
    copyFileSync(file, restoredFile);
    const restored = openStore(restoredFile);
    try {
      expect(ownerModeSetting(restored, LATER(2_000))).toMatchObject({ mode: "secure", reason: "other-access", otherAccess: true });
      // Pending invite, external token, and second chat identity also override explicit Fast.
      restored.revokeAccount("robin", "alex", LATER(3_000));
      expect(ownerMode(restored, LATER(3_000))).toBe("fast");
      const inv = restored.mintInvite("approver", "alex", LATER(4_000));
      expect(ownerModeSetting(restored, LATER(4_000))).toMatchObject({ mode: "secure", reason: "other-access", otherAccess: true });
      restored.revokeInvite(inv.id, LATER(5_000));
      expect(ownerMode(restored, LATER(5_000))).toBe("fast");
      const tok = mintApiToken();
      restored.createApiToken({ id: tok.id, account: "alex", name: "ext", secretHash: tok.hash, access: "act", expiresAt: LATER(86_400_000).toISOString(), by: "alex" }, LATER(6_000));
      expect(ownerMode(restored, LATER(6_000))).toBe("fast");
      restored.handle.prepare("UPDATE credential SET created_by = 'someone-else' WHERE id = ?").run(tok.id);
      expect(ownerModeSetting(restored, LATER(6_000))).toMatchObject({ mode: "secure", reason: "other-access", otherAccess: true });
    } finally {
      restored.close();
    }
  });

  test("a revocation inside a transaction that rolls back never leaves Fast cached", () => {
    const { store } = singleOwnerStore();
    try {
      const inv = store.mintInvite("approver", "alex", NOW);
      expect(ownerMode(store, NOW)).toBe("secure");
      expect(() => store.transact(() => {
        store.revokeInvite(inv.id, NOW);
        expect(ownerMode(store, NOW)).toBe("fast");
        throw new Error("roll back");
      })).toThrow("roll back");
      // The invite is back: Secure, not a Fast reading left over from inside the rolled-back transaction.
      expect(ownerMode(store, NOW)).toBe("secure");
    } finally {
      store.close();
    }
  });

  test("a reuse reads nothing; a write here, or another connection's commit from the next turn on, reads again", async () => {
    const file = join(scratch(), "orders.db");
    const { store } = singleOwnerStore(file);
    const other = openStore(file);
    try {
      expect(ownerMode(store, NOW)).toBe("fast");
      // Asked again within the same turn: answered from the cache, with no statement at all (it is asked on many checks
      // per request; 0.9.135's per-check probe statement put every engine read over its wire budget).
      const sqlite = createRequire(import.meta.url)("node:sqlite") as { StatementSync: { prototype: Record<string, (...args: unknown[]) => unknown> } };
      let statements = 0;
      const originals = (["run", "get", "all", "iterate"] as const).map(name => [name, sqlite.StatementSync.prototype[name]!] as const);
      for (const [name, original] of originals) sqlite.StatementSync.prototype[name] = function (this: unknown, ...args: unknown[]) { statements++; return original.apply(this, args); };
      try {
        for (let i = 0; i < 5; i++) expect(ownerMode(store, NOW)).toBe("fast");
      } finally {
        for (const [name, original] of originals) sqlite.StatementSync.prototype[name] = original;
      }
      expect(statements).toBe(0);
      // A write on this connection is read at once.
      const inv = store.mintInvite("approver", "alex", NOW);
      expect(ownerMode(store, NOW)).toBe("secure");
      store.revokeInvite(inv.id, NOW);
      expect(ownerMode(store, NOW)).toBe("fast");
      // Another connection's commit (another process, as far as this connection knows) is read from the next turn on.
      setOwnerMode(other, "secure", "alex", NOW);
      await new Promise(resolve => setImmediate(resolve));
      expect(ownerModeSetting(store, NOW)).toMatchObject({ mode: "secure", explicit: true });
    } finally {
      other.close();
      store.close();
    }
  });

  test("fail closed: unreadable store returns secure", () => {
    expect(ownerMode({ handle: { prepare: () => { throw new Error("boom"); } } } as unknown as Store)).toBe("secure");
  });
});

describe("fastOwnerMay(act, principal)", () => {
  test("allows every act in FAST_OWNER_ACTS for owner full session on verified loopback/Tailscale in fast mode; denies omitted/public transport, secure mode, and excluded acts", () => {
    const { store } = singleOwnerStore();
    try {
      const gen = store.accountOf("alex")!.generation;
      const cookie = {
        name: "alex",
        via: "cookie" as const,
        role: "approver" as const,
        authority: "full" as const,
        session: { authority: "full" as const, generation: gen, localGeneration: null, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      };
      const fullPrincipal = fastPrincipalOf(store, cookie, null, { kind: "loopback" });

      for (const act of FAST_OWNER_ACTS) {
        expect(fastOwnerMay(act, fullPrincipal, NOW), act).toBe(true);
      }

      // Omitted transport or non-loopback/non-Tailscale (public HTTPS / LAN) is ALWAYS denied in the shared predicate.
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, cookie), NOW)).toBe(false);
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, cookie, null, { kind: "other" }), NOW)).toBe(false);

      // Tailscale Serve requires a registered owner login.
      const servePrincipal = fastPrincipalOf(store, cookie, null, { kind: "tailscale-serve", userLogin: "alex@example.com" });
      expect(fastOwnerMay("project-network", servePrincipal, NOW)).toBe(false);
      setRegisteredTailscaleLogins(store, ["alex@example.com"], "alex", NOW);
      expect(fastOwnerMay("project-network", servePrincipal, NOW)).toBe(true);
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, cookie, null, { kind: "tailscale-serve", userLogin: "other@example.com" }), NOW)).toBe(false);

      // Direct Tailscale peer received on a Tailscale interface is allowed for owner full session.
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, cookie, null, { kind: "tailscale-direct", peerAddress: "100.64.0.9", localAddress: "100.64.0.1" }), NOW)).toBe(true);

      // Excluded acts are always denied even in fast mode.
      for (const excluded of ["accounts", "invites", "tokens", "remote-access", "owner-mode-fast", "release-approve", "unknown"]) {
        expect(fastOwnerMay(excluded, fullPrincipal, NOW), excluded).toBe(false);
      }

      // Bearer / CLI / non-cookie principals are always denied even in fast mode.
      const bearer = fastPrincipalOf(store, { name: "alex", via: "bearer", role: "approver", generation: gen }, null, { kind: "loopback" });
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

  test("admits standing local-owner session on loopback only in fast mode, refuses Tailscale/other transport and stale local generation", () => {
    const store = openStore(":memory:");
    try {
      expect(initLocalMode(store, { owner: "alex", fenceAvailable: true, now: NOW }).ok).toBe(true);
      const account = store.accountOf("alex")!;
      setRegisteredTailscaleLogins(store, ["alex@example.com"], "alex", NOW);
      const localCookie = {
        name: "alex",
        via: "cookie" as const,
        role: "approver" as const,
        authority: "local-owner" as const,
        session: { authority: "local-owner" as const, generation: account.generation, localGeneration: 1, createdAt: NOW.getTime(), lastSeen: NOW.getTime() },
      };
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, localCookie, null, { kind: "loopback" }), NOW)).toBe(true);
      // Local-owner session is loopback-only: never admitted over Tailscale or public transport.
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, localCookie, null, { kind: "tailscale-serve", userLogin: "alex@example.com" }), NOW)).toBe(false);
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, localCookie, null, { kind: "tailscale-direct", peerAddress: "100.64.0.9", localAddress: "100.64.0.1" }), NOW)).toBe(false);
      expect(fastOwnerMay("project-network", fastPrincipalOf(store, localCookie, null, { kind: "other" }), NOW)).toBe(false);

      // Stale local generation is denied.
      const stale = fastPrincipalOf(store, {
        ...localCookie,
        session: { ...localCookie.session, localGeneration: 99 },
      }, null, { kind: "loopback" });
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

      // Adding another person forces Fast mode off and shows "Fast mode is off: another person has access" in Settings.
      store.saveApprover("robin", hashPassword("robin-pw-1"), LATER(10_000));
      const generalOther = (await serverRequest(server, "/settings/general", { cookie })).body;
      expect(generalOther).toContain(OWNER_MODE_OTHER_ACCESS_WORDS);
      const blockedFast = await serverRequest(server, "/settings/owner-mode", { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ csrf, mode: "fast", password }).toString(),
      });
      expect(blockedFast.status).toBe(303);
      expect(decodeURIComponent(blockedFast.headers.get("location") ?? "")).toContain(OWNER_MODE_OTHER_ACCESS_WORDS);
      expect(ownerMode(store)).toBe("secure");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});
