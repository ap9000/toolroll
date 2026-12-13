import { randomBytes } from "node:crypto";
import { Agent, request } from "node:http";
import { httpProof, INSTANCE_PATH, readInstance } from "../console-instance.js";
import type { Store } from "../store.js";
import { CALL_PATH } from "./service.js";

/** Challenge the console before sending a secret. A recycled loopback port is not
 * identity. Send only on that exact connection and never follow a redirect. */
export async function callConsole(store: Store, credential: string): Promise<string> {
  const record = readInstance(store);
  if (!record?.cuSocket) return "not connected";
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const challenge = randomBytes(32).toString("hex");
  const target = { host: "127.0.0.1", port: record.port, signal: AbortSignal.timeout(3000) };
  try {
    return await new Promise<string>(resolve => {
      const unavailable = () => resolve("not connected");
      const proof = request({ ...target, agent, path: INSTANCE_PATH + "?c=" + challenge }, response => {
        const socket = response.socket;
        let body = "";
        response.on("error", unavailable);
        response.on("data", chunk => { body += String(chunk); if (body.length > 512) response.destroy(Error("Oversize proof")); });
        response.on("end", () => {
          if (response.statusCode !== 200 || socket.destroyed || body !== JSON.stringify({ proof: httpProof(record.secret, challenge, target.host, target.port) })) return unavailable();
          // Remove from the keep-alive pool before handing this socket to the POST.
          socket.emit("agentRemove");
          const post = request({ ...target, method: "POST", path: CALL_PATH, createConnection: () => socket,
            headers: { authorization: "Bearer " + credential, connection: "close" } }, answer => {
            answer.on("error", unavailable);
            let reply = "";
            answer.on("data", chunk => { reply += String(chunk); if (reply.length > 512) answer.destroy(Error("Oversize reply")); });
            answer.on("end", () => {
              if (answer.statusCode === 409 && reply === JSON.stringify({ error: "lease_lost" })) resolve("lease_lost");
              else resolve(answer.statusCode === 403 ? "launch_ended" : "not connected");
            });
          });
          post.on("error", unavailable);
          post.end();
        });
      });
      proof.on("error", unavailable);
      proof.end();
    });
  } finally { agent.destroy(); }
}
