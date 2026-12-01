/** The relay core's connect step (relay-core.ts RelayRoom.connect) over a memory host, in both shells' timings: the
 * hosted relay accepts after awaiting its decision, the reference relay later still (after the WebSocket handshake). Racing decisions must never admit past the room's cap or give two daemons one epoch. */
import { describe, expect, test } from "vitest";
import { deriveMachineId } from "./noise.js";
import { generateEd25519KeyPair, signRelayToken } from "./relay-auth.js";
import { acceptWith, admissionTarget, CLOSE, LIMITS, maxUses, OP, parseToken, principalOf, RelayReplayCache, RelayRoom, type MachineRow, type SocketState } from "./relay-core.js";

type FakeSocket = { id: number; open: boolean; closed: { code: number; reason: string } | null };
type Decided = Awaited<ReturnType<RelayRoom<FakeSocket>["connect"]>>;

function room() {
  const key = generateEd25519KeyPair();
  const machineId = deriveMachineId(key.publicKey);
  const row: MachineRow = { machineId, pub: key.publicKey.toString("base64url"), epoch: 0, nextConnId: 0 };
  const devices = new Map<string, { privateKey: Buffer; pub: string; revoked?: true }>();
  const sent: Array<{ to: FakeSocket; op: number }> = [];
  const sockets = new Map<FakeSocket, SocketState>();
  const replay = new RelayReplayCache();
  let next = 0, deleted = false;
  const relay = new RelayRoom<FakeSocket>({
    now: () => Date.now(), publicHost: () => "relay.test", log: () => {},
    // A fresh row on every read, as the hosted relay's SQLite gives it (the reference relay hands out its live object).
    machine: () => deleted ? null : { ...row },
    deviceKey: id => { const one = devices.get(id); return one === undefined ? null : { pub: one.pub, revoked: one.revoked === true }; },
    removeDevice: id => { const one = devices.get(id); if (one !== undefined) one.revoked = true; },
    putDevice: (id, pub) => { const one = devices.get(id); devices.set(id, { privateKey: Buffer.alloc(0), pub }); return one !== undefined && one.pub !== pub ? "rekeyed" : "ok"; },
    replaceDevices: () => ({ gone: new Set(), rekeyed: new Set() }),
    consumeJti: (parsed, jti, exp) => replay.consume(principalOf(parsed), jti, exp, maxUses(parsed.role), Math.floor(Date.now() / 1000)),
    daemonOpened: epoch => { row.epoch = epoch; },
    takeConnId: () => ++row.nextConnId,
    deleteRoom: () => { deleted = true; },
    sockets: function* (role) { for (const entry of sockets) if ((entry[1].role === "daemon") === (role === "daemon")) yield entry; },
    isOpen: ws => ws.open,
    send: (to, data) => { sent.push({ to, op: data[0]! }); },
    close: (ws, code, reason) => { ws.open = false; ws.closed ??= { code, reason }; },
    save: (ws, att) => { sockets.set(ws, att); },
  }, { phoneFirstFrameMs: 10_000, phoneIdleMs: 90_000, daemonSilenceMs: 60_000 });
  const daemonToken = () => signRelayToken(key.privateKey, { role: "daemon", machineId, aud: "relay.test" });
  const phoneToken = (deviceId: string) => {
    const phone = generateEd25519KeyPair();
    devices.set(deviceId, { privateKey: phone.privateKey, pub: phone.publicKey.toString("base64url") });
    return signRelayToken(phone.privateKey, { role: "device", machineId, deviceId, aud: "relay.test" });
  };
  const decide = (token: string) => relay.connect(parseToken(token));
  const accept = (decided: Decided): FakeSocket | null => {
    if ("refusal" in decided) return null;
    const ws: FakeSocket = { id: ++next, open: true, closed: null };
    decided.accept(ws);
    return ws;
  };
  /** An admission call the Mac signs (relay-core.ts RelayRoom.admission). */
  const admin = (method: "DELETE" | "POST", path: string, body: Record<string, unknown> | null = null) =>
    relay.admission(admissionTarget(method, path)!, parseToken(signRelayToken(key.privateKey, { role: "daemon", machineId, aud: "relay.test", htm: method, htu: path })), async () => body);
  return { relay, row, sockets, sent, devices, machineId, daemonToken, phoneToken, decide, accept, admin };
}

const refusalOf = (decided: Decided) => "refusal" in decided ? decided.refusal.code : "admitted";

describe("relay core: racing connects", () => {
  // Either shell can see both decisions before an accept: the hosted relay accepts after awaiting its decision, the
  // reference relay after the WebSocket handshake.
  test("phones at the cap, both decided before either is accepted: a decision holds its slot until accept or cancel", async () => {
    const r = room();
    r.accept(await r.decide(r.daemonToken()));
    for (let i = 0; i < LIMITS.socketsPerMachine - 1; i++) r.accept(await r.decide(r.phoneToken(`p${i}`)));
    const [a, b] = await Promise.all([r.decide(r.phoneToken("x1")), r.decide(r.phoneToken("x2"))]);
    expect([refusalOf(a), refusalOf(b)].sort()).toEqual(["admitted", "too_many_peers"]);
    const won = "refusal" in a ? b : a;
    // While the admitted one's upgrade is still in flight, its slot stays taken; cancelled, it is free again.
    expect(refusalOf(await r.decide(r.phoneToken("x3")))).toBe("too_many_peers");
    if (!("refusal" in won)) won.cancel();
    const after = await r.decide(r.phoneToken("x4"));
    expect(refusalOf(after)).toBe("admitted");
    r.accept(after);
    expect(r.relay.phones()).toHaveLength(LIMITS.socketsPerMachine);
  });

  test("racing daemons get distinct epochs: the later one supersedes the earlier, one daemon stands", async () => {
    for (const timing of ["hosted", "reference"] as const) {
      const r = room();
      const first = r.accept(await r.decide(r.daemonToken()))!;
      let one: FakeSocket | null, two: FakeSocket | null;
      if (timing === "hosted") [one, two] = await Promise.all([r.decide(r.daemonToken()).then(r.accept), r.decide(r.daemonToken()).then(r.accept)]);
      else { const [a, b] = await Promise.all([r.decide(r.daemonToken()), r.decide(r.daemonToken())]); one = r.accept(a); two = r.accept(b); }
      const epochs = [first, one!, two!].map(ws => r.sockets.get(ws)?.epoch);
      expect(new Set(epochs).size, timing).toBe(3);
      expect(r.row.epoch, timing).toBe(3);
      // Whichever was accepted last stands (with the hosted timing either decision may resolve first); the others were
      // superseded.
      const standing = [first, one!, two!].filter(ws => ws.open);
      expect(standing, timing).toHaveLength(1);
      expect(r.sockets.get(standing[0]!)?.epoch, timing).toBe(3);
      expect([first, one!, two!].filter(ws => !ws.open).map(ws => ws.closed?.code), timing).toEqual([CLOSE.superseded, CLOSE.superseded]);
      expect(r.relay.daemon(), timing).toBe(standing[0]);
    }
  });

  test("a device revoked, rekeyed or a room deleted while an admission is held: the socket is turned away, no phone and no PEER_OPEN", async () => {
    // Revoked through the Mac's call (the pending admission is marked), revoked under it in storage (accept proves the
    // device again itself), rekeyed, and the room deleted: each with the accept a microtask after the act (the hosted
    // relay's timing) and long after it (the reference relay's).
    const cases = [
      { name: "revoked", code: CLOSE.revoked, undo: async (r: ReturnType<typeof room>, id: string) => { await r.admin("DELETE", `/v1/machines/${r.machineId}/devices/${id}`); } },
      { name: "revoked in storage", code: CLOSE.revoked, undo: async (r: ReturnType<typeof room>, id: string) => { r.devices.get(id)!.revoked = true; } },
      { name: "rekeyed", code: CLOSE.superseded, undo: async (r: ReturnType<typeof room>, id: string) => {
        await r.admin("POST", `/v1/machines/${r.machineId}/devices`, { deviceId: id, deviceRelayPub: generateEd25519KeyPair().publicKey.toString("base64url") });
      } },
      { name: "room deleted", code: CLOSE.normal, undo: async (r: ReturnType<typeof room>) => { await r.admin("DELETE", `/v1/machines/${r.machineId}`); } },
    ];
    for (const one of cases) for (const late of [false, true]) {
      const r = room();
      const daemon = r.accept(await r.decide(r.daemonToken()))!;
      const decided = await r.decide(r.phoneToken("held"));
      expect(refusalOf(decided), one.name).toBe("admitted");
      await one.undo(r, "held");
      if (late) await new Promise(resolve => setImmediate(resolve));
      const ws = r.accept(decided)!;
      expect(ws.closed?.code, `${one.name}${late ? " (late)" : ""}`).toBe(one.code);
      expect(r.relay.phones(), one.name).toHaveLength(0);
      expect(r.sent.filter(to => to.to === daemon && to.op === OP.PEER_OPEN), one.name).toHaveLength(0);
    }
    // A daemon decided before its room was deleted is turned away too.
    const r = room();
    const decided = await r.decide(r.daemonToken());
    await r.admin("DELETE", `/v1/machines/${r.machineId}`);
    expect(r.accept(decided)!.closed?.code).toBe(CLOSE.normal);
  });

  test("a socket that can't be made gives its reservation back, exactly once (acceptWith, the hosted relay's construction)", async () => {
    const r = room();
    r.accept(await r.decide(r.daemonToken()));
    for (let i = 0; i < LIMITS.socketsPerMachine - 1; i++) r.accept(await r.decide(r.phoneToken(`p${i}`)));
    const decided = await r.decide(r.phoneToken("last"));
    if ("refusal" in decided) throw new Error("expected an admission");
    let cancels = 0, accepts = 0;
    const counted = { cancel: () => { cancels += 1; decided.cancel(); }, accept: (ws: FakeSocket) => { accepts += 1; decided.accept(ws); } };
    expect(() => acceptWith(counted, () => { throw new Error("WebSocketPair failed"); }, (made: FakeSocket) => made)).toThrow("WebSocketPair failed");
    expect([cancels, accepts]).toEqual([1, 0]);
    // The slot is free again: the next phone is admitted at the cap.
    const next = await r.decide(r.phoneToken("next"));
    expect(refusalOf(next)).toBe("admitted");
    expect(acceptWith(next as Exclude<Decided, { refusal: unknown }>, () => ({ id: 99, open: true, closed: null }), made => made).open).toBe(true);
    expect(r.relay.phones()).toHaveLength(LIMITS.socketsPerMachine);
  });
});
