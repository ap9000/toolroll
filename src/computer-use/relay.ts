import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { z } from "zod";
import { ENGINE_CHECK_ENV, resolveEngineBinary } from "../engine-launch.js";
import { toolrollApp } from "./events.js";

const session = z.string().regex(/^[1-9][0-9]{0,9}$/).refine(s => Number(s) < 0xffffffff);
const result = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true), uid: z.int().nonnegative(), pid: z.int().positive(),
    sessionId: session, consoleSessionId: session, codeDirectoryHash: z.string().regex(/^[0-9a-f]{40}$/),
    teamId: z.literal(toolrollApp.teamId), bundleId: z.literal(toolrollApp.bundleId),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.string() }),
]);
export type Identity = Extract<z.infer<typeof result>, { ok: true }>;

// Passing the Socket as an extra stdio entry duplicates its actual descriptor
// onto fd 3. The child gets no database, instance secret or pairing material.
export async function verifyPeer(socket: Socket): Promise<unknown> {
  const engine = resolveEngineBinary();
  if (!engine) return null;
  return new Promise(resolve => {
    const child = spawn(engine, ["peer-verify", toolrollApp.teamId, toolrollApp.bundleId], {
      cwd: "/", env: ENGINE_CHECK_ENV, stdio: ["ignore", "pipe", "ignore", socket],
      timeout: 3000, killSignal: "SIGKILL",
    });
    let response = "";
    const cancel = () => { child.kill("SIGKILL"); resolve(null); };
    socket.once("close", cancel);
    child.once("error", () => resolve(null));
    child.stdout!.once("error", cancel);
    child.stdout!.on("data", (chunk: Buffer) => {
      response += chunk.toString("utf8");
      if (response.length > 1024) cancel();
    });
    child.once("close", code => {
      socket.off("close", cancel);
      if (code !== 0 || socket.destroyed) return resolve(null);
      try { resolve(JSON.parse(response)); } catch { resolve(null); }
    });
  });
}

export function checkedPeer(value: unknown) {
  const peer = result.safeParse(value).data;
  if (!peer?.ok) return peer ?? { ok: false as const, reason: "unverifiable" };
  if (peer.uid !== process.geteuid?.()) return { ok: false as const, reason: "different_uid" };
  if (peer.sessionId !== peer.consoleSessionId) return { ok: false as const, reason: "different_session" };
  return peer;
}
