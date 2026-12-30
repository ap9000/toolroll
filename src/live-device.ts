/**
 * The room stream without HTTP: a paired phone's `workspace.events` (companion/reads.ts) joins the very rooms GET /live
 * serves (server/live.ts deviceStream), through a connection whose sink is this reader instead of a response.
 *
 * What reaches the phone is only what the rooms already say to a page, minus every byte of content: which room, and
 * whether it changed, went, or the stream must be read again (`reload`). A `tick` follows each keep-alive (every room
 * proved its viewer first), so the phone can tell a quiet stream from a dead one. Presence (`here`) and any snapshot
 * a `change` carries are dropped here: the phone re-reads under its own checks, as a page does.
 */
import type { UpdateStatusRead } from "./contracts/engine-api.js";
import type { LiveSink } from "./live-bus.js";

/** What one room event becomes on the phone: the room's name as asked, and what happened to it.
 * For the operator-only `update` room, `change` carries the checked `UpdateStatusRead` so a restarting Mac delivers
 * `restarting` before closing the stream without requiring one more RPC. */
export type LiveDeviceRecord =
  | { k: "change"; room: string; status?: UpdateStatusRead }
  | { k: "gone"; room: string }
  | { k: "reload" }
  | { k: "tick" };

/** A paired phone's account on the room stream: proved by its own device standing, never a browser session or token. */
export type LiveDevice = {
  /** The account the phone is paired as. */
  name: string;
  /** The device and its account still stand (read fresh on every proof). */
  stands: () => boolean;
  /** Runs a read as this account: the shared guards (visible, familyOf) answer for it. */
  as: <T>(read: () => T) => T;
  /** The lead conversation (null) or one task's (its id) as this approver may watch it: a key for the room, what it
   * shows now, and its re-proof. Null: not an approver, or not a task it can see. Absent: no chat on this Mac. */
  threads?: () => { key: string; fingerprint: () => string | null; valid: () => boolean } | null;
  chat?: (task: string | null) => { key: string; fingerprint: () => string | null; valid: () => boolean } | null;
};

/** The rooms a phone may join: those it has screens for. Flows, team and the Live grid stay on the Mac. */
export const LIVE_DEVICE_ROOMS: ReadonlySet<string> = new Set(["threads", "workspace", "summary", "steps", "task", "agent", "chat", "roadmap", "update"]);

/** A reader that takes the stream's SSE frames and hands each one on as a record (no buffering of its own: the
 * companion's watch buffer holds and charges what waits for the phone). */
export class LiveDeviceSink implements LiveSink {
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  private readonly closes = new Set<() => void>();
  constructor(private readonly onRecord: (record: LiveDeviceRecord) => void, private readonly onEnd: () => void) {}

  write(chunk: string): boolean {
    if (!this.writableEnded) for (const frame of chunk.split("\n\n")) this.frame(frame);
    return true;
  }

  end(chunk?: string): void {
    if (this.writableEnded) return;
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    this.onEnd();
  }

  once(_event: "close", listener: () => void): void { this.closes.add(listener); }

  /** The phone stopped watching: the connection ends as if its page went (every room left, nothing more sent). */
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of [...this.closes]) listener();
    this.closes.clear();
  }

  private frame(frame: string): void {
    if (frame === "") return;
    if (frame.startsWith(":")) { this.onRecord({ k: "tick" }); return; }
    const event = /^event: ([a-z]+)$/m.exec(frame)?.[1];
    if (event === "reload") { this.onRecord({ k: "reload" }); return; }
    if (event !== "change" && event !== "gone") return;
    let data: { room?: unknown; status?: unknown } | null = null;
    try { data = JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? "null") as { room?: unknown; status?: unknown } | null; } catch { return; }
    if (typeof data?.room !== "string") return;
    if (event === "change" && data.room === "update" && typeof data.status === "object" && data.status !== null) {
      this.onRecord({ k: "change", room: data.room, status: data.status as UpdateStatusRead });
      return;
    }
    this.onRecord({ k: event, room: data.room });
  }
}
