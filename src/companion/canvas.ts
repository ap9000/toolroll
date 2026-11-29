/**
 * The paired phone's Canvas reads (mobile Canvas, step 1): read only, Gate 1 style, over the shared read layer
 * (canvas-reads.ts). Each is on the daemon's PAIRED_DEVICE_CANVAS_ROUTES allowlist only while these handlers are
 * configured, and device.hello then says `canvas.v1`.
 *
 *  - canvas.projects {}                                          the projects the account can see, and which have a Canvas
 *  - canvas.list {project}                                       its sections (Web, App · iPhone), screens, captures, staleness
 *  - canvas.screen.thumb {project, screen, variant, key?}        a small JPEG (at most CANVAS_THUMB_BYTES), base64
 *  - canvas.screen.image {project, screen, variant, offset, length, key?}
 *                                                                 the full capture in pieces (at most CANVAS_CHUNK_BYTES
 *                                                                 each), with the whole image's sha256 to check the join
 *  - canvas.pins {project, screen?}                              pins with status and the task each became
 *
 * As companion/reads.ts: the device still stands and its account is active before AND after each read; the read runs
 * under the account (requestContext), so the console's ceiling and the account's projects decide what is in scope; a
 * project the account can't see and one that doesn't exist answer alike. Every answer, envelope included, is held under
 * the framing's 1 MiB unary limit before it leaves. Nothing here writes a pin, a request, a capture or a task.
 *
 * Work a phone can cause is bounded on the Mac whatever its streams do (Codex review of 2de983fd, F2/F3): Canvas reads
 * in flight (per phone and for all phones), a token bucket per phone, the out-of-date checks on their own worker
 * (canvas-freshness.ts) and thumbnails through a bounded pool whose reservations outlive a cancelled stream. A read over
 * a limit is refused `busy` at once. Project ids are keyed with this Mac's own host key (never a bare path hash).
 */

import { hkdfSync } from "node:crypto";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { canvasImagePiece, canvasList, canvasPins, canvasProjects, CanvasReadError, canvasScreenThumb, type CanvasReadDeps, type CanvasScope } from "../canvas-reads.js";
import { storedTaskStatus } from "../flow-card-task.js";
import { STATUS_OF_HEADLINE } from "../youiyoux-intake.js";
import type { Store } from "../store.js";
import type { ServerRuntime } from "../server/runtime.js";
import { requestContext } from "../server/request-context.js";
import { deviceAccountStands, getPairedDevice, readCompanionHostKeys } from "./store.js";
import type { CompanionReadHandlers, PairedDevicePrincipal } from "./daemon.js";

export interface CompanionCanvasHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
}

export type CompanionCanvasRuntime = Pick<ServerRuntime, "store" | "visible" | "managedRepos" | "familyOf" | "clock">;

/** How much Canvas work phones may hold the Mac to (defaults: CANVAS_LIMITS). */
export interface CanvasLimits {
  /** Canvas reads in flight for one phone. */
  perDevice: number;
  /** Canvas reads in flight for all phones. */
  global: number;
  /** A phone's token bucket: reads it may start at once, and how many come back per second. */
  burst: number;
  perSecond: number;
}

export const CANVAS_LIMITS: CanvasLimits = { perDevice: 4, global: 8, burst: 120, perSecond: 4 };

export interface CompanionCanvasDeps {
  runtime: CompanionCanvasRuntime;
  /** Test seams over the read layer's own (home, freshness, thumbnails). */
  reads?: Pick<CanvasReadDeps, "home" | "freshness" | "freshnessWaitMs" | "thumbnail" | "thumbnails">;
  limits?: Partial<CanvasLimits>;
  nowMs?: () => number;
}

const standingRevoked = (): Error => Object.assign(new Error("This iPhone is no longer paired."), { code: "standing_revoked" });
const busy = (): CanvasReadError => new CanvasReadError("busy", "Your Mac is busy with Canvas reads. Try again in a moment.");

/** Reads in flight per phone and in all, and a token bucket per phone, independent of the phone's streams. */
export class CanvasLimiter {
  private readonly limits: CanvasLimits;
  private readonly nowMs: () => number;
  private readonly inFlight = new Map<string, number>();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private total = 0;

  constructor(limits: Partial<CanvasLimits> = {}, nowMs: () => number = Date.now) {
    this.limits = { ...CANVAS_LIMITS, ...limits };
    this.nowMs = nowMs;
  }

  get running(): number { return this.total; }

  /** Takes a slot (and a token) for `device`, or refuses `busy`; the function returned gives the slot back. */
  enter(device: string): () => void {
    const now = this.nowMs();
    const bucket = this.buckets.get(device) ?? { tokens: this.limits.burst, at: now };
    bucket.tokens = Math.min(this.limits.burst, bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.limits.perSecond);
    bucket.at = now;
    this.buckets.set(device, bucket);
    if (this.buckets.size > 256) this.buckets.delete(this.buckets.keys().next().value!);
    if (bucket.tokens < 1 || this.total >= this.limits.global || (this.inFlight.get(device) ?? 0) >= this.limits.perDevice) throw busy();
    bucket.tokens -= 1;
    this.total += 1;
    this.inFlight.set(device, (this.inFlight.get(device) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.inFlight.get(device) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(device); else this.inFlight.set(device, left);
    };
  }
}

/** The key project ids are made with: derived from this Mac's own host key (made once, kept in the store, gone with a
 * restore), never from anything a project or a phone holds. */
export function canvasIdKey(store: Store): Buffer {
  const keys = readCompanionHostKeys(store.handle);
  if (keys === null) throw new CanvasReadError("unavailable", "Phone access isn't set up on this Mac.");
  return Buffer.from(hkdfSync("sha256", keys.noiseStaticPriv, Buffer.from("toolroll canvas"), Buffer.from("project ids v1"), 32));
}

export function createCompanionCanvas(deps: CompanionCanvasDeps): CompanionCanvasHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const limiter = new CanvasLimiter(deps.limits, deps.nowMs);

  function stands(principal: PairedDevicePrincipal): boolean {
    const device = getPairedDevice(store.handle, principal.deviceId);
    const identity = store.workspaceIdentity();
    if (device === null || device.revokedAt !== null || device.activatedAt === null || device.recoveryGeneration !== identity.recoveryGeneration
      || device.accountName !== principal.accountName || identity.recoveryGeneration !== principal.recoveryGeneration) return false;
    return deviceAccountStands(device, store.accountOf(principal.accountName));
  }

  /** The account's projects, asked inside its request context (the shared guards read the actor from it). */
  function scopeOf(principal: PairedDevicePrincipal): CanvasScope {
    return {
      candidates: () => [...store.listProjects().map(one => one.path), ...runtime.managedRepos()],
      canSee: repo => runtime.visible(repo) && store.accountCanAccess(principal.accountName, repo),
      idKey: canvasIdKey(store),
    };
  }

  function readDeps(principal: PairedDevicePrincipal): CanvasReadDeps {
    return {
      ...deps.reads,
      owner: principal.deviceId,
      // A task is named only when the account can see it, its family's projects proved by name.
      task: taskId => {
        const family = runtime.familyOf(taskId);
        const repo = family?.current.repo ?? null;
        if (family === null || family.problem !== null || repo === null || !runtime.visible(repo) || !runtime.visible(family.root.repo)
          || !store.accountCanAccess(principal.accountName, repo)) return null;
        const status = storedTaskStatus(store, family.current.id, repo, runtime.clock());
        return { id: family.root.id, title: family.current.title, status: status === null ? null : STATUS_OF_HEADLINE[status.status.headline] };
      },
      filed: (repo, request) => {
        const row = store.handle.prepare("SELECT task_id, status FROM youiyoux_request WHERE repo = ? AND request = ?").get(repo, request);
        return row === undefined ? null : { taskId: row["task_id"] === null ? null : String(row["task_id"]), status: row["status"] === null ? null : String(row["status"]) };
      },
    };
  }

  /** Runs `work` as the device's account, refusing before and after. */
  async function asDevice<T>(principal: PairedDevicePrincipal, work: () => T | Promise<T>): Promise<T> {
    if (!stands(principal)) throw standingRevoked();
    const result = await requestContext.run({ csrf: "", returnTo: "/", actor: principal.accountName }, work);
    if (!stands(principal)) throw standingRevoked();
    return result;
  }

  async function read(principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>): Promise<unknown> {
    const scope = scopeOf(principal), reads = readDeps(principal);
    switch (method) {
      case "canvas.projects":
        return { projects: canvasProjects(reads, scope) };
      case "canvas.list":
        return canvasList(reads, scope, params["project"]);
      case "canvas.pins":
        return canvasPins(reads, scope, { project: params["project"], screen: params["screen"] });
      case "canvas.screen.thumb": {
        const thumb = await canvasScreenThumb(reads, scope, { project: params["project"], screen: params["screen"], variant: params["variant"], key: params["key"] });
        return { key: thumb.key, digest: thumb.digest, mime: thumb.mime, bytes: thumb.bytes.length, data: thumb.bytes.toString("base64") };
      }
      case "canvas.screen.image": {
        const piece = canvasImagePiece(reads, scope, { project: params["project"], screen: params["screen"], variant: params["variant"], key: params["key"],
          offset: params["offset"], length: params["length"] });
        return { key: piece.key, digest: piece.digest, mime: piece.mime, offset: piece.offset, length: piece.length, total: piece.total, data: piece.data.toString("base64") };
      }
      default:
        throw new CanvasReadError("invalid_params", "Unknown Canvas read.");
    }
  }

  return {
    call: async (principal, method, params) => {
      const release = limiter.enter(principal.deviceId);
      try {
        const result = await asDevice(principal, () => read(principal, method, params));
        // The answer as the daemon will send it, envelope included, under the unary limit.
        if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > MAX_LOGICAL_UNARY_RESPONSE_BYTES) {
          throw new CanvasReadError("too_large", "That is too much to send to your phone at once.");
        }
        return result;
      } finally {
        release();
      }
    },
  };
}

/** The phone's reads with the Canvas's added (serve.ts): the daemon allows the Canvas routes only when these exist. */
export function withCompanionCanvas<T extends CompanionReadHandlers>(reads: T, deps: CompanionCanvasDeps): T & { canvas: CompanionCanvasHandlers } {
  return Object.assign(reads, { canvas: createCompanionCanvas(deps) });
}
