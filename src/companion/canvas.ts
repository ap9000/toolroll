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
 */

import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { canvasImageChunk, canvasList, canvasPins, canvasProjects, CanvasReadError, canvasScreenImage, canvasScreenThumb,
  type CanvasReadDeps, type CanvasScope } from "../canvas-reads.js";
import { storedTaskStatus } from "../flow-card-task.js";
import { STATUS_OF_HEADLINE } from "../youiyoux-intake.js";
import type { Store } from "../store.js";
import type { ServerRuntime } from "../server/runtime.js";
import { requestContext } from "../server/request-context.js";
import { deviceAccountStands, getPairedDevice } from "./store.js";
import type { CompanionReadHandlers, PairedDevicePrincipal } from "./daemon.js";

export interface CompanionCanvasHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
}

export type CompanionCanvasRuntime = Pick<ServerRuntime, "store" | "visible" | "managedRepos" | "familyOf" | "clock">;

export interface CompanionCanvasDeps {
  runtime: CompanionCanvasRuntime;
  /** Test seams over the read layer's own (home, state key, thumbnails). */
  reads?: Pick<CanvasReadDeps, "home" | "stateKey" | "thumbnail">;
}

const standingRevoked = (): Error => Object.assign(new Error("This iPhone is no longer paired."), { code: "standing_revoked" });

export function createCompanionCanvas(deps: CompanionCanvasDeps): CompanionCanvasHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;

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
    };
  }

  function readDeps(principal: PairedDevicePrincipal): CanvasReadDeps {
    return {
      ...deps.reads,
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
        const image = canvasScreenImage(reads, scope, { project: params["project"], screen: params["screen"], variant: params["variant"], key: params["key"] });
        const chunk = canvasImageChunk(image, params["offset"], params["length"]);
        return { key: image.key, digest: image.digest, mime: image.mime, offset: chunk.offset, length: chunk.length, total: chunk.total, data: chunk.data.toString("base64") };
      }
      default:
        throw new CanvasReadError("invalid_params", "Unknown Canvas read.");
    }
  }

  return {
    call: async (principal, method, params) => {
      const result = await asDevice(principal, () => read(principal, method, params));
      // The answer as the daemon will send it, envelope included, under the unary limit.
      if (Buffer.byteLength(JSON.stringify({ ok: true, result })) > MAX_LOGICAL_UNARY_RESPONSE_BYTES) {
        throw new CanvasReadError("too_large", "That is too much to send to your phone at once.");
      }
      return result;
    },
  };
}

/** The phone's reads with the Canvas's added (serve.ts): the daemon allows the Canvas routes only when these exist. */
export function withCompanionCanvas<T extends CompanionReadHandlers>(reads: T, deps: CompanionCanvasDeps): T & { canvas: CompanionCanvasHandlers } {
  return Object.assign(reads, { canvas: createCompanionCanvas(deps) });
}
