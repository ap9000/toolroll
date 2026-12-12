import { inboxCaptureKey } from "../canvas-fixture.js";
import { randomUUID } from "node:crypto";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BrowserControlManager } from "../../src/browser-control.js";
import { BROWSER_FEATURE, CANVAS_FEATURE, CANVAS_WRITE_FEATURE } from "../../src/companion/daemon.js";
import { deriveMachineId, generateX25519KeyPair, NoiseIKpsk2Initiator } from "../../src/companion/noise.js";
import { generateEd25519KeyPair, signRelayToken } from "../../src/companion/relay-auth.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { resultDiffSchema, stepCardsSchema, workRowsSchema } from "../../src/contracts/engine-api.js";
import { CredentialBroker, domainMatchesOrigin } from "../../src/credential-broker.js";
import { isProtectedEnvName, PROTECTED_STORAGE, withoutProtectedEnv } from "../../src/protected-storage.js";
import { PhoneSocket, type PhoneSession } from "../companion-phone.js";
import { assertionPayload, registrationPayload, simulatedPasskey } from "../webauthn-test-support.js";
import { callRpcWithError, createE2EWorld, createMockCdp, freePort, HttpSession, seedCanvasCache } from "./harness.js";

const PASS = "e2e-companion-pass-12345";

describe("F8, F9 & F10 — Companion E2EE (Noise + Relay), Gate 1/2 Passkeys, Canvas v2 & Browser v1", () => {
  const world = createE2EWorld();
  let relayUrl = "";
  let baseUrl = "";
  let phonePort = 0;
  let admin: HttpSession;
  let taskId = "";
  let opBin = "";

  beforeAll(async () => {
    seedCanvasCache(world.home, world.repo);
    opBin = world.installFakeOp([
      { id: "itemapple12345", title: "Apple Developer", vault: "Work", urls: ["https://apple.com", "https://developer.apple.com"], username: "alex@example.com", password: "s3cr3t-p@ss-never-leaves", otp: "482910" },
      { id: "itemstripe1234", title: "Stripe", vault: "Work", urls: ["https://dashboard.stripe.com"], username: "billing@example.com", password: "stripe-secret-pw", otp: "112233" },
    ]);

    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);

    const relay = await world.startRelay();
    relayUrl = relay.url;
    phonePort = await freePort();
    const srv = await world.startServer({ phonePort, relayUrl });
    baseUrl = srv.baseUrl;
    admin = new HttpSession(baseUrl);
    await admin.login("owner", PASS);

    const add = await admin.postForm("/tasks/add", { title: "Companion E2E task", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(add.status).toBe(303);
    taskId = (add.headers.get("location") ?? "").replace(/^\/t\//, "");
  });

  afterAll(async () => { await world.cleanup(); });

  // ---- F8 Tier 1 & Tier 2: Canvas v2 over real serve Noise+Relay ----
  describe("F8 — Interactive Canvas v2 (real serve + Noise + Relay)", () => {
    let phone: PhoneSession;
    let projectId = "";
    let draftPinId = "";

    beforeAll(async () => {
      const pairing = await world.pairPhone(admin, PASS, "relay", "Canvas iPhone");
      phone = await pairing.connect();
    });

    afterAll(() => { phone?.wire.close(); });

    test("Tier 1 #1: device.hello advertises canvas/browser features and canvas.projects returns projectId", async () => {
      const hello = await phone.call("device.hello");
      expect(hello).toMatchObject({ ok: true, result: { features: expect.arrayContaining([CANVAS_FEATURE, CANVAS_WRITE_FEATURE, BROWSER_FEATURE]) } });

      const projs = await phone.call("canvas.projects") as { ok: true; result: { projects: Array<{ id: string; hasCanvas: boolean }> } };
      expect(projs.ok).toBe(true);
      expect(projs.result.projects.length).toBeGreaterThanOrEqual(1);
      projectId = projs.result.projects[0]!.id;
      expect(projectId).toMatch(/^p[0-9a-f]{16}$/);
    });

    test("Tier 1 #2: canvas.list returns ios surface", async () => {
      const listed = await phone.call("canvas.list", { project: projectId }) as { ok: true; result: { sections: Array<{ id: string }> } };
      expect(listed.ok).toBe(true);
      expect(listed.result.sections.map(s => s.id)).toContain("ios");
    });

    test("Tier 1 #3: canvas.screen.thumb and canvas.screen.image return valid base64 payloads", async () => {
      const thumb = await phone.call("canvas.screen.thumb", { project: projectId, screen: "app:ios/inbox", variant: "light" }) as { ok: true; result: { data: string; mime: string } };
      expect(thumb.ok).toBe(true);
      expect(Buffer.from(thumb.result.data, "base64").length).toBeGreaterThan(10);

      const img = await phone.call("canvas.screen.image", { project: projectId, screen: "app:ios/inbox", variant: "light", offset: 0, length: 65536 }) as { ok: true; result: { total: number; digest: string } };
      expect(img.ok).toBe(true);
      expect(img.result.total).toBeGreaterThan(10);
    });

    test("Tier 1 #4: canvas.pin.create (createTask=false) clamps out-of-bounds coords to [0.02, 0.98]", async () => {
      const draft = await phone.call("canvas.pin.create", { project: projectId, screen: "app:ios/inbox", variant: "light", key: await inboxCaptureKey(phone, projectId, "light"), x: -0.5, y: 1.5, body: "Tighten spacing", createTask: false }) as { ok: true; result: { pin: { id: string } } };
      expect(draft.ok).toBe(true);
      draftPinId = draft.result.pin.id;
      const pinDisk = JSON.parse(readFileSync(join(world.repo, ".youi", "requests", `${draftPinId}.json`), "utf8")) as { canvas: { xFrac: number; yFrac: number; isDraft: boolean } };
      expect(pinDisk.canvas.xFrac).toBe(0.02);
      expect(pinDisk.canvas.yFrac).toBe(0.98);
      expect(pinDisk.canvas.isDraft).toBe(true);
    });

    test("Tier 1 #5: canvas.pin.task files task and canvas.pin.status toggles done/filed", async () => {
      const filed = await phone.call("canvas.pin.task", { project: projectId, pin: draftPinId }) as { ok: true; result: { task: { id: string } } };
      expect(filed.ok).toBe(true);
      expect(filed.result.task.id).toBeTruthy();

      const addressed = await phone.call("canvas.pin.status", { project: projectId, pin: draftPinId, status: "addressed" });
      expect(addressed).toMatchObject({ ok: true, result: { pin: { status: "done" } } });
      const reopened = await phone.call("canvas.pin.status", { project: projectId, pin: draftPinId, status: "open" });
      expect(reopened).toMatchObject({ ok: true, result: { pin: { status: "filed" } } });
    });

    test("Tier 1 #6: canvas.pin.create (createTask=true) and canvas.capture.start/status return status", async () => {
      const withTask = await phone.call("canvas.pin.create", { project: projectId, screen: "app:ios/inbox", variant: "dark", key: await inboxCaptureKey(phone, projectId, "dark"), x: 0.4, y: 0.6, body: "Dark mode contrast", createTask: true }) as { ok: true; result: { task?: { id: string } } };
      expect(withTask.ok).toBe(true);
      expect(withTask.result.task?.id).toBeTruthy();

      const capStart = await phone.call("canvas.capture.start", { project: projectId, target: "web" });
      expect(capStart).toMatchObject({ ok: true, result: { status: expect.any(Object) } });
      const capStatus = await phone.call("canvas.capture.status", { project: projectId });
      expect(capStatus).toMatchObject({ ok: true, result: { status: expect.any(Object) } });
    });

    test.each([
      ["NaN coords refused with invalid_params", () => phone.call("canvas.pin.create", { project: projectId, screen: "app:ios/inbox", x: Number.NaN, y: 0.5, body: "nan" }), "invalid_params"],
      ["secret payload refused with secret_refused", () => phone.call("canvas.pin.create", { project: projectId, screen: "app:ios/inbox", x: 0.5, y: 0.5, body: `leak sk-ant-api03-${"a".repeat(32)}` }), "secret_refused"],
      [">4000 char body refused with too_long", () => phone.call("canvas.pin.create", { project: projectId, screen: "app:ios/inbox", x: 0.5, y: 0.5, body: "x".repeat(4001) }), "too_long"],
      ["missing project refused with not_found", () => phone.call("canvas.list", { project: "p0000000000000000" }), "not_found"],
      ["bad capture target refused with invalid_params", () => phone.call("canvas.capture.start", { project: projectId, target: "desktop" }), "invalid_params"],
      ["symlink pin inside .youi/requests refused with not_found", () => {
        const linkPin = "r-deadbeef01";
        symlinkSync("/etc/passwd", join(world.repo, ".youi", "requests", `${linkPin}.json`));
        return phone.call("canvas.pin.status", { project: projectId, pin: linkPin, status: "addressed" });
      }, "not_found"],
    ])("Tier 2 — %s", async (_label, invoke, expectedCode) => {
      expect(await invoke()).toMatchObject({ ok: false, code: expectedCode });
    });
  });

  // ---- F9 Tier 1 & Tier 2: Shared Browser Control + 1Password Broker ----
  describe("F9 — Shared Browser Control + Host-Side 1Password Broker", () => {
    describe("Tier 1 — Real Noise + BrowserControlManager + CredentialBroker", () => {
      let cdp: ReturnType<typeof createMockCdp>;
      let manager: BrowserControlManager;
      let broker: CredentialBroker;
      let sessionId = "";
      let sessionOrigin = "";

      beforeAll(async () => {
        cdp = createMockCdp("https://developer.apple.com/account");
        manager = new BrowserControlManager({
          home: () => world.home,
          launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }),
        });
        broker = new CredentialBroker({ opPath: () => opBin });
        const session = await manager.openSession({ profile: "work", url: "https://developer.apple.com/account" });
        sessionId = session.id;
        sessionOrigin = session.origin;
      });

      afterAll(() => { manager.closeAll(); });

      test("Tier 1 #1: browser.profiles over real Noise returns default, work, and personal profiles", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "Browser iPhone");
        const phone = await pairing.connect();
        await phone.call("device.hello");
        const profiles = await phone.call("browser.profiles") as { ok: true; result: { profiles: Array<{ id: string }>; onePasswordAvailable: boolean } };
        expect(profiles.ok).toBe(true);
        expect(profiles.result.profiles.map(p => p.id)).toEqual(expect.arrayContaining(["default", "work", "personal"]));
        phone.wire.close();
      });

      test("Tier 1 #2: BrowserControlManager openSession and frame return origin and JPEG data", async () => {
        expect(broker.isAvailable()).toBe(true);
        expect(sessionOrigin).toBe("https://developer.apple.com");
        const frame = await manager.frame(sessionId, 60, "human");
        expect(frame.mime).toBe("image/jpeg");
        expect(frame.origin).toBe("https://developer.apple.com");
      });

      test("Tier 1 #3: Accessibility snapshot masks password values", async () => {
        const snap = await manager.snapshot(sessionId);
        expect(snap.nodes[1]).toMatchObject({ name: "Password", value: "••••••" });
        expect(JSON.stringify(snap)).not.toContain("hunter2-secret");
      });

      test("Tier 1 #4: Human takeover lock blocks agent actBatch (takeover_active) and allows humanInput", async () => {
        manager.setTakeover(sessionId, true, "2FA");
        await expect(manager.actBatch(sessionId, [{ op: "click", ref: "e3" }], "agent")).rejects.toMatchObject({ code: "takeover_active" });
        await manager.humanInput(sessionId, { kind: "tap", x: 0.5, y: 0.5 });
      });

      test("Tier 1 #5: CredentialBroker.listMatching returns opaque metadata without secrets", async () => {
        const creds = await broker.listMatching(sessionOrigin);
        expect(creds).toHaveLength(1);
        expect(creds[0]).toMatchObject({ id: "itemapple12345", title: "Apple Developer", vault: "Work" });
        expect(JSON.stringify(creds)).not.toContain("s3cr3t-p@ss-never-leaves");
      });

      test("Tier 1 #6: fillCredential injects password into the focused field via CDP and clearing takeover resumes agent", async () => {
        const filled = await manager.fillCredential(sessionId, "itemapple12345", "password", broker, "human");
        expect(filled).toEqual({ ok: true, filled: "password", origin: "https://developer.apple.com" });
        expect(cdp.calls.some(c => c.method === "Runtime.callFunctionOn" && JSON.stringify(c.params["arguments"]).includes("s3cr3t-p@ss-never-leaves"))).toBe(true);
        manager.setTakeover(sessionId, false);
        expect((await manager.actBatch(sessionId, [{ op: "click", ref: "e3" }], "agent")).stepsRun).toBe(1);
      });
    });

    test.each([
      ["anti-phishing: badapple.com rejected for apple.com", () => { expect(domainMatchesOrigin("https://badapple.com", ["apple.com"])).toBe(false); }],
      ["anti-phishing: http://apple.com downgrade rejected", () => { expect(domainMatchesOrigin("http://apple.com", ["apple.com"])).toBe(false); }],
      ["anti-phishing: bare multi-label TLD co.uk rejected, localhost allowed", () => {
        expect(domainMatchesOrigin("https://evil.co.uk", ["co.uk"])).toBe(false);
        expect(domainMatchesOrigin("http://localhost:3000", ["localhost"])).toBe(true);
      }],
      ["browser.open rejects non-http/https schemes (file://, javascript:)", async () => {
        const cdp = createMockCdp();
        const mgr = new BrowserControlManager({ home: () => world.home, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
        await expect(mgr.openSession({ profile: "work", url: "file:///etc/passwd" })).rejects.toMatchObject({ code: "invalid_params" });
        await expect(mgr.openSession({ profile: "work", url: "javascript:alert(1)" })).rejects.toMatchObject({ code: "invalid_params" });
        mgr.closeAll();
      }],
      ["origin_blocked & origin_mismatch enforced on BrowserControlManager", async () => {
        const cdp = createMockCdp("https://developer.apple.com/account");
        const mgr = new BrowserControlManager({ home: () => world.home, launchSession: async () => ({ transport: cdp.transport, closeProcess: () => {} }) });
        mgr.setProfileAllowedOrigins("work", ["https://developer.apple.com"]);
        const s = await mgr.openSession({ profile: "work", url: "https://developer.apple.com/account" });
        await expect(mgr.actBatch(s.id, [{ op: "navigate", url: "https://evil.com" }], "agent")).rejects.toMatchObject({ code: "origin_blocked" });
        const broker = new CredentialBroker({ opPath: () => opBin });
        await expect(mgr.fillCredential(s.id, "itemstripe1234", "password", broker)).rejects.toMatchObject({ code: "origin_mismatch" });
        await expect(mgr.fillCredential(s.id, "../etc/passwd", "password", broker)).rejects.toMatchObject({ code: "invalid_params" });
        mgr.closeAll();
      }],
      ["protected-storage strips OP_/SLACK_/TELEGRAM_/DISCORD_/TEAMS_ env vars and names 1Password dirs", () => {
        expect(isProtectedEnvName("OP_SERVICE_ACCOUNT_TOKEN")).toBe(true);
        const clean = withoutProtectedEnv({ PATH: "/usr/bin", OP_SESSION_x: "secret", SLACK_BOT_TOKEN: "xoxb", SAFE: "1" });
        expect(clean).toEqual({ PATH: "/usr/bin", SAFE: "1" });
        expect(PROTECTED_STORAGE.some(p => p.app === "1Password")).toBe(true);
      }],
    ])("Tier 2 — %s", async (_label, fn) => { await fn(); });
  });

  // ---- F10 Tier 1 & Tier 2: Companion E2EE, Gate 1, Gate 2 Passkeys & Reference Relay ----
  describe("F10 — Noise_IKpsk2, Gate 1, Gate 2 Passkeys & Zero-Knowledge Relay", () => {
    const enrolledKey = simulatedPasskey("e2e-cred");

    describe("Tier 1 — Relay health, Gate 1 contract reads & Gate 2 passkey lifecycle", () => {
      let direct: Awaited<ReturnType<typeof world.pairPhone>>;
      let phone: PhoneSession;

      beforeAll(async () => {
        direct = await world.pairPhone(admin, PASS, "direct", "Gate2 iPhone");
        phone = await direct.connect();
      });

      afterAll(() => { phone?.wire.close(); });

      test("Tier 1 #1: Reference Relay /v1/health returns 200 ok", async () => {
        const health = await fetch(`http://127.0.0.1:${new URL(relayUrl).port}/v1/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toMatchObject({ ok: true });
      });

      test("Tier 1 #2: Direct pairing + device.hello + Gate 1 reads (work.rows, task.steps, task.diff) match contract shapes", async () => {
        expect(await phone.call("device.hello")).toMatchObject({ ok: true });
        const rows = await phone.call("work.rows") as { ok: true; result: unknown };
        expect(rows.ok).toBe(true);
        workRowsSchema.parse(rows.result);
        const steps = await phone.call("task.steps", { task: taskId }) as { ok: true; result: unknown };
        expect(steps.ok).toBe(true);
        stepCardsSchema.parse(steps.result);
        const diff = await phone.call("task.diff", { task: taskId }) as { ok: true; result: unknown };
        expect(diff.ok).toBe(true);
        resultDiffSchema.parse(diff.result);
      });

      test("Tier 1 #3: passkey.register.begin and passkey.register.finish enroll P-256 passkey", async () => {
        const begin = await phone.call("passkey.register.begin", {}) as { ok: true; result: { challenge: string } };
        expect(begin.ok).toBe(true);
        const finish = await phone.call("passkey.register.finish", {
          challenge: begin.result.challenge,
          ...registrationPayload(enrolledKey, begin.result.challenge),
          label: "Gate2 Key",
        });
        expect(finish).toMatchObject({ ok: true });
      });

      test("Tier 1 #4: approval.challenge + passkey.unlock opens timed lease window", async () => {
        const userHandle = derivePasskeyUserHandle(direct.qr.workspaceId, "owner");
        const unlockAsk = await phone.call("approval.challenge", { verb: "unlock" }) as { ok: true; result: { challenge: string } };
        expect(unlockAsk.ok).toBe(true);
        const unlocked = await phone.call("passkey.unlock", {
          challenge: unlockAsk.result.challenge,
          assertion: assertionPayload(enrolledKey, unlockAsk.result.challenge, userHandle),
          idempotencyKey: randomUUID(),
        });
        expect(unlocked).toMatchObject({ ok: true, result: { unlocked: true } });
      });

      test("Tier 1 #5: passkey.status reports registered=true and active freshUntil", async () => {
        const st = await phone.call("passkey.status") as { ok: true; result: { registered: boolean; freshUntil: string | null } };
        expect(st.ok).toBe(true);
        expect(st.result.registered).toBe(true);
        expect(st.result.freshUntil).toEqual(expect.any(String));
      });

      test("Tier 1 #6: passkey.lock clears lease and passkey.policy(0) tightens policy", async () => {
        expect(await phone.call("passkey.lock")).toMatchObject({ ok: true, result: { locked: true } });
        const st = await phone.call("passkey.status") as { ok: true; result: { freshUntil: string | null } };
        expect(st.ok).toBe(true);
        expect(st.result.freshUntil).toBeNull();
        expect(await phone.call("passkey.policy", { minutes: 0 })).toMatchObject({ ok: true, result: { policy: { minutes: 0 } } });
      });
    });

    test.each([
      ["low-order all-zero X25519 key in Noise msg1 is rejected", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "ZeroKey Phone");
        const wire = await PhoneSocket.open(`ws://127.0.0.1:${phonePort}/v1/direct?role=device&id=${encodeURIComponent(pairing.paired.deviceId)}`, null);
        const init = new NoiseIKpsk2Initiator({
          localStatic: generateX25519KeyPair(),
          remoteStaticPublicKey: Buffer.from(pairing.qr.macStaticPub, "base64url"),
          psk: pairing.paired.devicePsk,
          prologue: Buffer.from("bad"),
        });
        const badMsg1 = init.writeMessage1(Buffer.from("{}"));
        badMsg1.fill(0, 0, 32);
        await wire.send(badMsg1);
        const reply = await wire.next(1_500).catch(() => null);
        expect(reply).toBeNull();
        wire.close();
      }],
      ["replayed Noise msg1 is rejected", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "Replay Phone");
        const s1 = await pairing.connect();
        const msg1Copy = Buffer.from(s1.msg1);
        s1.wire.close();
        const w2 = await PhoneSocket.open(`ws://127.0.0.1:${phonePort}/v1/direct?role=device&id=${encodeURIComponent(pairing.paired.deviceId)}`, null);
        await w2.send(msg1Copy);
        const r = await w2.next(1_500).catch(() => null);
        expect(r).toBeNull();
        w2.close();
      }],
      ["unknown RPC route returns route_not_allowed", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "RouteGuard Phone");
        const s = await pairing.connect();
        await s.call("device.hello");
        expect(await s.call("system.shell.exec", {})).toEqual({ ok: false, code: "route_not_allowed" });
        s.wire.close();
      }],
      ["passkey.unlock refuses with approvals_window_off when policy window is 0", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "WindowOff Phone");
        const s = await pairing.connect();
        await s.call("device.hello");
        await s.call("passkey.policy", { minutes: 0 });
        const ask = await s.call("approval.challenge", { verb: "unlock" });
        if (ask.ok) {
          const ch = (ask.result as { challenge: string }).challenge;
          const res = await s.call("passkey.unlock", {
            challenge: ch,
            assertion: assertionPayload(simulatedPasskey("dummy"), ch, derivePasskeyUserHandle(pairing.qr.workspaceId, "owner")),
          });
          expect(res).toMatchObject({ ok: false, code: "approvals_window_off" });
        } else {
          expect(ask.code).toBe("approvals_window_off");
        }
        s.wire.close();
      }],
      ["active lease still refuses task.accept (publish) & task.land with useFreshSession=true and blocks land challenge", async () => {
        const pairing = await world.pairPhone(admin, PASS, "direct", "StepUp Phone");
        const s = await pairing.connect();
        await s.call("device.hello");
        const userHandle = derivePasskeyUserHandle(pairing.qr.workspaceId, "owner");
        const unlockAsk = await s.call("approval.challenge", { verb: "unlock" }) as { ok: true; result: { challenge: string } };
        expect(unlockAsk.ok).toBe(true);
        expect(await s.call("passkey.unlock", {
          challenge: unlockAsk.result.challenge,
          assertion: assertionPayload(enrolledKey, unlockAsk.result.challenge, userHandle),
          idempotencyKey: randomUUID(),
        })).toMatchObject({ ok: true, result: { unlocked: true } });

        const pubRes = await s.call("task.accept", {
          task: taskId, runId: 1, receiptDigest: "0".repeat(64),
          publish: true, useFreshSession: true, idempotencyKey: randomUUID(),
        });
        expect(pubRes).toEqual({ ok: false, code: "passkey_step_up_required" });

        const landRes = await callRpcWithError(s, "task.land", {
          task: taskId, key: "0".repeat(16), useFreshSession: true, idempotencyKey: randomUUID(),
        });
        expect(landRes).toMatchObject({ ok: false, code: "invalid_params", message: expect.stringMatching(/challenge is required/i) });

        expect(await s.call("approval.challenge", { verb: "land", task: taskId })).toEqual({ ok: false, code: "refused" });
        s.wire.close();
      }],
      ["Relay HTTP non-upgrade on /v1/connect returns 400 bad_request + Toolroll-Relay-Error header", async () => {
        const relayHttp = `http://127.0.0.1:${new URL(relayUrl).port}`;
        const r = await fetch(`${relayHttp}/v1/connect`);
        expect(r.status).toBe(400);
        expect(r.headers.get("toolroll-relay-error")).toBe("bad_request");
        expect(await r.json()).toEqual({ error: "bad_request" });
      }],
      ["Relay unauthenticated PUT /v1/machines/:id/devices returns 401 token_invalid", async () => {
        const relayUrlObj = new URL(relayUrl);
        const unknownId = deriveMachineId(generateEd25519KeyPair().publicKey);
        const r = await fetch(`http://127.0.0.1:${relayUrlObj.port}/v1/machines/${unknownId}/devices`, {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ devices: [] }),
        });
        expect(r.status).toBe(401);
        expect(r.headers.get("toolroll-relay-error")).toBe("token_invalid");
        expect(await r.json()).toEqual({ error: "token_invalid" });
      }],
      ["Relay signed PUT /v1/machines/:unknownId/devices returns 404 machine_unknown", async () => {
        const relayUrlObj = new URL(relayUrl);
        const unknownKey = generateEd25519KeyPair();
        const unknownId = deriveMachineId(unknownKey.publicKey);
        const path = `/v1/machines/${unknownId}/devices`;
        const tok = signRelayToken(unknownKey.privateKey, {
          role: "daemon", machineId: unknownId, aud: relayUrlObj.host, htm: "PUT", htu: path,
        });
        const r = await fetch(`http://127.0.0.1:${relayUrlObj.port}${path}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
          body: JSON.stringify({ devices: [] }),
        });
        expect(r.status).toBe(404);
        expect(r.headers.get("toolroll-relay-error")).toBe("machine_unknown");
        expect(await r.json()).toEqual({ error: "machine_unknown" });
      }],
    ])("Tier 2 — %s", async (_label, fn) => { await fn(); });
  });
});
