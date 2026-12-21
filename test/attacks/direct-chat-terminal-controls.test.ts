/**
 * Attack tests for Direct Chat terminal controls (Requirement 8):
 * 1. POST /term/cancel-switch: other owner, missing/wrong CSRF, wrong Origin/Referer, and bearer tokens
 *    are all refused without cancelling the owner's waiting terminal switch.
 * 2. Companion chat.direct.terminal.commit (against real createDecisionServer wiring): replayed challenges,
 *    other-device challenges, and grants revoked or downgraded before commit are all refused without spawning.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeCustody } from "../../src/agent-thread/_test-kit.js";
import { mintApiToken } from "../../src/api-tokens.js";
import { canvasProjectId } from "../../src/canvas-reads.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { canvasIdKey } from "../../src/companion/canvas.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { TerminalHost, type Pty, type PtySpawn } from "../../src/live-terminal.js";
import { addApprover } from "../../src/scope.js";
import { createDecisionServer, phoneDirectChatOf, phoneTerminalAccessOf } from "../../src/serve.js";
import type { ServerRuntime } from "../../src/server/runtime.js";
import { openStore, type Store } from "../../src/store.js";
import { fakePid } from "../fake-pid.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 25)); // guard: bound poll step while waiting for async server state
  }
}

async function openAttackWorld(opts: { withSecondOwner?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "so-dc-term-atk-")));
  const repo = join(root, "shop");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "README.md"), "# Shop\n");
  execFileSync("git", ["-C", repo, "add", "README.md"], { env: GIT_ENV });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "-m", "init"], { env: GIT_ENV });

  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakeClaude = join(binDir, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai"}'\n`, { mode: 0o755 });
  mkdirSync(join(root, ".claude"), { recursive: true });

  const store: Store = openStore(join(root, "state.db"));
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex failed");
  let samToken: string | null = null;
  if (opts.withSecondOwner) {
    const sam = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
    if (!sam.ok) throw new Error("sam failed");
    samToken = sam.token;
  }
  loadOrCreateCompanionHostKeys(store.handle, NOW);
  store.handle.prepare("INSERT OR REPLACE INTO companion_access VALUES (1,1,'fixture',?,NULL,NULL)").run(NOW.toISOString());

  let spawned = 0;
  const exits: Array<() => void> = [];
  const fakeProcs = new Map<number, { ppid: number; uid: number; tty: string; started: string }>();
  const fakeSpawn: PtySpawn = () => {
    spawned += 1;
    const pid = fakePid(600 + spawned);
    fakeProcs.set(pid, { ppid: process.pid, uid: process.getuid?.() ?? 501, tty: "ttys998", started: "Sun Dec 20 12:00:00 2026" });
    const pty: Pty = {
      pid, tty: null, pendingInput: () => 0,
      onData: () => undefined,
      onExit: fn => { exits.push(() => fn({ exitCode: 0 })); },
      write: () => undefined, resize: () => undefined,
      kill: () => { fakeProcs.delete(pid); for (const end of exits.splice(0)) end(); },
    };
    return pty;
  };
  const termHost = new TerminalHost({
    spawn: fakeSpawn,
    worktreeRoot: join(root, "live-worktrees"),
    closeGraceMs: 50,
    processes: () => new Map(fakeProcs),
    programs: { claude: { file: fakeClaude, args: [] }, shell: { file: "/bin/sh", args: [] } },
    env: () => ({ PATH: `${binDir}:/usr/bin:/bin`, HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude") }),
  });

  const custody = new FakeCustody();
  let turnSeq = 0;
  let lastTurnPid = 0;
  const server: Server = createDecisionServer({
    store,
    configDir: root,
    evidenceRoot: join(root, "evidence"),
    repos: [repo],
    clock: () => NOW,
    terminalHost: termHost,
    agentCommandEnv: () => ({ PATH: `${binDir}:/usr/bin:/bin`, HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude") }),
    directChatSeams: {
      stateRoot: join(root, "dc-state"),
      custody,
      bootId: () => "boot-atk",
      locateBinary: () => fakeClaude,
      planLogin: null,
      testOnlyInProcessLaunch: true,
      spawnTurn: () => {
        const pid = fakePid(900 + ++turnSeq);
        lastTurnPid = pid;
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  cleanups.push(async () => {
    fakeProcs.clear();
    for (const end of exits.splice(0)) end();
    await termHost.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const login = async (name: string, password: string) => {
    const res = await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual",
    });
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const html = await (await fetch(`${base}/term`, { headers: { cookie } })).text();
    const csrf = /data-csrf="([^"]+)"/.exec(html)![1]!;
    return { cookie, csrf };
  };

  return {
    root, repo, store, server, base, termHost, custody,
    alexToken: alex.token, samToken,
    spawnCount: () => spawned,
    lastTurnPid: () => lastTurnPid,
    login,
  };
}

test("POST /term/cancel-switch refuses other owner, missing/wrong CSRF, wrong Origin/Referer, and bearer tokens", async () => {
  const w = await openAttackWorld();
  const alexSession = await w.login("alex", w.alexToken);

  // Create a real Claude Direct Chat thread + running turn owned by Alex through the HTTP route.
  const createRes = await fetch(`${w.base}/engine/direct-chats`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({
      csrf: alexSession.csrf, project: w.repo, provider: "claude",
      model: "claude-sonnet-4-6", prompt: "Running work", request: "1".repeat(32),
    }),
  });
  const created = await createRes.json() as { ok: true; threadId: string; turnId: string };
  expect(created.ok).toBe(true);
  const threadId = created.threadId;

  // Add a second operator (Sam) to prove cross-owner isolation on /term/cancel-switch.
  const sam = addApprover(w.store, "sam", NOW, { name: "alex", token: w.alexToken });
  if (!sam.ok) throw new Error("sam failed");
  const samSession = await w.login("sam", sam.token);

  // Mint an approver act API bearer token for Alex to verify cookie-only enforcement.
  const minted = mintApiToken();
  w.store.createApiToken({
    id: minted.id, account: "alex", name: "alex-act", secretHash: minted.hash,
    access: "act", purpose: "api", by: "alex", projects: [w.repo], expiresAt: "2027-01-01T00:00:00Z",
  }, NOW);

  // Alex initiates a waiting /term/start (wait=1) while the reply runs.
  const waitingStartPromise = fetch(`${w.base}/term/start`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ csrf: alexSession.csrf, thread: threadId, wait: "1", password: w.alexToken }),
  });

  await until(async () => {
    const st = await (await fetch(`${w.base}/term/state?thread=${threadId}`, { headers: { cookie: alexSession.cookie } })).json() as {
      sessionView?: { switchingToTerminal?: boolean };
    };
    return st.sessionView?.switchingToTerminal === true;
  });

  // 1. Other owner (Sam) with valid session, CSRF, and Origin is refused (404).
  const otherOwner = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: samSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ csrf: samSession.csrf, thread: threadId }),
  });
  expect(otherOwner.status).toBe(404);

  // 2. Missing CSRF is refused (403).
  const noCsrf = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ thread: threadId }),
  });
  expect(noCsrf.status).toBe(403);

  // 3. Wrong CSRF is refused (403).
  const badCsrf = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ csrf: "wrong-csrf-token", thread: threadId }),
  });
  expect(badCsrf.status).toBe(403);

  // 4. Wrong Origin is refused (403).
  const wrongOrigin = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: "http://evil.example", accept: "application/json" },
    body: new URLSearchParams({ csrf: alexSession.csrf, thread: threadId }),
  });
  expect(wrongOrigin.status).toBe(403);

  // 5. Wrong Referer (including with Origin: null) is refused (403).
  const wrongReferer = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: "null", referer: "http://evil.example/page", accept: "application/json" },
    body: new URLSearchParams({ csrf: alexSession.csrf, thread: threadId }),
  });
  expect(wrongReferer.status).toBe(403);

  // 6. Bearer API token is refused (403 — cookie-only).
  const bearerRes = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { authorization: `Bearer ${minted.token}`, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ thread: threadId }),
  });
  expect(bearerRes.status).toBe(403);

  // Pending switch MUST still be active after all 6 attacks!
  const stillWaiting = await (await fetch(`${w.base}/term/state?thread=${threadId}`, { headers: { cookie: alexSession.cookie } })).json() as {
    sessionView?: { switchingToTerminal?: boolean };
  };
  expect(stillWaiting.sessionView?.switchingToTerminal).toBe(true);

  // Positive control: owner with valid cookie + CSRF + exact Origin cancels cleanly.
  const cancelled = await fetch(`${w.base}/term/cancel-switch`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({ csrf: alexSession.csrf, thread: threadId }),
  });
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ ok: true, cancelled: true });

  const startRes = await waitingStartPromise;
  expect(startRes.status).toBe(409);
  expect(await startRes.json()).toMatchObject({ ok: false, error: "Opening the terminal was cancelled." });
  expect(w.spawnCount()).toBe(0);
});

test("companion chat.direct.terminal.commit refuses replayed challenge, other-device challenge, and revoked grant", async () => {
  const w = await openAttackWorld();
  const alexSession = await w.login("alex", w.alexToken);
  const createRes = await fetch(`${w.base}/engine/direct-chats`, {
    method: "POST",
    headers: { cookie: alexSession.cookie, origin: w.base, accept: "application/json" },
    body: new URLSearchParams({
      csrf: alexSession.csrf, project: w.repo, provider: "claude",
      model: "claude-sonnet-4-6", prompt: "Inspect", request: "c".repeat(32),
    }),
  });
  const created = await createRes.json() as { ok: true; threadId: string; turnId: string };
  expect(created.ok).toBe(true);
  w.custody.rows.clear();
  w.store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', finished_at = ? WHERE id = ?")
    .run(NOW.toISOString(), created.turnId);

  const identity = w.store.workspaceIdentity();
  const account = w.store.accountOf("alex")!;
  const deviceA: PairedDevicePrincipal = {
    kind: "paired-device", deviceId: "iphone-a", accountName: "alex",
    workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false,
  };
  const deviceB: PairedDevicePrincipal = {
    kind: "paired-device", deviceId: "iphone-b", accountName: "alex",
    workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false,
  };
  for (const [idx, dev] of [deviceA, deviceB].entries()) {
    savePendingDevice(w.store.handle, {
      ...dev, deviceName: `iPhone ${idx + 1}`,
      phoneStaticPub: Buffer.alloc(32, 10 + idx), deviceRelayPub: Buffer.alloc(32, 20 + idx),
      devicePsk: Buffer.alloc(32, 30 + idx), accountGeneration: account.generation, createdAt: NOW.toISOString(),
    });
    expect(activatePendingDevice(w.store, dev.deviceId, NOW)).toBe("activated");
  }

  const fakeRuntime = {
    store: w.store, clock: () => NOW, liveCeiling: () => ({ repos: [w.repo], roots: [] }),
    consoleProjects: () => [w.repo], managedRepos: () => [w.repo],
    codingActorAllowed: () => true, codingProjectAllowed: () => true, visible: (r: string | null) => r === w.repo,
  } as unknown as ServerRuntime;
  const actions = createCompanionActions({ runtime: fakeRuntime as unknown as CompanionReadRuntime, workspaceLabel: () => "Studio" });
  const passkey = simulatedPasskey();
  const userHandle = derivePasskeyUserHandle(identity.id, "alex");
  await enrollAndUnlock(actions, deviceA, passkey, userHandle);

  const access = phoneTerminalAccessOf(w.server)!;
  expect(access).toBeDefined();
  const projId = canvasProjectId(w.repo, canvasIdKey(w.store));
  const setGrant = (dev: PairedDevicePrincipal, level: "off" | "watch" | "control") => {
    const p = access.project(dev, projId);
    access.change(dev, {
      project: p.id, principal: p.principal, device: dev.deviceId,
      revision: p.revision, before: p.level, previousRelay: p.relay, level, relay: null,
    }, () => true);
  };
  setGrant(deviceA, "control");
  setGrant(deviceB, "control");

  const directChat = phoneDirectChatOf(w.server)!;
  expect(directChat).toBeDefined();

  // 0. Pairing + passkey alone never substitutes for local shell start authority (local_confirmation).
  await expect(directChat.call(deviceA, "chat.direct.terminal.challenge", { threadId: created.threadId }))
    .rejects.toMatchObject({ code: "local_confirmation" });

  // Exercise the signed commit protocol with synthetic start authority (same pattern as phone-approvals.test.ts).
  const origRead = access.read;
  vi.spyOn(access, "read").mockImplementation((...args) => ({ ...origRead(...args), mayStart: true }));

  // 1. Other-device attack: challenge issued to deviceA cannot be committed by deviceB.
  const ch1 = await directChat.call(deviceA, "chat.direct.terminal.challenge", { threadId: created.threadId }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  await expect(directChat.call(deviceB, "chat.direct.terminal.commit", {
    operation: ch1.binding.operation,
    scopeDigest: ch1.binding.scopeDigest,
    challenge: ch1.challenge,
    assertion: assertionPayload(passkey, ch1.challenge, userHandle),
  })).rejects.toMatchObject({ code: "control_changed" });
  expect(w.spawnCount()).toBe(0);

  // 2. Revoked-grant attack: grant revoked to "off" between challenge and commit is refused without spawning.
  setGrant(deviceA, "off");
  await expect(directChat.call(deviceA, "chat.direct.terminal.commit", {
    operation: ch1.binding.operation,
    scopeDigest: ch1.binding.scopeDigest,
    challenge: ch1.challenge,
    assertion: assertionPayload(passkey, ch1.challenge, userHandle),
  })).rejects.toMatchObject({ code: "not_found" });
  expect(w.spawnCount()).toBe(0);

  // Downgraded-grant attack: grant lowered from "control" to "watch" between challenge and commit is refused.
  setGrant(deviceA, "control");
  const ch2 = await directChat.call(deviceA, "chat.direct.terminal.challenge", { threadId: created.threadId }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  setGrant(deviceA, "watch");
  await expect(directChat.call(deviceA, "chat.direct.terminal.commit", {
    operation: ch2.binding.operation,
    scopeDigest: ch2.binding.scopeDigest,
    challenge: ch2.challenge,
    assertion: assertionPayload(passkey, ch2.challenge, userHandle),
  })).rejects.toMatchObject({ code: "control_changed" });
  expect(w.spawnCount()).toBe(0);

  // 3. Valid commit opens once; replaying the exact same challenge/assertion is refused without a second spawn.
  setGrant(deviceA, "control");
  const ch3 = await directChat.call(deviceA, "chat.direct.terminal.challenge", { threadId: created.threadId }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  const validAssertion = assertionPayload(passkey, ch3.challenge, userHandle);
  const committed = await directChat.call(deviceA, "chat.direct.terminal.commit", {
    operation: ch3.binding.operation,
    scopeDigest: ch3.binding.scopeDigest,
    challenge: ch3.challenge,
    assertion: validAssertion,
  });
  expect(committed).toMatchObject({ ok: true, threadId: created.threadId, sessionView: { open: true } });
  expect(w.spawnCount()).toBe(1);

  await expect(directChat.call(deviceA, "chat.direct.terminal.commit", {
    operation: ch3.binding.operation,
    scopeDigest: ch3.binding.scopeDigest,
    challenge: ch3.challenge,
    assertion: validAssertion,
  })).rejects.toMatchObject({ code: "control_changed" });
  expect(w.spawnCount()).toBe(1);

  // Close succeeds for authorized device.
  const closed = await directChat.call(deviceA, "chat.direct.terminal.close", { threadId: created.threadId });
  expect(closed).toMatchObject({ ok: true, closed: true, sessionView: { open: false, driver: "chat" } });
});
