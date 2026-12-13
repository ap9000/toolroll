import { readFileSync } from "node:fs";
import { createPublicKey, createHmac, generateKeyPairSync, hkdfSync, sign } from "node:crypto";
import { Socket } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { toolrollApp } from "./computer-use/events.js";
import { connectedPeer } from "./computer-use/native.js";
import { acceptComputerPeer, computerMac, signedSessionKey } from "./computer-use/peer.js";
import { addApprover } from "./scope.js";
import { openStore } from "./store.js";
import { fakePid } from "../test/fake-pid.js";

const name = "0000000000000002.sock", secret = "ab".repeat(32);
const identity = {
  ok: true, ...toolrollApp, pid: fakePid(), uid: process.geteuid!(), sessionId: "44",
  consoleSessionId: "44", codeDirectoryHash: "cd".repeat(20),
};
const keys = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
type Frame = { type: string; incarnation: string; nonce: string; id: number; replyId: number; timestamp: number; mac: string };
function mac(key: Buffer, direction: string, frame: Omit<Frame, "mac">) {
  return createHmac("sha256", key).update(JSON.stringify(["cu.v1", direction, frame.type, frame.incarnation,
    frame.nonce, frame.timestamp, frame.id, frame.replyId])).digest("hex");
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function paired() {
  const store = openStore(":memory:"), db = store.handle;
  cleanup.push(() => store.close());
  const { privateKey, publicKey } = keys();
  const { uid, sessionId, teamId, bundleId, codeDirectoryHash: build } = identity;
  expect(addApprover(store, "alex", new Date()).ok).toBe(true);
  db.prepare("INSERT INTO computer_use_peer VALUES ('mac',?,?,?,?, 'alex','today',?,?)")
    .run(publicKey.export({ type: "spki", format: "der" }).toString("base64"), teamId, bundleId, build, uid, sessionId);
  db.prepare(`INSERT INTO console_instance(id,secret,pid,port,build,socket,cu_socket,started_at)
    VALUES(1,?,?,4321,'test','0000000000000001.sock',?,'start')`).run(secret, process.pid, name);

  async function dial(result: unknown = identity) {
    const socket = new Socket();
    cleanup.push(() => socket.destroy());
    const frames: Frame[] = [];
    vi.spyOn(socket, "write").mockImplementation(chunk => { frames.push(JSON.parse(String(chunk))); return true; });
    const end = vi.spyOn(socket, "end").mockImplementation(() => socket.destroy());
    const verifier = vi.fn(async () => {
      expect(socket.listenerCount("data")).toBe(0);
      return result;
    });
    await acceptComputerPeer(store, socket, name, () => secret, verifier);
    expect(verifier).toHaveBeenCalledWith(socket);
    const send = (frame: object) => socket.emit("data", Buffer.from(JSON.stringify(frame) + "\n"));
    function answer(key = privateKey) {
      const { nonce, incarnation } = frames[0]!;
      const challenge = Buffer.from(nonce, "hex");
      const transcript = Buffer.concat([challenge, Buffer.from(incarnation + build)]);
      const signature = sign("sha256", transcript, key);
      const sessionKey = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "hex"), challenge,
        Buffer.concat([Buffer.from("cu.v1/session"), transcript, signature]), 32));
      const frame = { type: "hello", peerId: "mac", id: 1, replyId: 1, timestamp: Date.now(),
        nonce, incarnation, build, sessionId, signature: signature.toString("hex") };
      return { sessionKey, hello: { ...frame, mac: mac(sessionKey, "app", frame) } };
    }
    return { socket, send, frames, answer, end };
  }
  const events = () => db.prepare("SELECT detail FROM action_ledger WHERE source='computer'").all();
  return { store, db, dial, events };
}

test("CU1: the verifier runs before any reads, and an instance secret cannot replace identity", async () => {
  const { dial, events, store } = paired();
  for (const result of [null, { ok: false, reason: "peer_unsigned" }, { ...identity, teamId: "OTHERTEAM1" },
    { ...identity, bundleId: "other.app" }, { ...identity, uid: identity.uid + 1 }, { ...identity, sessionId: "45" }]) {
    const { socket, frames, end } = await dial(result);
    expect(socket.destroyed).toBe(true);
    expect(frames).toEqual([]);
    expect(end).not.toHaveBeenCalled();
  }
  expect(connectedPeer(store)).toBeNull();
  expect(events()).toEqual([]);
});

test("CU1/21: require the registered key, fresh challenge and exact incarnation", async () => {
  const { dial, store, events } = paired();
  const first = await dial();
  expect(first.frames).toHaveLength(1);
  expect(first.frames[0]?.type).toBe("challenge");
  expect(connectedPeer(store)).toBeNull();
  const { hello } = first.answer();
  first.send(first.answer(keys().privateKey).hello);
  expect(first.socket.destroyed).toBe(true);
  const next = await dial();
  expect(next.frames[0]!.nonce).not.toBe(hello.nonce);
  next.send(hello);
  expect(next.socket.destroyed).toBe(true);
  const invalid = await dial();
  invalid.send({ ...invalid.answer().hello, mac: "0".repeat(64) });
  expect(invalid.socket.destroyed).toBe(true);
  const stale = await dial();
  stale.send({ ...stale.answer().hello, incarnation: "other" });
  expect(stale.socket.destroyed).toBe(true);
  expect(events()).toEqual([]);
});

test("CU21: connected without operations, content-free audit, directional MAC binds both IDs", async () => {
  const { dial, store, events } = paired();
  const { frames, answer, send, socket } = await dial();
  const { sessionKey, hello } = answer();
  expect(frames[0]!.mac).toBe(mac(Buffer.from(secret, "hex"), "console", frames[0]!));
  send(hello);
  expect(connectedPeer(store)).toEqual({ peerId: "mac", incarnation: "start", uid: identity.uid, sessionId: "44" });
  const connected = frames[1]!;
  expect(connected).toMatchObject({ type: "connected, no operations", id: 2, replyId: 1 });
  expect(connected.mac).toBe(mac(sessionKey, "console", connected));
  expect(events()).toHaveLength(1);
  expect(JSON.parse(String(events()[0]!.detail))).toEqual({ v: "cu.v1", event: "connection", outcome: "ok",
    ...toolrollApp, pid: fakePid(), uid: identity.uid, sessionId: "44", codeDirectoryHash: identity.codeDirectoryHash });
  const pong = { ...connected, type: "pong", replyId: 2 };
  send({ ...pong, mac: mac(sessionKey, "app", { ...pong, replyId: 1 }) });
  expect(socket.destroyed).toBe(true);
  expect(connectedPeer(store)).toBeNull();
});

test("CU12: a valid pong keeps the connection only until three missed beats", async () => {
  vi.useFakeTimers();
  const { dial, store } = paired();
  const { frames, answer, send, socket } = await dial();
  const { sessionKey, hello } = answer();
  send(hello);
  vi.advanceTimersByTime(450);
  const pong = { ...frames[1]!, type: "pong", replyId: 2 };
  send({ ...pong, mac: mac(sessionKey, "app", pong) });
  vi.advanceTimersByTime(2000);
  expect(connectedPeer(store)).not.toBeNull();
  vi.advanceTimersByTime(1000);
  expect(socket.destroyed).toBe(true);
  expect(connectedPeer(store)).toBeNull();
});

test("pairing, session, instance and captured build are checked at the signed hello", async () => {
  for (const change of ["DELETE FROM computer_use_peer", "UPDATE computer_use_peer SET session_id='99'",
    "UPDATE computer_use_peer SET code_directory_hash='changed'", "UPDATE console_instance SET started_at='again'"]) {
    const { dial, db, events } = paired();
    const { send, socket, answer } = await dial();
    db.exec(change);
    send(answer().hello);
    expect(socket.destroyed).toBe(true);
    expect(events()).toEqual([]);
  }
});

test("an unsigned demo gets only Toolroll's own fixture, never a live peer", async () => {
  const { store, dial, events } = paired();
  store.recordInstallationFact("demo", "yes", new Date());
  const { end, frames, socket } = await dial({ ok: false, reason: "peer_unsigned" });
  expect(JSON.parse(String(end.mock.calls[0]![0]))).toEqual({ type: "demo", incarnation: "start", view: "toolroll-demo-fixture" });
  expect(socket.destroyed).toBe(true);
  expect(frames).toEqual([]);
  expect((await dial({ ok: false, reason: "wrong_team" })).end).not.toHaveBeenCalled();
  expect(connectedPeer(store)).toBeNull();
  expect(events()).toEqual([]);
});

test("CU26: a different native login revokes the Mac's existing grants and disconnects the old session", async () => {
  const { dial, db, store } = paired();
  const first = await dial();
  first.send(first.answer().hello);
  expect(connectedPeer(store)).not.toBeNull();
  db.exec(`INSERT INTO computer_use_launch
    (launch_id, kind, turn_id, thread_id, person, repo, provider, model, peer_id, uid, session_id,
      terms_json, credential_hash, expires_at, state)
    VALUES ('c3e3ac79-e2e2-41fb-b070-c34a97471c60','chat','turn','thread','alex','/project','codex','model',
      'mac',${identity.uid},'44','{}','${"a".repeat(64)}',9999999999999,'active');
    INSERT INTO computer_use_grant VALUES ('3b626066-b1ff-47c5-abc4-e4a6c87000da',
      'c3e3ac79-e2e2-41fb-b070-c34a97471c60','view',${identity.uid},'44','com.figma.Desktop','team',7,
      'hash',9999999999999,'alex','mac','decision','active',NULL)`);
  const other = await dial({ ok: false, reason: "different_session" });
  expect(other.socket.destroyed && first.socket.destroyed).toBe(true);
  expect(connectedPeer(store)).toBeNull();
  expect(db.prepare("SELECT state,reason FROM computer_use_grant").get()).toEqual({ state: "revoked", reason: "session_mismatch" });
  expect(db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: "revoked" });
});


test("the Swift client and console agree on the signed transcript, session key and directional MACs", () => {
  const v = JSON.parse(readFileSync(new URL("../test/fixtures/computer-use-v1.json", import.meta.url), "utf8"));
  const publicKey = createPublicKey({ key: Buffer.from(v.spki, "base64"), format: "der", type: "spki" });
  const key = signedSessionKey(publicKey, v.hello, v.secret)!;
  expect(key.toString("hex")).toBe(v.sessionKey);
  expect(computerMac(Buffer.from(v.secret, "hex"), "console", v.challenge)).toBe(v.challenge.mac);
  for (const frame of [v.hello, v.pong]) expect(computerMac(key, "app", frame)).toBe(frame.mac);
  for (const frame of [v.connected, v.ping, v.wrongReply, v.outOfOrder]) {
    expect(computerMac(key, "console", frame)).toBe(frame.mac);
  }
});

test("the View channel authenticates payloads and binds each answer to exactly one command", async () => {
  const { connections } = await import("./computer-use/native.js");
  const { store, dial } = paired();
  const { frames, send, socket, answer } = await dial();
  const { hello, sessionKey } = answer();
  send(hello);
  const frame = (id: number, replyId: number, data?: object) => {
    const type = data ? replyId ? "answer" : "signal" : "pong";
    const payload = data && Buffer.from(JSON.stringify(data)).toString("base64");
    const body = { type, id, replyId, nonce: hello.nonce, incarnation: hello.incarnation, timestamp: Date.now(), ...(payload && { payload }) };
    return { ...body, mac: computerMac(sessionKey, "app", body) };
  };
  send(frame(2, 2));
  expect(connections.get(store)?.app).toBeUndefined();
  send(frame(3, 0, { type: "ready", uid: identity.uid, sessionId: identity.sessionId }));
  const app = connections.get(store)!.app!;
  const got = vi.fn();
  app.ask({ type: "pick", person: "alex", launchId: "first", bundleId: "com.figma.Desktop", purpose: "Check the layout" }, got);
  const picker = frames.at(-1)! as Frame & { payload: string };
  expect(picker.mac).toBe(computerMac(sessionKey, "console", picker));
  expect(JSON.parse(Buffer.from(picker.payload, "base64").toString())).toMatchObject({ type: "pick" });
  send(frame(4, picker.id, { type: "cancel" }));
  expect(got).toHaveBeenCalledWith({ type: "cancel" });
  app.ask({ type: "stop", launchId: "first" }, got);
  const ack = frame(5, frames.at(-1)!.id, { type: "stopped" });
  send({ ...ack, payload: Buffer.from('{"type":"cancel"}').toString("base64") });
  expect(socket.destroyed).toBe(true);
  expect(got).toHaveBeenCalledTimes(1);
});
