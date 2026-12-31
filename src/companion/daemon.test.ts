/**
 * Engine mechanics (protocol §1.2, §3.7, review L3–L6, L10): downstream pacing keeps the wire in order, a phone's
 * ERROR ends its stream, a reused connection number never closes the new connection, the relay's PEER_OPEN is checked
 * and capped, a watch's synchronous records are delivered, and pairings expire, fail and are forgotten on time.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openStore, type Store } from "../store.js";
import { lastPhoneReachedLocally } from "../mac-permission-status.js";
import { addApprover } from "../scope.js";
import { phoneTerminal } from "../../test/phone-terminal.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";
import { derivePasskeyUserHandle } from "./webauthn.js";
import { createCompanionActions } from "./actions.js";
import type { CompanionReadRuntime } from "./reads.js";
import { FrameType, TokenBucket } from "./framing.js";
import { decodeRelayEnvelope, encodeRelayEnvelope, RelayOp } from "./relay-auth.js";
import { CompanionChatError, type CompanionChatHandlers } from "./chat.js";
import { UPLOAD_PART_BYTES } from "./attachments.js";
import { CompanionDaemonEngine, MAX_PEERS_PER_RELAY_LINK, PAIRED_DEVICE_WORK_ROUTES, WORK_FEATURE, PAIRING_TERMINAL_KEEP_MS, PAIRING_TTL_MS, type CompanionReadHandlers, type PeerLink } from "./daemon.js";
import { EngineWire, PairingPhone, PhoneSession, WIRE, type PairedPhone } from "../../test/companion-phone.js";

const dirs: string[] = [];
const stores: Store[] = [];
const engines: CompanionDaemonEngine[] = [];
afterEach(() => {
  vi.useRealTimers();
  // Engines first: a running engine's sweep reads its store, so it stops before the store closes.
  while (engines.length > 0) engines.pop()!.handleRelayDisconnected();
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const BINDING = "owner:s";
const FRAME = 13 + 60_000;

function engineOf(handlers: Partial<CompanionReadHandlers> = {}, extra: Partial<ConstructorParameters<typeof CompanionDaemonEngine>[0]> = {},
  makeTerminal?: (store: Store) => ReturnType<typeof phoneTerminal>) {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-companion-daemon-"));
  dirs.push(dir);
  const store = openStore(join(dir, "toolroll.db"));
  stores.push(store);
  if (!addApprover(store, "owner", new Date()).ok) throw new Error("approver");
  const terminal = makeTerminal?.(store);
  const engine = new CompanionDaemonEngine({
    ...(terminal && { terminals: terminal.handlers }),
    store,
    paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
    handlers: {
      deviceHello: p => ({ deviceId: p.deviceId }),
      workRows: () => ({ rows: [] }),
      taskSteps: () => ({ steps: [] }),
      taskDiff: () => ({ files: [] }),
      taskApprovalRead: () => ({ terms: [] }),
      runWindowRead: params => ({ big: "x".repeat(200_000), params }),
      ...handlers,
    },
    ...extra,
  });
  engines.push(engine);
  const start = () => {
    const started = engine.startPairing("owner", BINDING, store.accountOf("owner")!.generation);
    if (!started.ok) throw new Error(started.error);
    return started.qr;
  };
  const pair = async (project?: string): Promise<PairedPhone> => {
    const qr = start();
    const phone = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
    if (project) {
      await phone.ready("Studio", "mac-move-v1");
      expect(await engine.confirmPairing(qr.pairSessionId, BINDING)).toMatchObject({ ok: false });
    } else await phone.ready();
    await engine.confirmPairing(qr.pairSessionId, BINDING, project);
    const outcome = await phone.answer(1);
    if (outcome === null || !outcome.ok) throw new Error("no outcome");
    const paired = phone.paired(outcome.result);
    await phone.done(paired.deviceId);
    await phone.answer(3);
    return paired;
  };
  return { store, engine, start, pair, terminal };
}

describe("downstream pacing (§3.7)", () => {
  test("data frames wait for the buckets in one ordered queue; control frames go out at once; the wire stays in encryption order", async () => {
    vi.useFakeTimers();
    // One full frame per second per connection; the link's aggregate is roomy.
    const { engine, pair } = engineOf({}, { pacingPerConnection: { ratePerMin: FRAME * 60, burst: FRAME } });
    const phone = await pair();
    const link: Partial<PeerLink> = { pacing: new TokenBucket(100 * FRAME * 60, 100 * FRAME, Date.now()) };
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId, link));
    await s.open("device.hello");
    expect((await s.frame())?.type).toBe(FrameType.RES); // small, inside the burst
    vi.advanceTimersByTime(2_000); // refill
    const a = await s.open("run.window.read", { run: "1" }); // ~200 KB: 4 chunks + END
    const b = await s.open("work.rows"); // queued behind a
    await s.sendFrame({ type: FrameType.PING, streamId: 0, seq: 9, payload: Buffer.from("k") });
    const seen: string[] = [];
    const drain = async () => { for (let f = await s.frame(); f !== null; f = await s.frame()) seen.push(`${f.streamId}:${f.type}`); };
    await drain();
    for (let n = 0; n < 8; n++) { vi.advanceTimersByTime(1_000); await drain(); }
    const C = FrameType.CHUNK, E = FrameType.END, R = FrameType.RES, P = FrameType.PONG;
    expect(seen).toEqual([`${a}:${C}`, `0:${P}`, `${a}:${C}`, `${a}:${C}`, `${a}:${C}`, `${a}:${E}`, `${b}:${R}`]);
  });

  test("a direct link isn't paced", async () => {
    const { engine, pair } = engineOf({}, { pacingPerConnection: { ratePerMin: 60, burst: 1 } });
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true });
    expect(await s.call("run.window.read", { run: "1" })).toMatchObject({ ok: true });
  });
});

test("only a paired phone’s authenticated local connection counts for the Mac permission guide", async () => {
  const { engine, store, pair } = engineOf();
  const phone = await pair();
  const db = store.databaseFile()!;
  const lan = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId, { localNetwork: true }));
  expect(lastPhoneReachedLocally(db)).toBe(false);
  expect(await lan.call("device.hello")).toMatchObject({ ok: true });
  expect(lastPhoneReachedLocally(db)).toBe(true);
  expect(lastPhoneReachedLocally(db + ".other")).toBe(false);
  const hosted = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
  expect(await hosted.call("device.hello")).toMatchObject({ ok: true });
  expect(lastPhoneReachedLocally(db)).toBe(false);
});

describe("streams and links (L3–L6)", () => {
  test("a phone's ERROR ends its stream and releases what it was assembling (L3)", async () => {
    const { engine, pair } = engineOf();
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true });
    await s.sendFrame({ type: FrameType.REQ_CHUNK, streamId: 3, seq: 0, payload: Buffer.alloc(10_000, 0x20) });
    await s.sendFrame({ type: FrameType.ERROR, streamId: 3, seq: 0, payload: Buffer.from(JSON.stringify({ code: "cancelled", message: "" })) });
    // The assembly is gone: its END is a stray now, refused on that stream without ending the session.
    await s.sendFrame({ type: FrameType.END, streamId: 3, seq: 1, payload: Buffer.alloc(0) });
    const answer = await s.frame();
    expect(answer).toMatchObject({ type: FrameType.ERROR, streamId: 3 });
    expect(JSON.parse(answer!.payload.toString("utf8"))).toMatchObject({ code: "protocol_error" });
    expect(s.wire.closed).toBe(false);
  });

  test("a reused connection number replaces the old one locally and never closes the new one (L4)", () => {
    const { engine } = engineOf();
    const closes: string[] = [];
    const link: PeerLink = { id: "relay-x", send: () => {}, close: (connId, reason) => closes.push(`${connId}:${reason}`) };
    engine.openPeer(link, 5, "device", "dev_aaaaaaaaaaaaaaaa");
    engine.openPeer(link, 5, "device", "dev_bbbbbbbbbbbbbbbb");
    expect(closes).toEqual([]);
  });

  test("PEER_OPEN is checked like any input and a relay link carries at most 8 phones (L5)", async () => {
    const out: { op: number; connId: number; payload: Buffer }[] = [];
    const { engine } = engineOf({}, { sendToRelay: raw => out.push(decodeRelayEnvelope(raw)) });
    const open = (connId: number, meta: unknown) => engine.handleRelayEnvelope(encodeRelayEnvelope({ op: RelayOp.PEER_OPEN, connId, payload: Buffer.from(typeof meta === "string" ? meta : JSON.stringify(meta)) }));
    const closed = (connId: number) => out.filter(e => e.op === RelayOp.PEER_CLOSE && e.connId === connId).map(e => (JSON.parse(e.payload.toString("utf8")) as { reason: string }).reason);
    await open(1, { role: "daemon", id: "dev_a" });
    await open(2, { role: "device", id: "../etc" });
    await open(3, "{not json");
    await open(4, { role: "device", id: "x".repeat(129) });
    expect([1, 2, 3, 4].map(closed)).toEqual([["invalid_peer"], ["invalid_peer"], ["invalid_peer"], ["invalid_peer"]]);
    for (let n = 0; n < MAX_PEERS_PER_RELAY_LINK; n++) await open(10 + n, { role: "device", id: `dev_${n}` });
    expect(out.filter(e => e.op === RelayOp.PEER_CLOSE && e.connId >= 10)).toEqual([]);
    await open(99, { role: "device", id: "dev_ninth" });
    expect(closed(99)).toEqual(["too_many_peers"]);
  });

  test("records a watch emits (and its end) inside the subscribe call are delivered (L6)", async () => {
    const { engine, pair } = engineOf({
      runWatchSubscribe: (_p, _params, emit, end) => {
        emit(Buffer.from(JSON.stringify({ k: "say", n: 1 })));
        end?.();
        return { ok: true, unsubscribe: () => {} };
      },
    });
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true });
    const w = await s.open("run.watch.subscribe", { run: "1" });
    expect(await s.frame()).toMatchObject({ type: FrameType.CHUNK, streamId: w });
    expect(await s.frame()).toMatchObject({ type: FrameType.END, streamId: w });
  });
});

test("a paired phone can read What's new when advertised", async () => {
  const { engine, pair } = engineOf({
    taskSteps: (_p, _params, recovery) => ({ recovery: recovery === true }),
    whatsNew: (p, params) => ({ kind: p.kind, before: params["before"] }),
    runWatchSubscribe: () => ({ ok: true, unsubscribe: () => {} }),
  });
  const phone = await pair();
  const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
  expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: ["watches.v2", "whats-new.v1"] } });
  expect(await s.call("whats-new", { before: "0.9.202" })).toMatchObject({ ok: true, result: { kind: "paired-device", before: "0.9.202" } });
  expect(await s.call("task.steps")).toMatchObject({ result: { recovery: false } });
  const upgraded = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
  expect(await upgraded.call("device.hello", { features: ["task.recovery.v1"] })).toMatchObject({ result: { features: expect.arrayContaining(["task.recovery.v1"]) } });
  expect(await upgraded.call("task.steps")).toMatchObject({ result: { recovery: true } });
});

describe("lead chat routes (ADR 0006)", () => {
  const chat = (over: Partial<CompanionChatHandlers> = {}): CompanionChatHandlers => ({
    chatRead: () => ({ v: 1, key: "lead", messages: [] }),
    chatReorder: () => false,
    chatQueuedRemove: () => false,
    chatStop: () => false,
    chatNew: () => ({ ok: true, past: null }),
    chatSend: () => { throw new CompanionChatError("rate_limited", "You're sending quickly."); },
    chatCardConfirm: () => ({ card: 1, ok: true, state: "confirmed", said: "Done.", task: null, replayed: false }),
    chatCardDismiss: () => ({ card: 1, dismissed: true, replayed: false }),
    chatWatchSubscribe: () => ({ ok: true, unsubscribe: () => undefined }),
    ...over,
  });

  test("without chat handlers the routes are off and hello lists no feature", async () => {
    const { engine, pair } = engineOf();
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: [] } });
    expect(await s.call("chat.direct.start")).toMatchObject({ ok: false, code: "route_not_allowed" });
    expect(await s.call("chat.read", { thread: { kind: "lead" } })).toMatchObject({ ok: false, code: "route_not_allowed" });
    expect(await s.call("chat.send", { thread: { kind: "lead" }, text: "hi", idempotencyKey: "x" })).toMatchObject({ ok: false, code: "route_not_allowed" });
  });

  test("Direct Chat advertises one capability, dispatches only six paired calls and never ships", async () => {
    const { engine, pair } = engineOf({}, { directChat: { card: () => null, replyStatus: () => ({}), call: async (p, method) => ({ kind: p.kind, method }), lock: () => {} } });
    const peer = await pair("p" + "1".repeat(16));
    const mac = await PhoneSession.connect(peer, EngineWire.open(engine, "device", peer.deviceId));
    expect(await mac.call("device.hello", { features: ["passkey.act.v1", "terminals.v1"] })).toMatchObject({ ok: true, result: { features: ["mac.move.v1"] } });
    for (const method of ["work.rows", "chat.direct.move.seal", "chat.direct.send", "chat.direct.list", "passkey.register.begin", "workspace.events"])
      expect(await mac.call(method)).toMatchObject({ ok: false, code: "route_not_allowed" });
    expect(await mac.call("chat.direct.move.target")).toMatchObject({ ok: true });
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: ["chat.direct.v1", "chat.direct.queue.v1", "threads.live.v1"] } });
    for (const operation of ["start", "list", "read", "stop", "send", "diff"]) {
      const method = "chat.direct." + operation;
      expect(await s.call(method)).toMatchObject({ ok: true, result: { kind: "paired-device", method } });
    }
    expect(await s.call("chat.direct.move.receive")).toMatchObject({ ok: false, code: "route_not_allowed" });
    expect(await s.call("chat.direct.ship")).toMatchObject({ ok: false, code: "route_not_allowed" });
  });

  test("with them: hello says chat.v1, a refusal keeps its code, and a chat watch shares the four-watch cap with run watches", async () => {
    const { engine, pair } = engineOf({ runWatchSubscribe: () => ({ ok: true, unsubscribe: () => undefined }) }, { chat: chat() });
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: ["chat.v1", "chat.cards.v1", "chat.new.v1", "watches.v2"] } });
    expect(await s.call("chat.read", { thread: { kind: "lead" } })).toMatchObject({ ok: true, result: { key: "lead" } });
    expect(await s.call("chat.send", { thread: { kind: "lead" }, text: "hi", idempotencyKey: "x" })).toMatchObject({ ok: false, code: "rate_limited" });
    await s.open("run.watch.subscribe", { run: "1", file: "all" });
    await s.open("chat.watch.subscribe", { thread: { kind: "lead" } });
    await s.open("run.watch.subscribe", { run: "2", file: "all" });
    await s.open("chat.watch.subscribe", { thread: { kind: "task", task: "t-1" } });
    const fifth = await s.open("chat.watch.subscribe", { thread: { kind: "lead" } });
    const refused = await s.frame();
    expect(refused).toMatchObject({ type: FrameType.ERROR, streamId: fifth });
    expect(JSON.parse(refused!.payload.toString("utf8"))).toMatchObject({ code: "too_many_streams" });
  });

  test("a build watch, the lead chat watch and workspace.events are open at once and each delivers (hello says workspace.events.v1)", async () => {
    const emits: Record<string, (record: Buffer) => void> = {};
    const { engine, pair } = engineOf({
      runWatchSubscribe: (_p, params, emit) => { expect(params).toMatchObject({ file: "all" }); emits["run"] = emit; return { ok: true, unsubscribe: () => undefined }; },
      workspaceEvents: (_p, params, emit) => { expect(params).toEqual({ rooms: ["workspace", "chat"] }); emits["events"] = emit; return { ok: true, unsubscribe: () => undefined }; },
    }, { chat: chat({ chatWatchSubscribe: (_p, _params, emit) => { emits["chat"] = emit; return { ok: true, unsubscribe: () => undefined }; } }) });
    const phone = await pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: expect.arrayContaining(["workspace.events.v1", "watches.v2"]) } });
    const run = await s.open("run.watch.subscribe", { run: "1", file: "all" });
    const lead = await s.open("chat.watch.subscribe", { thread: { kind: "lead" } });
    const events = await s.open("workspace.events", { rooms: ["workspace", "chat"] });
    emits["run"]!(Buffer.from(JSON.stringify({ k: "say", t: ["building"], file: "sub" })));
    emits["chat"]!(Buffer.from(JSON.stringify({ k: "changed", thread: "lead", seq: 1 })));
    emits["events"]!(Buffer.from(JSON.stringify({ k: "change", room: "workspace" })));
    const seen = new Map<number, unknown>();
    for (let n = 0; n < 3; n++) {
      const frame = await s.frame();
      expect(frame).toMatchObject({ type: FrameType.CHUNK });
      seen.set(frame!.streamId, JSON.parse(frame!.payload.toString("utf8")));
    }
    expect(seen.get(run)).toMatchObject({ k: "say", file: "sub" });
    expect(seen.get(lead)).toMatchObject({ k: "changed" });
    expect(seen.get(events)).toEqual({ k: "change", room: "workspace" });
  });

  test("attachment routes answer only when the chat handlers carry them: hello then says chat.attach.v1, and a whole part fits its frame", async () => {
    const plain = engineOf({}, { chat: chat() });
    const phone = await plain.pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(plain.engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: ["chat.v1", "chat.cards.v1", "chat.new.v1"] } });
    expect(await s.call("chat.upload.begin", {})).toMatchObject({ ok: false, code: "route_not_allowed" });
    expect(await s.call("chat.attachment.read", { id: "a".repeat(32) })).toMatchObject({ ok: false, code: "route_not_allowed" });
    const parts: number[] = [];
    const attachments: NonNullable<CompanionChatHandlers["attachments"]> = {
      uploadBegin: () => ({ uploadId: "u".repeat(32), partBytes: UPLOAD_PART_BYTES, received: 0, attachment: null }),
      uploadPart: (_principal, params) => { parts.push(Buffer.from(String(params["data"]), "base64").length); return { received: parts.at(-1) }; },
      uploadFinish: () => { throw new CompanionChatError("photo_metadata", "That photo still carries its details."); },
      uploadCancel: () => ({ cancelled: true }),
      attachmentRead: async () => ({ sha256: "0".repeat(64), bytes: 1, mime: "image/jpeg", offset: 0, length: 1, data: "AA==" }),
    };
    const full = engineOf({}, { chat: chat({ attachments }) });
    const other = await full.pair();
    const t = await PhoneSession.connect(other, EngineWire.open(full.engine, "device", other.deviceId));
    expect(await t.call("device.hello")).toMatchObject({ ok: true, result: { features: ["chat.v1", "chat.cards.v1", "chat.new.v1", "chat.attach.v1"] } });
    const data = Buffer.alloc(UPLOAD_PART_BYTES, 7).toString("base64");
    expect(await t.call("chat.upload.part", { uploadId: "u".repeat(32), offset: 0, data })).toMatchObject({ ok: true, result: { received: UPLOAD_PART_BYTES } });
    expect(parts).toEqual([UPLOAD_PART_BYTES]);
    expect(await t.call("chat.upload.finish", { uploadId: "u".repeat(32) })).toMatchObject({ ok: false, code: "photo_metadata" });
    expect(await t.call("chat.attachment.read", { id: "a".repeat(32) })).toMatchObject({ ok: true, result: { mime: "image/jpeg" } });
  });
});

describe("pairing deadlines and lifetime (§1.2, L10)", () => {
  test("a socket past message 2 that never sends pair.ready is closed after 10 s; the pairing is untouched", async () => {
    vi.useFakeTimers();
    const { engine, start } = engineOf();
    const qr = start();
    const phone = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
    vi.advanceTimersByTime(WIRE.pairing.readyDeadlineMs - 1);
    expect(phone.wire.closed).toBe(false);
    vi.advanceTimersByTime(2);
    expect(phone.wire.closed).toBe(true);
    expect(phone.wire.closeReason).toBe("pair_ready_timeout");
    expect(engine.pairingView(qr.pairSessionId, BINDING)?.status).toBe("awaiting_ready");
  });

  test("a code that expires while the phone waits: the phone is told, the view says expired, and a minute later it's gone", async () => {
    const clock = { now: Date.parse("2026-11-27T10:00:00.000Z") };
    const { engine, start } = engineOf({}, { nowMs: () => clock.now });
    const qr = start();
    const phone = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
    await phone.ready();
    clock.now += PAIRING_TTL_MS + 1;
    engine.sweepDeadlines();
    expect(await phone.answer(1)).toEqual({ ok: false, code: "pairing_expired" });
    expect(engine.pairingView(qr.pairSessionId, BINDING)).toMatchObject({ status: "expired", confirmCode: null });
    clock.now += PAIRING_TERMINAL_KEEP_MS + 1;
    engine.sweepDeadlines();
    expect(engine.pairingView(qr.pairSessionId, BINDING)).toBeNull();
  });

  test("the attached phone leaving before the owner confirms fails the pairing (it can't be confirmed any more)", async () => {
    const { engine, start } = engineOf();
    const qr = start();
    const phone = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
    await phone.ready();
    phone.wire.close();
    expect(engine.pairingView(qr.pairSessionId, BINDING)).toMatchObject({ status: "failed", error: "The iPhone disconnected. Pair again." });
    expect((await engine.confirmPairing(qr.pairSessionId, BINDING)).ok).toBe(false);
  });

  test("a new QR for the same session cancels the previous pairing and tells its phone", async () => {
    const { engine, start } = engineOf();
    const qr = start();
    const phone = await PairingPhone.scan(qr, EngineWire.open(engine, "pair", qr.pairSessionId));
    await phone.ready();
    start();
    expect(await phone.answer(1)).toEqual({ ok: false, code: "pairing_cancelled" });
    expect(engine.pairingView(qr.pairSessionId, BINDING)).toBeNull();
  });
});

describe("the deadline sweep never takes the process down", () => {
  test("a sweep whose store was closed stops itself instead of throwing from its timer", async () => {
    const { store, engine, pair } = engineOf();
    const phone = await pair();
    // A connected phone: the sweep re-reads its standing from the store every pass.
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await s.open("device.hello");
    await s.frame();
    vi.useFakeTimers();
    engine.handleRelayDisconnected(); // stop the real-timer sweep, then arm one under fake timers
    const again = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId));
    await again.open("device.hello");
    await again.frame();
    store.close();
    stores.splice(stores.indexOf(store), 1);
    // Before the fix the timer's callback threw "database is not open" — an uncaught exception in production.
    expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
    // And it fails closed: the phone whose standing can no longer be read is disconnected, not left on unchecked.
    expect(again.wire.closed).toBe(true);
  });
});

describe("work routes (New task, send back: companion/work.ts)", () => {
  test("off without work handlers; with them hello says work.v1, each route reaches them and a refusal keeps its code", async () => {
    const off = engineOf();
    const phoneOff = await off.pair();
    const quiet = await PhoneSession.connect(phoneOff, EngineWire.open(off.engine, "device", phoneOff.deviceId));
    expect(await quiet.call("device.hello")).toMatchObject({ ok: true, result: { features: [] } });
    for (const method of PAIRED_DEVICE_WORK_ROUTES) expect(await quiet.call(method, {})).toMatchObject({ ok: false, code: "route_not_allowed" });
    const seen: string[] = [];
    const on = engineOf({}, { work: { call: async (principal, method) => {
      seen.push(`${principal.accountName}:${method}`);
      if (method === "task.create") throw Object.assign(new Error("Only approvers start or send back work."), { code: "not_approver" });
      return { ok: method };
    } } });
    const phone = await on.pair();
    const s = await PhoneSession.connect(phone, EngineWire.open(on.engine, "device", phone.deviceId));
    expect(await s.call("device.hello")).toMatchObject({ ok: true, result: { features: [WORK_FEATURE, "work.v2", "new-task.v1", "lists.v1", "roadmap.v1"] } });
    expect(await s.call("task.projects", {})).toMatchObject({ ok: true, result: { ok: "task.projects" } });
    expect(await s.call("task.create", {})).toMatchObject({ ok: false, code: "not_approver" });
    const methods = [
      "lead.pins.read", "lead.pins.set", "lead.pins.reorder", "lead.crew.read",
      "crew.board.list", "crew.board.read", "crew.board.thread", "crew.board.spend",
      "crew.board.configure", "crew.board.post", "crew.board.reply", "crew.board.resolve",
      "crew.board.redirect", "crew.board.stop",
      "task.workflows", "task.workflows.save", "task.replan", "task.decline", "list.preferences", "list.set", "task.archive", "task.delete", "task.restore"];
    for (const method of methods) {
      expect(await s.call(method, { task: "t-plan", note: "Please reconsider.", idempotencyKey: "00000000-0000-4000-8000-000000000001" }))
        .toMatchObject({ ok: true, result: { ok: method } });
    }
    expect(seen).toEqual(["owner:task.projects", "owner:task.create", ...methods.map(method => "owner:" + method)]);
  });

  test("filing a task says whether the phone's app reads a task sent to the Lead; an older app never said so", async () => {
    const on = engineOf({}, { work: { call: async (_principal, _method, _params, reads) => ({ queued: reads?.queued }) } });
    const phone = await on.pair();
    const connect = async (features?: string[]) => {
      const s = await PhoneSession.connect(phone, EngineWire.open(on.engine, "device", phone.deviceId));
      expect(await s.call("device.hello", features && { features })).toMatchObject({ ok: true });
      return s.call("task.create", {});
    };
    expect(await connect()).toMatchObject({ ok: true, result: { queued: false } });
    expect(await connect(["passkey.act.v1", "task.recovery.v1"])).toMatchObject({ result: { queued: false } });
    expect(await connect(["task.queued.v1"])).toMatchObject({ result: { queued: true } });
  });
});

test("hosted terminal saturation and late input leave workspace, Lead and run watches alive", async () => {
  let now = Date.now();
  const clock = () => new Date(now);
  const sources = new Map<string, (data: Buffer) => void>();
  const watch: NonNullable<CompanionReadHandlers["runWatchSubscribe"]> = (_p, params, emit) => {
    const id = String(params.watch);
    sources.set(id, emit);
    return { ok: true, unsubscribe() { sources.delete(id); } };
  };
  const { store, engine, pair, terminal } = engineOf({ runWatchSubscribe: watch, workspaceEvents: watch },
    { nowMs: () => now, chat: { chatWatchSubscribe: watch } as CompanionChatHandlers }, store => phoneTerminal(store, clock));
  const f = terminal!;
  try {
    const phone = await pair(), relay = "wss://relay.example.test";
    const pacing = new TokenBucket(12e6, 3e6, now);
    const wire = EngineWire.open(engine, "device", phone.deviceId, { relay, pacing });
    const s = await PhoneSession.connect(phone, wire);
    const p = { kind: "paired-device", accountName: "owner", deviceId: phone.deviceId, workspaceId: phone.qr.workspaceId,
      recoveryGeneration: phone.recoveryGeneration, requestFromThisComputer: false } as const;
    f.enable(relay, "owner");
    f.change(p, "control", relay);
    const handle = derivePasskeyUserHandle(p.workspaceId, p.accountName), key = simulatedPasskey();
    await enrollAndUnlock(createCompanionActions({ runtime: { store, clock } as CompanionReadRuntime,
      workspaceLabel: () => "Studio" }), p, key, handle);
    const { id } = await f.host.start({ name: p.accountName, generation: store.accountOf(p.accountName)!.generation }, f.repo, "shell");
    await s.call("device.hello", { features: ["terminals.v1"] });
    const ids = new Map<string, number>();
    for (const method of ["workspace.events", "chat.watch.subscribe", "run.watch.subscribe"])
      ids.set(method, await s.open(method, { watch: method }));
    expect(sources.size).toBe(3);
    const sid = await s.open("terminal.attach.v1", { terminal: id });
    await vi.waitFor(() => expect(wire.pending).toBe(3));
    const { attachment } = JSON.parse((await s.frame())!.payload.subarray(1).toString());
    await s.frame();
    await s.frame();
    const challenge = await s.call("terminal.challenge.v1", { action: "control", terminal: id, attachment, epoch: 1 });
    if (!challenge.ok) throw Error(challenge.code);
    const signed = challenge.result as { challenge: string; binding: { operation: string; scopeDigest: string } };
    const commit = await s.call("terminal.commit.v1", { operation: signed.binding.operation, scopeDigest: signed.binding.scopeDigest,
      challenge: signed.challenge, assertion: assertionPayload(key, signed.challenge, handle) });
    expect(commit).toMatchObject({ result: { outcome: "controlled" } });
    const input = async (seq: number, kind: number, data: Buffer) => {
      const header = Buffer.alloc(25);
      header[0] = kind;
      Buffer.from(attachment, "hex").copy(header, 1);
      header.writeBigUInt64BE(2n, 17);
      await s.sendFrame({ type: FrameType.TERM_IN, streamId: sid, seq, payload: Buffer.concat([header, data]) });
    };
    await input(1, 2, Buffer.from([0, 90, 0, 30]));
    expect((await s.frame())?.payload[0]).toBe(6);
    expect((await s.frame())?.payload[0]).toBe(7);
    await input(2, 1, Buffer.from("once"));
    expect((await s.frame())?.payload[0]).toBe(7);
    let seq = 7;
    const progress = async (round: number, extra = 0) => {
      for (const [method, emit] of sources) {
        const streamId = ids.get(method)!;
        for (let i = 0; i < 8; i++) {
          emit(Buffer.from("record"));
          expect(await s.frame()).toMatchObject({ streamId, type: FrameType.CHUNK, seq: round * 8 + i + extra });
        }
        await s.credit(streamId, 8);
      }
    };
    // 32 seconds of continuous output with the real Noise session and all four slots.
    for (let round = 0; round < 32; round++) {
      for (let i = 0; i < 8; i++) {
        now += 125;
        f.output("redraw");
        expect(await s.frame()).toMatchObject({ streamId: sid, type: FrameType.CHUNK, seq: seq++ });
      }
      await s.credit(sid, 8);
      await progress(round);
    }
    // Empty the shared downstream bucket, queue two records per watch, then
    // refill. The second terminal record waits for the other three streams.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      pacing.take(pacing.available(now), now);
      for (let i = 0; i < 2; i++) {
        now += 5;
        pacing.take(pacing.available(now), now);
        f.output("redraw");
        for (const emit of sources.values()) emit(Buffer.from("record"));
      }
      expect(wire.pending).toBe(0);
      now += 1000;
      vi.advanceTimersByTime(1000);
      const order = [];
      while (wire.pending) order.push((await s.frame())!.streamId);
      expect(order).toEqual([sid, ...ids.values(), sid, ...ids.values()]);
    } finally { vi.useRealTimers(); }
    // Force the daemon's mirror past exhaustion, including crossing credit and input.
    const ping = { type: FrameType.PING, streamId: 0, seq: 9, payload: Buffer.alloc(0) };
    for (let i = 0; i < 121; i++) {
      await s.sendFrame(ping);
      expect((await s.frame())?.type).toBe(FrameType.PONG);
    }
    await input(3, 1, Buffer.from("late"));
    expect(await s.frame()).toMatchObject({ type: FrameType.ERROR, streamId: sid });
    await input(3, 1, Buffer.from("late"));
    await s.credit(sid, 8);
    await progress(32, 2);
    await s.cancel(ids.get("chat.watch.subscribe")!);
    expect(sources.has("chat.watch.subscribe")).toBe(false);
    await progress(33, 2);
    expect(f.host.viewerCount(id)).toBe(0);
    expect(f.input).toEqual(["once"]);
    expect(wire.closed).toBe(false);
    expect(await s.call("terminal.list.v1")).toMatchObject({ ok: true });
  } finally { await f.stop(); }
});

test("an operator phone watches over its relay and confirms only increases in Settings", async () => {
  const now = Date.parse("2026-12-15T00:00:00Z");
  const clock = () => new Date(now);
  const { store, engine, pair, terminal } = engineOf({}, { nowMs: () => now }, store => phoneTerminal(store, clock));
  const f = terminal!;
  try {
    const phone = await pair(), relay = "wss://relay.example.test";
    const s = await PhoneSession.connect(phone, EngineWire.open(engine, "device", phone.deviceId, { relay }));
    f.enable(relay, "owner");
    const p = { kind: "paired-device", accountName: "owner", deviceId: phone.deviceId, workspaceId: phone.qr.workspaceId,
      recoveryGeneration: phone.recoveryGeneration, requestFromThisComputer: false } as const;
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(p.workspaceId, p.accountName);
    await enrollAndUnlock(createCompanionActions({ runtime: { store, clock } as CompanionReadRuntime,
      workspaceLabel: () => "Studio" }), p, key, handle);
    const { id } = await f.host.start({ name: p.accountName, generation: store.accountOf(p.accountName)!.generation }, f.repo, "shell");
    expect(await s.call("device.hello", { features: ["terminals.v1"] })).toMatchObject({
      result: { features: expect.arrayContaining(["terminal.settings.v1"]) },
    });
    const settings = async () => {
      const read = await s.call("terminal.settings.v1");
      if (!read.ok) throw Error(read.code);
      return read.result as { device: string; principal: string; revision: number; level: string; relay: string };
    };
    const initial = await settings();
    expect(initial).toMatchObject({ device: phone.deviceId, revision: 0, level: "watch", relay });
    expect(await s.call("terminal.list.v1")).toMatchObject({ result: { terminals: [{ terminal: id, control: false }] } });
    const edit = (row: typeof initial, level: string) => ({ device: row.device, principal: row.principal, revision: row.revision,
      before: row.level, previousRelay: row.relay, level, relay: level === "off" ? "" : relay, exceptions: {} });
    expect(await s.call("terminal.save.v1", { edit: edit(initial, "off") })).toMatchObject({ result: { saved: true } });
    expect(await s.call("terminal.list.v1")).toMatchObject({ result: { accessOff: true, terminals: [] } });
    const watch = edit(await settings(), "watch");
    const request = await s.call("terminal.save.v1", { edit: watch });
    if (!request.ok) throw Error(request.code);
    const { approval } = request.result as { approval: { challenge: string } };
    expect((await settings()).level).toBe("off");
    expect(await s.call("terminal.save.v1", { edit: watch, challenge: approval.challenge,
      assertion: assertionPayload(key, approval.challenge, handle) })).toMatchObject({ result: { saved: true } });
    expect(f.handlers.access.read(p, relay, f.project()).level).toBe("watch");
  } finally { await f.stop(); }
});
