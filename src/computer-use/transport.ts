import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Agent, request } from "node:http";
import { z } from "zod";
import { httpProof, INSTANCE_PATH, readInstance } from "../console-instance.js";
import type { Store } from "../store.js";
import type { VerifiedPeer } from "./native.js";
import { CALL_PATH } from "./service.js";
import type { Operation } from "./wire.js";

function peerProof(secret: string, nonce: string) {
  return createHmac("sha256", Buffer.from(secret, "hex")).update("cu.v1/connected/" + nonce).digest("hex");
}

export function validPeerRequest(secret: string, nonce: unknown, auth?: string) {
  const proof = /^Peer ([a-f0-9]{64})$/.exec(auth ?? "")?.[1];
  return !!proof && typeof nonce === "string" && /^[a-f0-9]{64}$/.test(nonce) &&
    timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(peerProof(secret, nonce), "hex"));
}

// A worker can't see the console's WeakMap. Ask that instance for its current
// verified login only at prepare time. The console rechecks it on every call.
export async function consolePeer(store: Store): Promise<VerifiedPeer | null> {
  const instance = readInstance(store);
  if (!instance?.cuSocket) return null;
  const nonce = randomBytes(32).toString("hex");
  const raw = await postConsole(instance, "Peer " + peerProof(instance.secret, nonce), { nonce });
  try {
    return z.strictObject({ uid: z.int().nonnegative(), sessionId: z.string().min(1), peerId: z.string().min(1),
      incarnation: z.literal(instance.startedAt) }).parse(JSON.parse(raw));
  } catch { return null; }
}

export async function callConsole(store: Store, credential: string, op?: Operation): Promise<string> {
  const record = readInstance(store);
  return record?.cuSocket ? postConsole(record, "Bearer " + credential, op) : "not connected";
}

/** Challenge the console before sending a secret. Send only on that exact
 * connection, never a replacement socket or a redirect. */
async function postConsole(record: NonNullable<ReturnType<typeof readInstance>>, authorization: string, op: unknown) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const challenge = randomBytes(32).toString("hex");
  const target = { host: "127.0.0.1", port: record.port };
  try {
    return await new Promise<string>(resolve => {
      const unavailable = () => resolve("not connected");
      const proof = request({ ...target, signal: AbortSignal.timeout(3000), agent, path: INSTANCE_PATH + "?c=" + challenge }, response => {
        const socket = response.socket;
        let body = "";
        response.on("error", unavailable);
        response.on("data", chunk => { body += String(chunk); if (body.length > 512) response.destroy(Error("Oversize proof")); });
        response.on("end", () => {
          if (response.statusCode !== 200 || socket.destroyed || body !== JSON.stringify({ proof: httpProof(record.secret, challenge, target.host, target.port) })) return unavailable();
          socket.emit("agentRemove");
          const post = request({ ...target, signal: AbortSignal.timeout(95_000), method: "POST", path: CALL_PATH, createConnection: () => socket,
            headers: { authorization, connection: "close", "content-type": "application/json" } }, answer => {
            answer.on("error", unavailable);
            let reply = "";
            answer.setEncoding("utf8");
            answer.on("data", chunk => { reply += chunk; if (reply.length > 12 * 1024 * 1024) answer.destroy(Error("Oversize reply")); });
            answer.on("end", () => {
              if (answer.statusCode === 200) return resolve(reply);
              if (answer.statusCode === 409 || answer.statusCode === 403) {
                try { if (JSON.parse(reply)?.isError === true) return resolve(reply); }
                catch { /* An HTTP failure without a tool refusal is a lost connection. */ }
              }
              unavailable();
            });
          });
          post.on("error", unavailable);
          post.end(JSON.stringify(op));
        });
      });
      proof.on("error", unavailable);
      proof.end();
    });
  } finally { agent.destroy(); }
}
