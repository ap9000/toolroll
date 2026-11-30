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

import { hkdfSync, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, join } from "node:path";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { canvasImagePiece, canvasList, canvasPins, canvasProjects, CanvasReadError, canvasScreenThumb, resolveCanvasProject, type CanvasPin, type CanvasReadDeps, type CanvasScope } from "../canvas-reads.js";
import { CanvasCaptureManager, type CanvasCaptureRunnerDeps } from "../canvas-capture.js";
import { storedTaskStatus } from "../flow-card-task.js";
import { STATUS_OF_HEADLINE } from "../youiyoux-intake.js";
import { REQUEST_ID } from "../contracts/youiyoux-request.js";
import { fileTaskProposal } from "../proposal.js";
import { verifyApproverStanding } from "../principal.js";
import { scanForSecrets } from "../evidence.js";
import { hasDisguisedText } from "../decision.js";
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
  onMutated?: () => void;
  capture?: CanvasCaptureRunnerDeps;
}

const standingRevoked = (): Error => Object.assign(new Error("This iPhone is no longer paired."), { code: "standing_revoked" });
const canvasActionError = (code: string, message: string): Error => Object.assign(new Error(message), { code });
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
  const captures = new CanvasCaptureManager({
    ...(deps.reads?.home !== undefined ? { home: deps.reads.home } : {}),
    ...(deps.capture ?? {}),
    onUpdated: () => {
      deps.capture?.onUpdated?.();
      deps.onMutated?.();
    },
  });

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

  const MAX_PIN_BODY = 4_000;
  const PIN_FILE_MAX_BYTES = 64 * 1024;
  const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
  const NONBLOCK = constants.O_NONBLOCK ?? 0;

  function approverOf(principal: PairedDevicePrincipal): void {
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) throw standingRevoked();
    if (account.role !== "approver") throw canvasActionError("not_approver", "Only approvers can edit Canvas pins or create tasks.");
    const verified = verifyApproverStanding(store, principal.accountName, account.generation, runtime.managedRepos());
    if (!verified.ok) throw canvasActionError("not_approver", "Only approvers can edit Canvas pins or create tasks.");
  }

  /** Resolves `<repo>/.youi/requests` safely without following symlinks; creates missing real dirs when `create` is true. */
  function safeRequestsDir(repo: string, create: boolean): string {
    let root: string;
    try { root = realpathSync(repo); } catch { throw new CanvasReadError("unavailable", "The project folder can't be read."); }
    if (root !== repo) throw new CanvasReadError("unavailable", "The project folder moved or is a link.");
    let dir = root;
    for (const part of [".youi", "requests"]) {
      dir = join(dir, part);
      let stats: Stats;
      try {
        stats = lstatSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") throw new CanvasReadError("unavailable", `${part} can't be read.`);
        if (!create) throw new CanvasReadError("not_found", "No such pin.");
        try { mkdirSync(dir, { mode: 0o755 }); stats = lstatSync(dir); } catch { throw new CanvasReadError("unavailable", `Couldn't prepare .youi/${part}.`); }
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) throw new CanvasReadError("unavailable", `.youi/${part} isn't a real folder.`);
    }
    let resolved: string;
    try { resolved = realpathSync(dir); } catch { throw new CanvasReadError("unavailable", ".youi/requests can't be read."); }
    if (resolved !== join(root, ".youi", "requests")) throw new CanvasReadError("unavailable", ".youi/requests resolves outside the project.");
    return resolved;
  }

  /** Reads one real pin JSON file (never a symlink, capped at 64 KB). */
  function readPinJson(dir: string, pinId: string): Record<string, unknown> {
    const path = join(dir, `${pinId}.json`);
    let stats: Stats;
    try { stats = lstatSync(path); } catch { throw new CanvasReadError("not_found", "No such pin."); }
    if (stats.isSymbolicLink() || !stats.isFile()) throw new CanvasReadError("not_found", "No such pin.");
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK); } catch { throw new CanvasReadError("not_found", "No such pin."); }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stats.ino || opened.dev !== stats.dev || opened.size > PIN_FILE_MAX_BYTES) {
        throw new CanvasReadError("unavailable", "That pin file couldn't be read safely.");
      }
      const buf = Buffer.alloc(PIN_FILE_MAX_BYTES + 1);
      let len = 0;
      for (let r = -1; r !== 0 && len < buf.length;) { r = readSync(fd, buf, len, buf.length - len, null); len += r; }
      if (len > PIN_FILE_MAX_BYTES) throw new CanvasReadError("unavailable", "That pin file is too large.");
      const parsed = JSON.parse(buf.subarray(0, len).toString("utf8")) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new CanvasReadError("unavailable", "That pin file isn't valid JSON.");
      const rec = parsed as Record<string, unknown>;
      if (rec["id"] !== pinId) throw new CanvasReadError("unavailable", "That pin file doesn't match its id.");
      return rec;
    } catch (error) {
      if (error instanceof CanvasReadError) throw error;
      throw new CanvasReadError("unavailable", "That pin file couldn't be read.");
    } finally {
      closeSync(fd);
    }
  }

  /** Atomically writes a JSON file inside a verified real directory, refusing symlink targets. */
  function writePinJsonAtomic(dir: string, fileName: string, payload: Record<string, unknown>): void {
    const target = join(dir, fileName);
    try {
      const existing = lstatSync(target);
      if (existing.isSymbolicLink() || !existing.isFile()) throw new CanvasReadError("unavailable", "Refused to write over a non-regular file.");
    } catch (error) {
      if (error instanceof CanvasReadError) throw error;
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw new CanvasReadError("unavailable", "Couldn't inspect the pin file.");
    }
    const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644, flag: "wx" });
      renameSync(tmp, target);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      if (error instanceof CanvasReadError) throw error;
      throw new CanvasReadError("unavailable", "Couldn't save the pin on your Mac.");
    }
  }

  function cleanPinBody(raw: unknown): string {
    if (typeof raw !== "string") throw new CanvasReadError("invalid_params", "Say what should change or note on this pin.");
    const text = raw.replace(/\r\n?/g, "\n").trim();
    if (text.length === 0) throw new CanvasReadError("invalid_params", "Say what should change or note on this pin.");
    if (text.length > MAX_PIN_BODY) throw canvasActionError("too_long", `Keep pin notes to ${MAX_PIN_BODY.toLocaleString("en-US")} characters.`);
    if (hasDisguisedText(text)) throw new CanvasReadError("invalid_params", "That note contains unsupported control characters.");
    if (scanForSecrets(text).length > 0) throw canvasActionError("secret_refused", "That looks like a secret or key. Remove it before saving.");
    return text;
  }

  function taskTitleFromPin(body: string, screenTitle: string): string {
    const firstLine = body.split("\n").map(one => one.trim()).find(one => one.length > 0) ?? body;
    const clean = firstLine.replace(/\s+/g, " ").trim();
    const titled = clean.length >= 4 ? clean : `${screenTitle}: ${clean}`;
    return titled.length <= 120 ? titled : `${titled.slice(0, 119).trimEnd()}…`;
  }

  function fileTaskForPin(principal: PairedDevicePrincipal, repo: string, pinId: string, body: string, route: string, component: string): { id: string; title: string; status: string } {
    const title = taskTitleFromPin(body, component);
    const goal = `Canvas pin ${pinId} on ${component} (${route}):\n\n${body}`;
    const now = runtime.clock();
    const result = store.transact(() => {
      if (!stands(principal)) throw standingRevoked();
      approverOf(principal);
      if (!runtime.visible(repo) || !store.accountCanAccess(principal.accountName, repo)) throw new CanvasReadError("not_found", "No such project.");
      const existing = store.handle.prepare("SELECT task_id, status FROM youiyoux_request WHERE repo = ? AND request = ?").get(repo, pinId);
      if (existing !== undefined && existing["task_id"] !== null) {
        const taskId = String(existing["task_id"]);
        const task = store.getTask(taskId);
        return { id: taskId, title: task?.title ?? title, status: existing["status"] === null ? "queued" : String(existing["status"]), alreadyFiled: true };
      }
      const filed = fileTaskProposal(store, {
        title, repo, goal,
        acceptance: [{ id: "c1", statement: "Requested UI change from the Canvas pin is applied and verified.", how: null, evidence: ["manual-review"] }],
        planning: "required",
        filedVia: "phone",
        filedBy: { name: principal.accountName, kind: "person" as const },
        admittedRepos: [repo],
      }, now);
      if (!filed.ok) throw canvasActionError(filed.reason === "backlog-full" ? "backlog_full" : "not_filed", filed.message);
      store.handle.prepare("INSERT OR REPLACE INTO youiyoux_request (repo, request, task_id, status, filed_at, route, component, source_at, kind, proposal) VALUES (?, ?, ?, 'queued', ?, ?, ?, NULL, 'change', NULL)")
        .run(repo, pinId, filed.id, now.toISOString(), route.slice(0, 300), component.slice(0, 200));
      store.recordAction({
        at: now.toISOString(), actor: principal.accountName, repo, taskId: filed.id, runId: null,
        action: "canvas pin task filed from iPhone", outcome: "filed", source: "work", detail: `${pinId} · device ${principal.deviceId}`,
      });
      return { id: filed.id, title, status: "queued", alreadyFiled: false };
    });
    return { id: result.id, title: result.title, status: result.status };
  }

  function pinById(reads: CanvasReadDeps, scope: CanvasScope, project: unknown, screen: string | undefined, pinId: string): CanvasPin | null {
    return canvasPins(reads, scope, { project, ...(screen === undefined ? {} : { screen }) }).pins.find(one => one.id === pinId) ?? null;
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
      case "canvas.pin.create": {
        approverOf(principal);
        const repo = resolveCanvasProject(scope, params["project"]);
        const screenId = typeof params["screen"] === "string" ? params["screen"] : "";
        const body = cleanPinBody(params["body"]);
        const kind = params["kind"] === "comment" ? "comment" : params["kind"] === undefined || params["kind"] === "change" ? "change" : null;
        if (kind === null) throw new CanvasReadError("invalid_params", "kind must be change or comment");
        const xRaw = params["x"], yRaw = params["y"];
        if (typeof xRaw !== "number" || !Number.isFinite(xRaw) || typeof yRaw !== "number" || !Number.isFinite(yRaw)) {
          throw new CanvasReadError("invalid_params", "x and y must be numbers between 0 and 1");
        }
        const xFrac = Math.min(0.98, Math.max(0.02, Math.round(xRaw * 10_000) / 10_000));
        const yFrac = Math.min(0.98, Math.max(0.02, Math.round(yRaw * 10_000) / 10_000));
        const createTask = params["createTask"] === true;
        const variantRaw = params["variant"];
        const variant = variantRaw === "light" || variantRaw === "dark" || variantRaw === "desktop" || variantRaw === "mobile" ? variantRaw : null;
        const listing = await canvasList(reads, scope, params["project"]);
        const matchSection = listing.sections.find(sec => sec.screens.some(one => one.id === screenId));
        const matchScreen = matchSection?.screens.find(one => one.id === screenId);
        if (matchSection === undefined || matchScreen === undefined) throw new CanvasReadError("not_found", "No such screen on this Canvas.");
        if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
        const dir = safeRequestsDir(repo, true);
        const pinId = `r-${randomBytes(5).toString("hex")}`;
        const nowIso = runtime.clock().toISOString();
        const isApp = matchSection.kind === "app" && screenId.startsWith("app:");
        const surface = isApp ? screenId.slice(4).split("/")[0] : null;
        const route = isApp ? screenId : (matchScreen.path ?? matchScreen.title);
        const canvasMeta: Record<string, unknown> = {
          xFrac, yFrac, route,
          isDraft: !createTask,
          linkedTaskId: null,
          ...(surface !== null ? { surface } : {}),
          ...(variant === "light" || variant === "dark" ? { state: variant } : {}),
        };
        const recordPayload: Record<string, unknown> = {
          schema: "youi.request/v1",
          id: pinId,
          project: listing.project.name || basename(repo),
          kind,
          status: "open",
          body,
          author: { kind: "person", name: principal.accountName },
          createdAt: nowIso,
          updatedAt: nowIso,
          target: { route, scope: "here", name: matchScreen.title },
          canvas: canvasMeta,
          thread: [],
        };
        writePinJsonAtomic(dir, `${pinId}.json`, recordPayload);
        let task: { id: string; title: string; status: string } | null = null;
        if (createTask) {
          task = fileTaskForPin(principal, repo, pinId, body, route, matchScreen.title);
          canvasMeta["isDraft"] = false;
          canvasMeta["linkedTaskId"] = task.id;
          writePinJsonAtomic(dir, `${pinId}.json`, recordPayload);
        }
        deps.onMutated?.();
        const created = pinById(reads, scope, params["project"], screenId, pinId);
        return { pin: created, ...(task === null ? {} : { task }) };
      }
      case "canvas.pin.task": {
        approverOf(principal);
        const repo = resolveCanvasProject(scope, params["project"]);
        const pinId = typeof params["pin"] === "string" ? params["pin"] : "";
        if (!REQUEST_ID.test(pinId)) throw new CanvasReadError("invalid_params", "pin must be a pin id");
        if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
        const dir = safeRequestsDir(repo, false);
        const raw = readPinJson(dir, pinId);
        const body = cleanPinBody(raw["body"]);
        const target = typeof raw["target"] === "object" && raw["target"] !== null && !Array.isArray(raw["target"]) ? raw["target"] as Record<string, unknown> : {};
        const canvasMeta = typeof raw["canvas"] === "object" && raw["canvas"] !== null && !Array.isArray(raw["canvas"]) ? raw["canvas"] as Record<string, unknown> : {};
        const route = typeof canvasMeta["route"] === "string" ? canvasMeta["route"] : typeof target["route"] === "string" ? target["route"] : "/";
        const component = typeof target["name"] === "string" && target["name"].trim() !== "" ? target["name"].trim() : route;
        const task = fileTaskForPin(principal, repo, pinId, body, route, component);
        canvasMeta["isDraft"] = false;
        canvasMeta["linkedTaskId"] = task.id;
        raw["canvas"] = canvasMeta;
        raw["updatedAt"] = runtime.clock().toISOString();
        writePinJsonAtomic(dir, `${pinId}.json`, raw);
        deps.onMutated?.();
        const updated = pinById(reads, scope, params["project"], undefined, pinId);
        return { pin: updated, task };
      }
      case "canvas.pin.status": {
        approverOf(principal);
        const repo = resolveCanvasProject(scope, params["project"]);
        const pinId = typeof params["pin"] === "string" ? params["pin"] : "";
        if (!REQUEST_ID.test(pinId)) throw new CanvasReadError("invalid_params", "pin must be a pin id");
        const nextStatus = params["status"] === "open" || params["status"] === "addressed" ? params["status"] : null;
        if (nextStatus === null) throw new CanvasReadError("invalid_params", "status must be open or addressed");
        if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
        const dir = safeRequestsDir(repo, false);
        const raw = readPinJson(dir, pinId);
        raw["status"] = nextStatus;
        raw["updatedAt"] = runtime.clock().toISOString();
        writePinJsonAtomic(dir, `${pinId}.json`, raw);
        deps.onMutated?.();
        const updated = pinById(reads, scope, params["project"], undefined, pinId);
        return { pin: updated };
      }
      case "canvas.capture.status": {
        const repo = resolveCanvasProject(scope, params["project"]);
        if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
        return { status: captures.status(String(params["project"]), repo) };
      }
      case "canvas.capture.start": {
        approverOf(principal);
        const repo = resolveCanvasProject(scope, params["project"]);
        if (!scope.canSee(repo)) throw new CanvasReadError("not_found", "No such project.");
        const targetRaw = params["target"];
        const target = targetRaw === undefined || targetRaw === null || targetRaw === "all" ? "all"
          : targetRaw === "web" || targetRaw === "app" ? targetRaw : null;
        if (target === null) throw new CanvasReadError("invalid_params", "target must be all, web, or app");
        const surfaceRaw = params["surface"];
        const surface = typeof surfaceRaw === "string" && /^[a-z0-9-]{1,40}$/.test(surfaceRaw) ? surfaceRaw : undefined;
        const status = captures.start({ projectId: String(params["project"]), repo, target, ...(surface !== undefined ? { surface } : {}) });
        store.recordAction({
          at: runtime.clock().toISOString(), actor: principal.accountName, repo, taskId: null, runId: null,
          action: "canvas capture started from iPhone", outcome: "started", source: "work", detail: `target=${target} · device ${principal.deviceId}`,
        });
        return { status };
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
