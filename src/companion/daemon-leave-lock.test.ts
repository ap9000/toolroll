/**
 * A killed or crashed app never sends its leave-time lock. The Mac's safety net (ADR 0005): when a phone's last
 * authenticated session closes and it isn't back within the grace (2 minutes), its approvals window ends; a reconnect
 * within the grace keeps it. Timers run on a fake clock (the engine's `schedule` seam).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openStore, type Store } from "../store.js";
import { addApprover } from "../scope.js";
import { CompanionDaemonEngine, LEAVE_LOCK_GRACE_MS } from "./daemon.js";
import { EngineWire, PairingPhone, PhoneSession, type PairedPhone } from "../../test/companion-phone.js";

const cleared = vi.hoisted(() => [] as { accountName: string | undefined; deviceId: string | undefined }[]);
vi.mock("./passkey-gate.js", async importOriginal => {
  const real = await importOriginal<typeof import("./passkey-gate.js")>();
  return {
    ...real,
    clearPasskeyLeases: (store: Store, accountName?: string, deviceId?: string) => {
      cleared.push({ accountName, deviceId });
      real.clearPasskeyLeases(store, accountName, deviceId);
    },
  };
});

const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  cleared.length = 0;
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A fake clock for the engine's timers. */
function clock() {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  return {
    schedule: (fn: () => void, ms: number) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; },
    advance: (ms: number) => { now += ms; for (const t of timers.filter(one => one.live && one.at <= now)) { t.live = false; t.fn(); } },
    pending: () => timers.filter(one => one.live).length,
  };
}

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-leave-lock-"));
  dirs.push(dir);
  const store = openStore(join(dir, "toolroll.db"));
  stores.push(store);
  if (!addApprover(store, "owner", new Date()).ok) throw new Error("approver");
  const time = clock();
  const engine = new CompanionDaemonEngine({
    store, schedule: time.schedule,
    paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
    handlers: { deviceHello: p => ({ deviceId: p.deviceId }), workRows: () => ({}), taskSteps: () => ({}), taskDiff: () => ({}), taskApprovalRead: () => ({}), runWindowRead: () => ({}) },
  });
  const started = engine.startPairing("owner", "owner:s", store.accountOf("owner")!.generation);
  if (!started.ok) throw new Error(started.error);
  const pairing = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
  await pairing.ready();
  await engine.confirmPairing(started.qr.pairSessionId, "owner:s");
  const outcome = await pairing.answer(1);
  if (outcome === null || !outcome.ok) throw new Error("no outcome");
  const phone: PairedPhone = pairing.paired(outcome.result);
  await pairing.done(phone.deviceId);
  await pairing.answer(3);
  const connect = async () => {
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true });
    return s;
  };
  const mine = () => cleared.filter(one => one.deviceId === phone.deviceId);
  return { engine, time, phone, connect, mine };
}

describe("a phone that leaves without locking (killed, crashed) has its approvals window ended after the grace", () => {
  test("gone past the grace: its window ends; gone for less: nothing yet", async () => {
    const { time, connect, mine } = await harness();
    const session = await connect();
    session.wire.close();
    time.advance(LEAVE_LOCK_GRACE_MS - 1);
    expect(mine()).toEqual([]);
    time.advance(1);
    expect(mine()).toHaveLength(1);
    expect(time.pending()).toBe(0);
  });

  test("back within the grace (a network blip): its window stands", async () => {
    const { time, connect, mine } = await harness();
    (await connect()).wire.close();
    time.advance(LEAVE_LOCK_GRACE_MS / 2);
    const again = await connect();
    time.advance(LEAVE_LOCK_GRACE_MS * 2);
    expect(mine()).toEqual([]);
    // And when that session goes too, a fresh grace starts from then.
    again.wire.close();
    time.advance(LEAVE_LOCK_GRACE_MS);
    expect(mine()).toHaveLength(1);
  });

  test("a session that never said hello doesn't count as leaving (nothing to end)", async () => {
    const { engine, time, phone, mine } = await harness();
    const unproven = EngineWire.open(engine, "device", phone.deviceId);
    unproven.close();
    time.advance(LEAVE_LOCK_GRACE_MS * 2);
    expect(mine()).toEqual([]);
  });

  test("stopping the engine cancels pending leave-lock timers so a replacement engine's window isn't wiped", async () => {
    const { engine, time, connect, mine } = await harness();
    await connect();
    engine.handleRelayDisconnected();
    expect(time.pending()).toBe(0);
    time.advance(LEAVE_LOCK_GRACE_MS * 2);
    expect(mine()).toEqual([]);
  });
});
