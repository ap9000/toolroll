/** The relay core's connect step (relay-core.ts RelayRoom.connect) over a memory host, in both shells' timings: the
 * hosted relay accepts after awaiting its decision, the reference relay later still (after the WebSocket handshake). Racing decisions must never admit past the room's cap or give two daemons one epoch. */
import { describe, expect, test } from "vitest";
import { deriveMachineId } from "./noise.js";
import { generateEd25519KeyPair, signRelayToken } from "./relay-auth.js";
import { CLOSE, LIMITS, maxUses, parseToken, principalOf, RelayReplayCache, RelayRoom, type MachineRow, type SocketState } from "./relay-core.js";

type FakeSocket = { id: number; open: boolean; closed: { code: number; reason: string } | null };
type Decided = Awaited<ReturnType<RelayRoom<FakeSocket>["connect"]>>;

function room() {
  const key = generateEd25519KeyPair();
  const machineId = deriveMachineId(key.publicKey);
  const row: MachineRow = { machineId, pub: key.publicKey.toString("base64url"), epoch: 0, nextConnId: 0 };
  const devices = new Map<string, { privateKey: Buffer; pub: string }>();
  const sockets = new Map<FakeSocket, SocketState>();
  const replay = new RelayReplayCache();
  let next = 0;
  const relay = new RelayRoom<FakeSocket>({
    now: () => Date.now(), publicHost: () => "relay.test", log: () => {},
    // A fresh row on every read, as the hosted relay's SQLite gives it (the reference relay hands out its live object).
    machine: () => ({ ...row }),
    deviceKey: id => { const one = devices.get(id); return one === undefined ? null : { pub: one.pub, revoked: false }; },
    removeDevice: () => {}, putDevice: () => "ok", replaceDevices: () => ({ gone: new Set(), rekeyed: new Set() }),
    consumeJti: (parsed, jti, exp) => replay.consume(principalOf(parsed), jti, exp, maxUses(parsed.role), Math.floor(Date.now() / 1000)),
    daemonOpened: epoch => { row.epoch = epoch; },
    takeConnId: () => ++row.nextConnId,
    deleteRoom: () => {},
    sockets: function* (role) { for (const entry of sockets) if ((entry[1].role === "daemon") === (role === "daemon")) yield entry; },
    isOpen: ws => ws.open,
    send: () => {},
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
  return { relay, row, sockets, daemonToken, phoneToken, decide, accept };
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
});
