import { createHmac, createPublicKey, hkdfSync, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { Socket } from "node:net";
import { z } from "zod";
import { recordActionWhole } from "../action-ledger.js";
import { readInstance } from "../console-instance.js";
import type { Store } from "../store.js";
import { interruptMac } from "./lifecycle.js";
import { connections, type VerifiedPeer } from "./native.js";
import { checkedPeer, verifyPeer, type Identity } from "./relay.js";

const deadline = 3000;
const envelope = z.object({
  incarnation: z.string(), nonce: z.string().regex(/^[0-9a-f]{64}$/),
  timestamp: z.int().positive(), id: z.int().positive(), replyId: z.int().positive(),
  mac: z.string().regex(/^[0-9a-f]{64}$/),
});
const hello = z.strictObject({
  ...envelope.shape, type: z.literal("hello"), peerId: z.string().min(1).max(128),
  sessionId: z.string(), build: z.string(), signature: z.string().regex(/^(?:[0-9a-f]{2}){8,72}$/),
});
const pong = z.strictObject({ ...envelope.shape, type: z.literal("pong") });
type Frame = Omit<z.infer<typeof envelope>, "mac"> & { type: string };

export function computerMac(key: Buffer, direction: "app" | "console", frame: Frame) {
  const { type, incarnation, nonce, timestamp, id, replyId } = frame;
  return createHmac("sha256", key).update(JSON.stringify(["cu.v1", direction, type, incarnation, nonce, timestamp, id, replyId])).digest("hex");
}
function authentic(key: Buffer, frame: Frame & { mac: string }) {
  return timingSafeEqual(Buffer.from(frame.mac, "hex"), Buffer.from(computerMac(key, "app", frame), "hex"));
}

export function signedSessionKey(key: ReturnType<typeof createPublicKey>, message: z.infer<typeof hello>, secret: string) {
  const { nonce, incarnation, build } = message;
  const challenge = Buffer.from(nonce, "hex");
  const transcript = Buffer.concat([challenge, Buffer.from(incarnation), Buffer.from(build)]);
  const signature = Buffer.from(message.signature, "hex");
  if (!verify("sha256", transcript, key, signature)) return null;
  // A signature is public. Include the console secret in the key schedule.
  const sessionKey = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "hex"), challenge,
    Buffer.concat([Buffer.from("cu.v1/session"), transcript, signature]), 32));
  return sessionKey;
}

function authenticate(store: Store, identity: Identity, message: z.infer<typeof hello>, secret: string) {
  const { peerId, incarnation, build, sessionId } = message;
  const { uid, pid, teamId, bundleId, codeDirectoryHash } = identity;
  const row = store.handle.prepare("SELECT * FROM computer_use_peer WHERE id=?").get(peerId);
  if (!row || row["uid"] !== uid || row["team_id"] !== teamId || row["bundle_id"] !== bundleId ||
      row["code_directory_hash"] !== codeDirectoryHash || build !== codeDirectoryHash || sessionId !== identity.sessionId) return null;
  const actor = String(row["registered_by"]);
  const approver = store.accountOf(actor);
  if (approver?.role !== "approver" || approver.revokedAt !== null) return null;

  const publicKey = String(row["public_key"]);
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
      key.export({ type: "spki", format: "der" }).toString("base64") !== publicKey) return null;
  const sessionKey = signedSessionKey(key, message, secret);
  if (!sessionKey) return null;
  if (!authentic(sessionKey, message)) return null;
  if (row["session_id"] !== sessionId) {
    interruptMac(store, "session_mismatch", new Date());
    connections.get(store)?.close();
    return null;
  }
  recordActionWhole(store.handle, {
    source: "computer", actor, repo: null, taskId: null, runId: null, at: new Date().toISOString(),
    action: "connection", outcome: "ok",
  }, { v: "cu.v1", event: "connection", outcome: "ok", uid, pid, sessionId, teamId, bundleId, codeDirectoryHash });
  return { peer: { peerId, uid, sessionId, incarnation }, sessionKey, publicKey, actor };
}

type Session = NonNullable<ReturnType<typeof authenticate>>;

function stillPaired(store: Store, session: Session, identity: Identity): boolean {
  const { peer, publicKey, actor } = session;
  const account = store.accountOf(actor);
  return account?.role === "approver" && account.revokedAt === null && !!store.handle.prepare(
    `SELECT 1 FROM computer_use_peer WHERE id=? AND public_key=? AND registered_by=? AND uid=? AND session_id=?
      AND team_id=? AND bundle_id=? AND code_directory_hash=?`
  ).get(peer.peerId, publicKey, actor, peer.uid, peer.sessionId, identity.teamId, identity.bundleId, identity.codeDirectoryHash);
}

/** Called with a paused socket. Only the native verifier can select the live
 * path. A demo response is terminal and cannot name or capture an OS window. */
export async function acceptComputerPeer(store: Store, socket: Socket, name: string,
  owner: () => string | null, verifier = verifyPeer): Promise<void> {
  const close = () => { socket.destroy(); };
  socket.on("error", close);
  const timeout = setTimeout(close, deadline);
  socket.once("close", () => clearTimeout(timeout));
  try {
    const result = checkedPeer(await verifier(socket));
    if (socket.destroyed) return;
    const instance = readInstance(store);
    if (!instance || instance.pid !== process.pid || instance.cuSocket !== name || instance.secret !== owner()) return close();
    const { startedAt: incarnation, secret } = instance;
    const owned = () => {
      const active = readInstance(store);
      return active?.secret === instance.secret && owner() === instance.secret && active.cuSocket === name &&
        active.pid === process.pid && active.startedAt === incarnation;
    };
    if (!result.ok) {
      if (result.reason === "different_session") {
        store.transact(() => { if (owned()) interruptMac(store, "session_mismatch", new Date()); });
        connections.get(store)?.close();
      } else if (result.reason === "peer_unsigned" && store.isDemo()) {
        socket.end(JSON.stringify({ type: "demo", incarnation, view: "toolroll-demo-fixture" }) + "\n", close);
        return;
      }
      return close();
    }
    if (store.isDemo()) return close();
    const nonce = randomBytes(32).toString("hex");
    let session: Session | null = null;
    let lastSeen = performance.now(), sent = 0, received = 0;
    let timer: NodeJS.Timeout | undefined;
    const current = (): VerifiedPeer | null => {
      if (!session || socket.destroyed || performance.now() - lastSeen >= deadline) return null;
      try { return owned() && !store.isDemo() && stillPaired(store, session, result) ? session.peer : null; }
      catch { return null; }
    };
    const connection = { current, close };
    socket.once("close", () => {
      clearInterval(timer);
      session?.sessionKey.fill(0);
      if (connections.get(store) !== connection) return;
      connections.delete(store);
      try { store.transact(() => { if (owned()) interruptMac(store, "heartbeat_lost", new Date()); }); }
      catch { /* A closed connection cannot be used even if the database is busy. */ }
    });

    function send(type: "challenge" | "connected, no operations" | "ping") {
      const frame = { type, incarnation, nonce, timestamp: Date.now(), id: ++sent, replyId: received };
      const key = session?.sessionKey ?? Buffer.from(secret, "hex");
      socket.write(JSON.stringify({ ...frame, mac: computerMac(key, "console", frame) }) + "\n");
    }
    const receive = (line: string) => {
      const body: unknown = JSON.parse(line);
      const frame = session ? pong.parse(body) : hello.parse(body);
      if (frame.incarnation !== incarnation || frame.nonce !== nonce || Math.abs(Date.now() - frame.timestamp) >= deadline ||
          performance.now() - lastSeen >= deadline || frame.id !== received + 1 || frame.replyId !== frame.id ||
          frame.replyId > sent) return close();
      if (frame.type === "hello") {
        session = store.transact(() => owned() && !store.isDemo() && !connections.has(store)
          ? authenticate(store, result, frame, instance.secret) : null);
        if (!session) return close();
        timeout.refresh();
        connections.set(store, connection);
        received = frame.id;
        lastSeen = performance.now();
        send("connected, no operations");
        timer = setInterval(() => {
          if (!current()) return close();
          send("ping");
        }, 1000);
      } else {
        if (!session || !current() || !authentic(session.sessionKey, frame)) return close();
        timeout.refresh();
        received = frame.id;
        lastSeen = performance.now();
      }
    };
    // Every v1 field is ASCII. Reject other bytes before decoding so a split
    // multibyte sequence cannot change how the signed frame is interpreted.
    let buffer = "";
    socket.on("data", (data: Buffer) => {
      try {
        if (data.some(byte => byte > 127)) return close();
        buffer += data.toString("ascii");
        while (!socket.destroyed) {
          const end = buffer.indexOf("\n");
          if (end > 2048 || (end < 0 && buffer.length > 2048)) return close();
          if (end < 0) break;
          receive(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
      } catch { close(); }
    });
    send("challenge");
    socket.resume();
  } catch { close(); }
}
