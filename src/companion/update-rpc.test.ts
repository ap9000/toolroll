/**
 * Paired-device Toolroll update RPCs (`update.status.v1`, `update.start.v1`, `update.cancel.v1`, `update.rollback.v1`)
 * and exact-attempt passkey binding (triage A51):
 * - Standing instance operators only; every mutating RPC requires a fresh, single-use `update` passkey assertion.
 * - Approvals windows (leases) are unconditionally refused.
 * - Every approval binds the exact attempt ID (`attemptId`) it approved — an approval for attempt N can NEVER
 *   apply to attempt N+1 (even with identical from/to/when), nor to a replayed request, nor across a TOCTOU swap
 *   between passkey verification and filesystem execution under `updateStateLock`.
 */
import { afterEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "../../test/toolroll-update-kit.js";
import { assertionPayload, registrationPayload, simulatedPasskey, type SimulatedPasskey } from "../../test/webauthn-test-support.js";
import { addApprover } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { lastCompletedUpdate, prepareRuntimeUpdate, readRuntimeUpdate, type RuntimeUpdateJournal } from "../toolroll-update.js";
import { cancelUpdate, requestUpdate, rollbackUpdate } from "../update-actions.js";
import { createCompanionActions, type CompanionActionHandlers } from "./actions.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, getPasskeyChallenge, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { createCompanionUpdate, type CompanionUpdateHandlers } from "./update.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const DEVICE_OP = "dev_1122334455667788";
const DEVICE_NON_OP = "dev_8877665544332211";
const RELEASE_070 = {
  version: "0.7.0",
  notes: "- **Update.**",
  url: "https://github.com/ap9000/toolroll/releases/tag/v0.7.0",
  security: false,
};

interface Harness {
  f: ReturnType<typeof fixture>;
  store: Store;
  actions: CompanionActionHandlers;
  update: CompanionUpdateHandlers;
  op: PairedDevicePrincipal;
  nonOp: PairedDevicePrincipal;
  opKey: SimulatedPasskey;
  nonOpKey: SimulatedPasskey;
  launched: string[];
  now: Date;
  currentVersion: string;
  setRelease: (rel: typeof RELEASE_070 | null) => void;
  setCurrent: (ver: string) => void;
  opHandle: () => Buffer;
  nonOpHandle: () => Buffer;
  sign: (challenge: string, key?: SimulatedPasskey, handle?: Buffer) => ReturnType<typeof assertionPayload>;
  close: () => void;
}

const openHarnesses: Harness[] = [];
afterEach(() => {
  for (const h of openHarnesses.splice(0)) h.close();
});

async function makeHarness(): Promise<Harness> {
  const f = fixture();
  // Open the fixture's real database via openStore so passkey tables and accounts live in the same stateDir.
  const store = openStore(f.databaseFile);
  const now = f.system.now();
  let currentVersion = "0.6.0";
  const launched: string[] = [];

  const setRelease = (rel: typeof RELEASE_070 | null) => {
    const cacheFile = join(f.stateDir, "latest-release.json");
    if (rel === null) {
      writeFileSync(cacheFile, JSON.stringify({ checkedAt: now.toISOString(), release: null }));
    } else {
      writeFileSync(cacheFile, JSON.stringify({ checkedAt: now.toISOString(), release: rel }));
    }
  };
  setRelease(RELEASE_070);

  const opAccount = addApprover(store, "alex", now);
  if (!opAccount.ok) throw Error("failed to add operator");
  const nonOpAccount = addApprover(store, "sam", now, { name: "alex", token: opAccount.token });
  if (!nonOpAccount.ok) throw Error("failed to add non-operator");
  store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = ?").run(JSON.stringify(["other-project"]), "sam");
  expect(store.isInstanceOperator("alex")).toBe(true);
  expect(store.isInstanceOperator("sam")).toBe(false);

  const identity = store.workspaceIdentity();
  const pairDevice = (deviceId: string, accountName: string, fill: number): PairedDevicePrincipal => {
    savePendingDevice(store.handle, {
      deviceId,
      accountName,
      deviceName: `${accountName}-iphone`,
      phoneStaticPub: Buffer.alloc(32, fill),
      deviceRelayPub: Buffer.alloc(32, fill + 1),
      devicePsk: Buffer.alloc(32, fill + 2),
      recoveryGeneration: identity.recoveryGeneration,
      accountGeneration: store.accountOf(accountName)!.generation,
      createdAt: now.toISOString(),
    });
    expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
    return {
      kind: "paired-device",
      deviceId,
      accountName,
      workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration,
      requestFromThisComputer: false,
    };
  };

  const op = pairDevice(DEVICE_OP, "alex", 11);
  const nonOp = pairDevice(DEVICE_NON_OP, "sam", 21);

  const runtime = {
    store,
    clock: () => now,
    evidenceRoot: f.stateDir,
    visible: () => true,
    familyOf: (id: string) => store.taskFamilyOf(id, null, true),
    runVisible: () => true,
    taskRepoOf: () => null,
    workAccess: () => ({ ok: true }) as never,
    liveCeiling: () => ({ repos: new Set<string>(), roots: new Set<string>() }),
    options: {
      updates: {
        get current() { return currentVersion; },
        dist: f.oldDist,
        method: { kind: "managed" as const, updateCommand: "toolroll update --yes" },
        launch: async ({ id }: { databaseFile: string; id: string }) => { launched.push(id); },
      },
    },
  } as unknown as CompanionReadRuntime;

  const actions = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac" });
  const update = createCompanionUpdate({ runtime });

  const opKey = simulatedPasskey();
  actions.openEnrollmentWindow("alex", DEVICE_OP);
  const opReg = await actions.passkeyRegisterBegin(op, {}) as { challenge: string };
  expect(await actions.passkeyRegisterFinish(op, { challenge: opReg.challenge, ...registrationPayload(opKey, opReg.challenge), label: "iPhone" })).toMatchObject({ ok: true });

  const nonOpKey = simulatedPasskey();
  actions.openEnrollmentWindow("sam", DEVICE_NON_OP);
  const nonOpReg = await actions.passkeyRegisterBegin(nonOp, {}) as { challenge: string };
  expect(await actions.passkeyRegisterFinish(nonOp, { challenge: nonOpReg.challenge, ...registrationPayload(nonOpKey, nonOpReg.challenge), label: "iPhone" })).toMatchObject({ ok: true });

  const opHandle = () => derivePasskeyUserHandle(identity.id, "alex");
  const nonOpHandle = () => derivePasskeyUserHandle(identity.id, "sam");

  const harness: Harness = {
    f,
    store,
    actions,
    update,
    op,
    nonOp,
    opKey,
    nonOpKey,
    launched,
    now,
    get currentVersion() { return currentVersion; },
    set currentVersion(v: string) { currentVersion = v; },
    setRelease,
    setCurrent: v => { currentVersion = v; },
    opHandle,
    nonOpHandle,
    sign: (challenge, key = opKey, handle = opHandle()) => assertionPayload(key, challenge, handle),
    close: () => { store.close(); f.close(); },
  };
  openHarnesses.push(harness);
  return harness;
}

function writeJournalPatch(stateDir: string, patch: Partial<RuntimeUpdateJournal>): RuntimeUpdateJournal {
  const file = join(stateDir, "toolroll-update.json");
  const current = JSON.parse(readFileSync(file, "utf8")) as RuntimeUpdateJournal;
  const next = { ...current, ...patch };
  writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
  return next;
}

/** Seeds a completed update journal on disk (both main journal and .last.json) with real backup files for rollback. */
function seedCompletedUpdate(f: ReturnType<typeof fixture>, id: string, fromVer: string, toVer: string, finishedAt: string): RuntimeUpdateJournal {
  const stageDir = join(f.stateDir, "staged-upgrades", `release-${toVer}-${id.slice(0, 8)}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const newDist = join(stageDir, "runtime", "dist");
  mkdirSync(newDist, { recursive: true, mode: 0o700 });
  writeFileSync(join(newDist, "bin.js"), `// ${toVer}`);
  const backupPath = join(stageDir, "orders.backup.db");
  const backupBytes = readFileSync(f.databaseFile);
  writeFileSync(backupPath, backupBytes);
  const backupHash = createHash("sha256").update(backupBytes).digest("hex");
  const journal: RuntimeUpdateJournal = {
    version: 1,
    id,
    kind: "update",
    stateDir: f.stateDir,
    databaseFile: f.databaseFile,
    stageDir,
    from: { version: fromVer, dist: f.oldDist },
    to: { version: toVer, dist: newDist },
    when: "now",
    at: null,
    actor: "alex",
    phase: "complete",
    detail: `Updated to ${toVer}.`,
    steps: [{ phase: "complete", at: finishedAt }],
    startedAt: finishedAt,
    updatedAt: finishedAt,
    finishedAt,
    backupPath,
    backupHash,
  };
  writeFileSync(join(stageDir, "update.json"), JSON.stringify(journal), { mode: 0o600 });
  writeFileSync(join(f.stateDir, "toolroll-update.json"), JSON.stringify(journal), { mode: 0o600 });
  writeFileSync(join(f.stateDir, "toolroll-update.last.json"), JSON.stringify(journal), { mode: 0o600 });
  return journal;
}

describe("iPhone update RPCs and exact-attempt passkey binding (A51)", () => {
  test("operator starts, escalates, and cancels with fresh live passkey bound to exact attempt; non-operators and leases are refused", async () => {
    const h = await makeHarness();

    // Non-operator refused on status and challenge.
    expect(() => h.update.status(h.nonOp)).toThrowError(/instance operator/i);
    await expect(Promise.resolve(h.actions.approvalChallenge(h.nonOp, {
      verb: "update", action: "start", from: "0.6.0", to: "0.7.0", when: "now",
    }))).rejects.toMatchObject({ code: "not_operator" });

    // Status shows 0.7.0 available.
    const status0 = h.update.status(h.op);
    expect(status0).toMatchObject({ state: "available", from: "0.6.0", to: "0.7.0", id: null });
    expect(status0.rollbackAttemptId ?? null).toBeNull();

    // Approvals window (lease) is unconditionally refused for updates even when unlocked.
    const unlock = await h.actions.approvalChallenge(h.op, { verb: "unlock" }) as { challenge: string };
    await h.actions.passkeyUnlock(h.op, { challenge: unlock.challenge, assertion: h.sign(unlock.challenge) });
    await expect(h.update.start(h.op, {
      when: "now", version: "0.7.0", useFreshSession: true,
    })).rejects.toMatchObject({ code: "passkey_required" });

    // Fresh start binds prior attemptId=null and starts attempt 1 (when-idle).
    const startCh = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "start", attemptId: null, from: "0.6.0", to: "0.7.0", when: "when-idle",
    }) as { challenge: string; freshApproved: boolean; binding: { attemptId: string | null } };
    expect(startCh.freshApproved).toBe(false);
    expect(startCh.binding.attemptId).toBeNull();

    const started = await h.update.start(h.op, {
      when: "when-idle", version: "0.7.0", attemptId: null,
      challenge: startCh.challenge, assertion: h.sign(startCh.challenge),
    });
    expect(started.ok).toBe(true);
    expect(h.launched).toHaveLength(1);
    const attempt1Id = started.status.id!;
    expect(attempt1Id).toMatch(/^[a-f0-9-]{36}$/);

    // Replaying the start challenge while attempt 1 is active is refused as stale.
    await expect(h.update.start(h.op, {
      when: "when-idle", version: "0.7.0", attemptId: null,
      challenge: startCh.challenge, assertion: h.sign(startCh.challenge),
    })).rejects.toMatchObject({ code: "stale" });

    // Move attempt 1 to waiting-for-idle, then cancel it with a passkey bound to attempt1Id.
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });
    const cancelCh = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "cancel", attemptId: attempt1Id, from: "0.6.0", to: "0.7.0",
    }) as { challenge: string; binding: { attemptId: string | null } };
    expect(cancelCh.binding.attemptId).toBe(attempt1Id);

    const cancelSig = h.sign(cancelCh.challenge);
    const cancelled = h.update.cancel(h.op, {
      to: "0.7.0", attemptId: attempt1Id,
      challenge: cancelCh.challenge, assertion: cancelSig,
    });
    expect(cancelled.ok).toBe(true);
    expect(cancelled.status.state).toBe("cancelled");
    expect(getPasskeyChallenge(h.store.handle, cancelCh.challenge)?.consumedAt).not.toBeNull();

    // Even if the journal returned to the exact same attemptId and cancellable phase, replaying the consumed
    // single-use challenge + assertion MUST be refused (`passkey_required`).
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });
    await expect(Promise.resolve().then(() => h.update.cancel(h.op, {
      to: "0.7.0", attemptId: attempt1Id,
      challenge: cancelCh.challenge, assertion: cancelSig,
    }))).rejects.toMatchObject({ code: "passkey_required" });
    expect(readRuntimeUpdate(h.f.stateDir)?.phase).toBe("waiting-for-idle");
  });

  test("stale-attempt replay: cancel approval for attempt N cannot cancel attempt N+1 with identical versions", async () => {
    const h = await makeHarness();

    // Prepare attempt N (waiting-for-idle, 0.6.0 -> 0.7.0).
    const attemptN = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN) throw Error(attemptN.refused);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    // Phone receives passkey challenge and signs approval specifically for attempt N.
    const chN = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "cancel", attemptId: attemptN.id, from: "0.6.0", to: "0.7.0",
    }) as { challenge: string; binding: { attemptId: string | null } };
    expect(chN.binding.attemptId).toBe(attemptN.id);
    const sigN = h.sign(chN.challenge);

    // Before the phone submits, attempt N is cancelled on the Mac and attempt N+1 starts with the SAME versions.
    expect(cancelUpdate({ stateDir: h.f.stateDir, now: h.now }).ok).toBe(true);
    const attemptN1 = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN1) throw Error(attemptN1.refused);
    expect(attemptN1.id).not.toBe(attemptN.id);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    // Replaying attempt N's signed approval (with or without explicit attemptId) MUST be refused as stale!
    await expect(Promise.resolve().then(() => h.update.cancel(h.op, {
      to: "0.7.0", attemptId: attemptN.id, challenge: chN.challenge, assertion: sigN,
    }))).rejects.toMatchObject({ code: "stale" });

    // Even if an attacker substitutes attemptN1.id in params while replaying sigN, binding mismatch MUST refuse as stale!
    await expect(Promise.resolve().then(() => h.update.cancel(h.op, {
      to: "0.7.0", attemptId: attemptN1.id, challenge: chN.challenge, assertion: sigN,
    }))).rejects.toMatchObject({ code: "stale" });

    // Even omitting attemptId in params while replaying sigN MUST refuse as stale!
    await expect(Promise.resolve().then(() => h.update.cancel(h.op, {
      to: "0.7.0", challenge: chN.challenge, assertion: sigN,
    }))).rejects.toMatchObject({ code: "stale" });

    // Attempt N+1 is completely untouched and still waiting-for-idle.
    expect(readRuntimeUpdate(h.f.stateDir)?.id).toBe(attemptN1.id);
    expect(readRuntimeUpdate(h.f.stateDir)?.phase).toBe("waiting-for-idle");
    expect(existsSync(join(attemptN1.stageDir, "cancel-request.json"))).toBe(false);
  });

  test("stale-attempt replay: escalate approval for attempt N cannot escalate attempt N+1 with identical versions", async () => {
    const h = await makeHarness();

    const attemptN = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN) throw Error(attemptN.refused);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    const chN = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "start", attemptId: attemptN.id, from: "0.6.0", to: "0.7.0", when: "now", escalate: true,
    }) as { challenge: string; binding: { attemptId: string | null; escalate: boolean } };
    expect(chN.binding.attemptId).toBe(attemptN.id);
    expect(chN.binding.escalate).toBe(true);
    const sigN = h.sign(chN.challenge);

    // Replace attempt N with attempt N+1 (identical versions and phase).
    expect(cancelUpdate({ stateDir: h.f.stateDir, now: h.now }).ok).toBe(true);
    const attemptN1 = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN1) throw Error(attemptN1.refused);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    // Replaying attempt N's escalate signature against attempt N+1 is refused as stale.
    await expect(h.update.start(h.op, {
      when: "now", version: "0.7.0", escalate: true, attemptId: attemptN1.id,
      challenge: chN.challenge, assertion: sigN,
    })).rejects.toMatchObject({ code: "stale" });

    expect(existsSync(join(attemptN1.stageDir, "escalate-request.json"))).toBe(false);
    expect(h.update.status(h.op).canEscalateNow).toBe(true);
  });

  test("stale-attempt replay: fresh start approved before attempt N cannot start after attempt N ran and cancelled", async () => {
    const h = await makeHarness();

    // User approves fresh start when no prior attempt exists (attemptId = null).
    const ch0 = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "start", attemptId: null, from: "0.6.0", to: "0.7.0", when: "now",
    }) as { challenge: string; binding: { attemptId: string | null } };
    expect(ch0.binding.attemptId).toBeNull();
    const sig0 = h.sign(ch0.challenge);

    // Meanwhile on the Mac, attempt N runs and is cancelled (so status is back to cancellable=false, same from/to).
    const attemptN = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN) throw Error(attemptN.refused);
    expect(cancelUpdate({ stateDir: h.f.stateDir, now: h.now }).ok).toBe(true);

    // Replaying the pre-attempt-N approval is refused as stale (prior attempt changed from null -> attemptN.id).
    await expect(h.update.start(h.op, {
      when: "now", version: "0.7.0", challenge: ch0.challenge, assertion: sig0,
    })).rejects.toMatchObject({ code: "stale" });
    expect(h.launched).toHaveLength(0);
    expect(readRuntimeUpdate(h.f.stateDir)?.id).toBe(attemptN.id);
  });

  test("stale-attempt replay: rollback approval for completed attempt N cannot roll back completed attempt N+1", async () => {
    const h = await makeHarness();
    h.setCurrent("0.7.0");
    h.setRelease(null);

    const idN = "11111111-1111-4111-8111-111111111111";
    const idN1 = "22222222-2222-4222-8222-222222222222";
    seedCompletedUpdate(h.f, idN, "0.6.0", "0.7.0", "2026-11-29T10:00:00.000Z");

    const statusN = h.update.status(h.op);
    expect(statusN.rollbackTo).toBe("0.6.0");
    expect(statusN.rollbackAttemptId).toBe(idN);

    // Challenge binds exact completed attempt idN.
    const chN = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "rollback", attemptId: idN, from: "0.7.0", to: "0.6.0",
    }) as { challenge: string; binding: { attemptId: string | null } };
    expect(chN.binding.attemptId).toBe(idN);
    const sigN = h.sign(chN.challenge);

    // Later, a new completed update attempt N+1 replaces .last.json (same from=0.6.0, to=0.7.0).
    seedCompletedUpdate(h.f, idN1, "0.6.0", "0.7.0", "2026-11-29T11:00:00.000Z");
    expect(lastCompletedUpdate(h.f.stateDir)?.id).toBe(idN1);

    // Replaying attempt N's rollback approval is refused as stale (whether params name idN, idN1, or omit attemptId).
    await expect(h.update.rollback(h.op, {
      to: "0.6.0", attemptId: idN, challenge: chN.challenge, assertion: sigN,
    })).rejects.toMatchObject({ code: "stale" });
    await expect(h.update.rollback(h.op, {
      to: "0.6.0", attemptId: idN1, challenge: chN.challenge, assertion: sigN,
    })).rejects.toMatchObject({ code: "stale" });
    expect(h.launched).toHaveLength(0);

    // Fresh approval bound to idN1 succeeds and launches rollback.
    const chN1 = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "rollback", attemptId: idN1, from: "0.7.0", to: "0.6.0",
    }) as { challenge: string; binding: { attemptId: string | null } };
    expect(chN1.binding.attemptId).toBe(idN1);
    const rolled = await h.update.rollback(h.op, {
      to: "0.6.0", attemptId: idN1, challenge: chN1.challenge, assertion: h.sign(chN1.challenge),
    });
    expect(rolled.ok).toBe(true);
    expect(h.launched).toHaveLength(1);
  });

  test("TOCTOU guard under filesystem locks: expectedAttemptId mismatch in update-actions refuses without touching attempt N+1", async () => {
    const h = await makeHarness();

    const attemptN = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN) throw Error(attemptN.refused);
    expect(cancelUpdate({ stateDir: h.f.stateDir, now: h.now }).ok).toBe(true);

    const attemptN1 = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN1) throw Error(attemptN1.refused);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    // Cancel targeting stale attemptN.id must fail with "stale" and leave attemptN1 untouched.
    const cancelRes = cancelUpdate({ stateDir: h.f.stateDir, now: h.now }, { expectedAttemptId: attemptN.id });
    expect(cancelRes).toMatchObject({ ok: false, error: "stale" });
    expect(readRuntimeUpdate(h.f.stateDir)?.id).toBe(attemptN1.id);
    expect(readRuntimeUpdate(h.f.stateDir)?.phase).toBe("waiting-for-idle");

    // Escalate targeting stale attemptN.id must fail with "stale" and write no escalate signal to attemptN1.
    const actDeps = {
      stateDir: h.f.stateDir,
      databaseFile: h.f.databaseFile,
      current: h.f.current,
      method: { kind: "managed" as const, updateCommand: "toolroll update --yes" },
      actor: "alex",
      now: h.now,
      launch: async () => { h.launched.push("unexpected"); },
      release: RELEASE_070,
    };
    const escRes = await requestUpdate(actDeps, {
      when: "now", version: "0.7.0", escalate: true, expectedAttemptId: attemptN.id,
    });
    expect(escRes).toMatchObject({ ok: false, error: "stale" });
    expect(existsSync(join(attemptN1.stageDir, "escalate-request.json"))).toBe(false);

    // Fresh start bound with expectedPriorId (escalate: false) while attemptN1 is STILL waiting must NOT silently
    // escalate attemptN1 — even when when === "now" and attemptN1 is escalatable (or targets a different version).
    const freshWhileWaiting = await requestUpdate(actDeps, {
      when: "now", version: "0.7.0", escalate: false, expectedPriorId: attemptN.id,
    });
    expect(freshWhileWaiting).toMatchObject({ ok: false, error: "stale" });
    expect(existsSync(join(attemptN1.stageDir, "escalate-request.json"))).toBe(false);
    expect(readRuntimeUpdate(h.f.stateDir)?.id).toBe(attemptN1.id);
    expect(readRuntimeUpdate(h.f.stateDir)?.phase).toBe("waiting-for-idle");
    expect(h.launched).toHaveLength(0);

    // Same race even when expectedPriorId is null (no prior attempt at approval time) while attemptN1 is waiting.
    const freshFromNullWhileWaiting = await requestUpdate(actDeps, {
      when: "now", version: "0.7.0", escalate: false, expectedPriorId: null,
    });
    expect(freshFromNullWhileWaiting).toMatchObject({ ok: false, error: "stale" });
    expect(existsSync(join(attemptN1.stageDir, "escalate-request.json"))).toBe(false);
    expect(readRuntimeUpdate(h.f.stateDir)?.phase).toBe("waiting-for-idle");
    expect(h.launched).toHaveLength(0);

    // Explicit escalation bound to attemptN1.id succeeds and writes the escalate signal for attemptN1.
    const escN1 = await requestUpdate(actDeps, {
      when: "now", version: "0.7.0", escalate: true, expectedAttemptId: attemptN1.id,
    });
    expect(escN1).toMatchObject({ ok: true, id: attemptN1.id });
    expect(existsSync(join(attemptN1.stageDir, "escalate-request.json"))).toBe(true);

    // Fresh start expecting prior=null when attemptN1 is saved (after cancelling N1) must still fail with "stale".
    expect(cancelUpdate({ stateDir: h.f.stateDir, now: h.now }, { expectedAttemptId: attemptN1.id }).ok).toBe(true);
    const startRes = await requestUpdate(actDeps, {
      when: "now", version: "0.7.0", expectedPriorId: null,
    });
    expect(startRes).toMatchObject({ ok: false, error: "stale" });
    expect(h.launched).toHaveLength(0);

    // Rollback expecting completed attempt idN when idN1 is the last completed update must fail with "stale".
    const idN = "33333333-3333-4333-8333-333333333333";
    const idN1 = "44444444-4444-4444-8444-444444444444";
    const seeded = seedCompletedUpdate(h.f, idN1, "0.6.0", "0.7.0", "2026-11-29T12:00:00.000Z");
    const rbRes = await rollbackUpdate(
      { ...actDeps, current: seeded.to },
      { expectedAttemptId: idN },
    );
    expect(rbRes).toMatchObject({ ok: false, error: "stale" });
    expect(h.launched).toHaveLength(0);
  });

  test("cross-action replay and revoked device are refused", async () => {
    const h = await makeHarness();
    const attemptN = prepareRuntimeUpdate({
      stateDir: h.f.stateDir, databaseFile: h.f.databaseFile, current: h.f.current,
      actor: "alex", version: "0.7.0", when: "when-idle", at: null,
    }, h.now);
    if ("refused" in attemptN) throw Error(attemptN.refused);
    writeJournalPatch(h.f.stateDir, { phase: "waiting-for-idle" });

    // Cancel challenge replayed on start(escalate) is refused with passkey_required.
    const cancelCh = await h.actions.approvalChallenge(h.op, {
      verb: "update", action: "cancel", attemptId: attemptN.id, from: "0.6.0", to: "0.7.0",
    }) as { challenge: string };
    await expect(h.update.start(h.op, {
      when: "now", version: "0.7.0", escalate: true, attemptId: attemptN.id,
      challenge: cancelCh.challenge, assertion: h.sign(cancelCh.challenge),
    })).rejects.toMatchObject({ code: "passkey_required" });

    // Revoking the paired device refuses even with a previously issued valid challenge.
    revokePairedDeviceRecord(h.store.handle, DEVICE_OP, h.now);
    await expect(Promise.resolve().then(() => h.update.cancel(h.op, {
      to: "0.7.0", attemptId: attemptN.id, challenge: cancelCh.challenge, assertion: h.sign(cancelCh.challenge),
    }))).rejects.toMatchObject({ code: "standing_revoked" });
  });
});
