/**
 * `toolroll up` as two processes (docs/plans/isolated-checks.md, stage 1): the console (HTTP: serving, reading and the
 * person's ceremonies) and the worker (the watch loops: builds, checks, batch checks, follow-ups, reconcilers, the
 * storage sweep and checkout sizing). `up` itself keeps the identities it minted (the approver's login, the runner and
 * its token), supervises both with controller-supervisor, and relays between them. Nothing here grants authority:
 * each role is handed only what it needs, by message, never on a command line or in the environment.
 *
 * What each holds:
 *   console  the database, the console's own session and sign-in secrets, the attach (instance) secret, push keys, the
 *            port. Never the runner token: it can't claim, lease or build.
 *   worker   the database and the runner name and token, for the watch leases and claims. It opens no port and mints
 *            no console session or attach secret.
 * Both are the same user on the same database folder, so files beside the database (the saved login, tool secrets)
 * are reachable by either: the split keeps secrets out of each other's memory and messages, not out of the folder.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

export type UpRoleName = "console" | "worker";

export type UpConsoleConfig = {
  host: string;
  port: number;
  allowedHosts: string[] | null;
  publicUrl: string | null;
  localRunner: string;
  poolRoot: string;
  repos: string[];
  projectRoots: string[];
  /** Saved project lines this `up` start deferred because their folder could not be read yet. */
  deferredRepos?: string[];
  registryPath: string;
  editor: boolean;
  /** Easy-start C4: how `up` itself was authorised at this start ("full": a password verified; "local": local mode's
   * owner; "none": nothing). The console mints a sign-in link only of this kind, whatever a later message asks for. */
  startAuthority: UpStartAuthority;
};

/** How an `up` start was authorised (resolveUpApprover). */
export type UpStartAuthority = "full" | "local" | "none";

export type UpWorkerConfig = {
  runner: string;
  token: string;
  repos: string[];
  pinnedRepos: string[];
  projectRoots: string[];
  registryPath: string;
  pool: string;
  forMs: number | null;
  publicUrl: string | null;
  stopGraceMs: number;
  verbose: boolean;
  terminal: boolean;
  /** How long a start waits for a predecessor's watch lease to expire (a crashed worker's, after a restart). */
  leaseWaitMs: number;
  /** Saved projects this start couldn't reach (a folder that didn't answer, a drive not connected): looked at again
   * while it runs, and connected once they answer, on the same saved-list authority the start had. */
  deferredRepos?: string[];
  /** Each of those lines' removal count when this start read the saved list: a different count at binding means it was
   * removed since (even if saved again), and the start's authority for it is gone. */
  deferredGenerations?: Record<string, number>;
  /** Saved projects this start hasn't probed yet: probed concurrently after surfaces bind so the console answers first. */
  startupProbeRepos?: string[];
  /** The saved line each of `repos` was proved from: a project stays while its line is saved, whatever else answers. */
  repoLines?: Record<string, string[]>;
};

export type UpRoleStart =
  | { type: "start"; role: "console"; databaseFile: string; containment: string | null; build: string; config: UpConsoleConfig }
  | { type: "start"; role: "worker"; databaseFile: string; containment: string | null; build: string; config: UpWorkerConfig };

export type ParentToRole =
  | { type: "repos"; repos: string[] }
  | { type: "deferred"; repos: string[]; unavailable?: string[] }
  | { type: "engine-checkpoint"; active: boolean }
  | { type: "stopping" }
  | { type: "hard-stop" }
  /** A full link names its account; a local one names none (the console reads local mode's owner itself). */
  | { type: "sign-in-link"; id: number; kind: "full"; account: string }
  | { type: "sign-in-link"; id: number; kind: "local" };

export type RoleToParent =
  | { type: "ready"; role: UpRoleName; build: string; pid: number; url: string | null; port: number | null }
  | { type: "log"; line: string }
  | { type: "repos"; repos: string[] }
  /** The saved projects the worker still holds start authority for (it only ever shrinks: connected or removed). */
  | { type: "deferred"; repos: string[]; unavailable?: string[] }
  /** Worker reports live Rust engine WAL checkpoint ownership (`true` when engine is up, `false` during outage). */
  | { type: "engine-checkpoint"; active: boolean }
  | { type: "failed"; reason: "port-busy" | "start"; detail: string }
  | { type: "fatal"; detail: string }
  | { type: "sign-in-link"; id: number; link: string | null }
  | { type: "closed"; problem: string | null }
  /** Self-healing, item 6: the worker's word every few seconds that its event loop runs, with each project loop's
   * state. `up`'s watchdog restarts a worker that stops saying it (a blocked event loop), or whose stop overruns. */
  | { type: "alive"; stopping: boolean; repos: WorkerLoopHealth[]; liveBuilds: number };

/** One project loop's state, as the worker reports it to `up` (RoleToParent "alive"). */
export type WorkerLoopHealth = { repo: string; leaseLive: boolean; lastPassAt: string | null; stopping: boolean; cleanup: string | null };

/** One role's side of the channel: the same shape over IPC (a child process) and in memory (one process). */
export type RolePort = {
  send: (message: RoleToParent) => void;
  onMessage: (handler: (message: ParentToRole) => void) => void;
  /** First call: drain. Every later call: stop now (the second signal's hard stop). */
  onStop: (handler: (hard: boolean) => void) => void;
  /** End this process now with `code` (self-healing, item 6: a stop that overran its deadline, after its own builds
   * were proved stopped). Only a role in a process of its own has it; a role sharing `up`'s process never exits it. */
  exit?: (code: number) => void;
};

const MAX_TEXT = 16_384;
const MAX_LIST = 4_096;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = MAX_TEXT): value is string => typeof value === "string" && value.length <= max;
const nonEmpty = (value: unknown, max = MAX_TEXT): value is string => text(value, max) && value !== "" && !value.includes("\0");
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.length <= MAX_LIST && value.every(one => nonEmpty(one));
const whole = (value: unknown, min = 0, max = 2_147_483_647): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const orNull = <T>(value: unknown, check: (one: unknown) => one is T): boolean => value === null || check(value);

/** The parent's word to a role, checked before anything acts on it. */
export function parentMessage(value: unknown): ParentToRole | null {
  if (!isObject(value)) return null;
  switch (value["type"]) {
    case "repos": return texts(value["repos"]) ? { type: "repos", repos: [...value["repos"]] } : null;
    case "deferred":
      if (!texts(value["repos"])) return null;
      if (value["unavailable"] !== undefined && !texts(value["unavailable"])) return null;
      return {
        type: "deferred",
        repos: [...value["repos"]],
        ...(value["unavailable"] === undefined ? {} : { unavailable: [...value["unavailable"]] }),
      };
    case "engine-checkpoint": return typeof value["active"] === "boolean" ? { type: "engine-checkpoint", active: value["active"] } : null;
    case "stopping": return { type: "stopping" };
    case "hard-stop": return { type: "hard-stop" };
    case "sign-in-link": {
      if (!whole(value["id"])) return null;
      // Exactly one of two shapes: a kind this build doesn't name, or a local request carrying an account, is no request.
      if (value["kind"] === "full") return nonEmpty(value["account"], 256) ? { type: "sign-in-link", id: value["id"], kind: "full", account: value["account"] } : null;
      if (value["kind"] === "local") return value["account"] === undefined ? { type: "sign-in-link", id: value["id"], kind: "local" } : null;
      return null;
    }
    default: return null;
  }
}

/** A role's word to the parent, checked before the parent relays or acts on it. */
export function roleMessage(value: unknown, role: UpRoleName): RoleToParent | null {
  if (!isObject(value)) return null;
  switch (value["type"]) {
    case "ready":
      if (value["role"] !== role || !nonEmpty(value["build"], 512) || !whole(value["pid"], 1)) return null;
      if (!orNull(value["url"], (one): one is string => nonEmpty(one, 2_048)) || !orNull(value["port"], (one): one is number => whole(one, 1, 65_535))) return null;
      // Only the console serves: a worker that names an address is not a worker.
      if (role === "worker" && (value["url"] !== null || value["port"] !== null)) return null;
      if (role === "console" && (value["url"] === null || value["port"] === null)) return null;
      return { type: "ready", role, build: value["build"], pid: value["pid"], url: value["url"] as string | null, port: value["port"] as number | null };
    case "log": return text(value["line"]) ? { type: "log", line: value["line"] } : null;
    case "repos": return role === "worker" && texts(value["repos"]) ? { type: "repos", repos: [...value["repos"]] } : null;
    case "deferred":
      if (role !== "worker" || !texts(value["repos"])) return null;
      if (value["unavailable"] !== undefined && !texts(value["unavailable"])) return null;
      return {
        type: "deferred",
        repos: [...value["repos"]],
        ...(value["unavailable"] === undefined ? {} : { unavailable: [...value["unavailable"]] }),
      };
    case "engine-checkpoint": return role === "worker" && typeof value["active"] === "boolean" ? { type: "engine-checkpoint", active: value["active"] } : null;
    case "failed": return (value["reason"] === "port-busy" || value["reason"] === "start") && text(value["detail"]) ? { type: "failed", reason: value["reason"], detail: value["detail"] } : null;
    case "fatal": return text(value["detail"]) ? { type: "fatal", detail: value["detail"] } : null;
    case "sign-in-link": return role === "console" && whole(value["id"]) && orNull(value["link"], (one): one is string => nonEmpty(one, 2_048)) ? { type: "sign-in-link", id: value["id"], link: value["link"] as string | null } : null;
    case "closed": return orNull(value["problem"], (one): one is string => text(one)) ? { type: "closed", problem: value["problem"] as string | null } : null;
    case "alive": {
      if (role !== "worker" || typeof value["stopping"] !== "boolean" || !Array.isArray(value["repos"]) || value["repos"].length > MAX_LIST || !whole(value["liveBuilds"], 0, 1_000_000)) return null;
      const repos: WorkerLoopHealth[] = [];
      for (const one of value["repos"]) {
        if (!isObject(one) || !nonEmpty(one["repo"]) || typeof one["leaseLive"] !== "boolean" || typeof one["stopping"] !== "boolean" ||
          !orNull(one["lastPassAt"], (at): at is string => nonEmpty(at, 64)) || !orNull(one["cleanup"], (stage): stage is string => nonEmpty(stage, 256))) return null;
        repos.push({ repo: one["repo"], leaseLive: one["leaseLive"], lastPassAt: one["lastPassAt"] as string | null, stopping: one["stopping"], cleanup: one["cleanup"] as string | null });
      }
      return { type: "alive", stopping: value["stopping"], repos, liveBuilds: value["liveBuilds"] };
    }
    default: return null;
  }
}

/** The start message a role child waits for. The console's config carries no runner token; anything else refuses. */
export function startMessage(value: unknown): UpRoleStart | null {
  if (!isObject(value) || value["type"] !== "start" || !nonEmpty(value["databaseFile"], 4_096) || !orNull(value["containment"], (one): one is string => nonEmpty(one, 64)) || !nonEmpty(value["build"], 512)) return null;
  const config = value["config"];
  if (!isObject(config)) return null;
  const base = { type: "start" as const, databaseFile: value["databaseFile"], containment: value["containment"] as string | null, build: value["build"] };
  if (value["role"] === "console") {
    const keys = ["host", "port", "allowedHosts", "publicUrl", "localRunner", "poolRoot", "repos", "projectRoots", "deferredRepos", "registryPath", "editor", "startAuthority"];
    if (Object.keys(config).some(key => !keys.includes(key))) return null;
    if (!nonEmpty(config["host"], 253) || !whole(config["port"], 0, 65_535) || !orNull(config["allowedHosts"], texts) || !orNull(config["publicUrl"], (one): one is string => nonEmpty(one, 2_048)) ||
      !nonEmpty(config["localRunner"], 256) || !nonEmpty(config["poolRoot"], 4_096) || !texts(config["repos"]) || !texts(config["projectRoots"]) || (config["deferredRepos"] !== undefined && !texts(config["deferredRepos"])) || !nonEmpty(config["registryPath"], 4_096) || typeof config["editor"] !== "boolean" ||
      !(config["startAuthority"] === "full" || config["startAuthority"] === "local" || config["startAuthority"] === "none")) return null;
    return { ...base, role: "console", config: config as unknown as UpConsoleConfig };
  }
  if (value["role"] === "worker") {
    const keys = ["runner", "token", "repos", "pinnedRepos", "projectRoots", "registryPath", "pool", "forMs", "publicUrl", "stopGraceMs", "verbose", "terminal", "leaseWaitMs", "deferredRepos", "deferredGenerations", "startupProbeRepos", "repoLines"];
    if (Object.keys(config).some(key => !keys.includes(key))) return null;
    if (!nonEmpty(config["runner"], 256) || !nonEmpty(config["token"], 1_024) || !texts(config["repos"]) || !texts(config["pinnedRepos"]) || !texts(config["projectRoots"]) ||
      !nonEmpty(config["registryPath"], 4_096) || !nonEmpty(config["pool"], 4_096) || !orNull(config["forMs"], (one): one is number => whole(one, 1)) ||
      !orNull(config["publicUrl"], (one): one is string => nonEmpty(one, 2_048)) || !whole(config["stopGraceMs"], 0) || typeof config["verbose"] !== "boolean" || typeof config["terminal"] !== "boolean" || !whole(config["leaseWaitMs"], 0) ||
      (config["deferredRepos"] !== undefined && !texts(config["deferredRepos"])) ||
      (config["startupProbeRepos"] !== undefined && !texts(config["startupProbeRepos"])) ||
      (config["deferredGenerations"] !== undefined && !(isObject(config["deferredGenerations"]) && Object.values(config["deferredGenerations"]).every(one => whole(one, -1, Number.MAX_SAFE_INTEGER)))) ||
      (config["repoLines"] !== undefined && !(isObject(config["repoLines"]) && Object.values(config["repoLines"]).every(one => texts(one))))) return null;
    return { ...base, role: "worker", config: config as unknown as UpWorkerConfig };
  }
  return null;
}

/** Two ends of an in-memory channel: one process composing both roles (tests and the desktop host), same messages. */
export function memoryChannel(role: UpRoleName): { port: RolePort; parent: { send: (message: ParentToRole) => void; onMessage: (handler: (message: RoleToParent) => void) => void; stop: (hard: boolean) => void } } {
  const toParent: ((message: RoleToParent) => void)[] = [];
  const toRole: ((message: ParentToRole) => void)[] = [];
  const stops: ((hard: boolean) => void)[] = [];
  // Latch any stop delivered before the role installs its handler (e.g. while awaiting startup) and replay it on registration.
  let pendingStop: { hard: boolean } | null = null;
  // Delivered on a later turn, as IPC would be, and through the same checks: a role can't lean on synchronous replies.
  const later = (fn: () => void): void => { queueMicrotask(fn); };
  return {
    port: {
      send: message => { const checked = roleMessage(JSON.parse(JSON.stringify(message)), role); if (checked !== null) later(() => { for (const one of toParent) one(checked); }); },
      onMessage: handler => { toRole.push(handler); },
      onStop: handler => {
        stops.push(handler);
        if (pendingStop !== null) {
          const latched = pendingStop;
          pendingStop = null;
          handler(latched.hard);
        }
      },
    },
    parent: {
      send: message => { const checked = parentMessage(JSON.parse(JSON.stringify(message))); if (checked !== null) later(() => { for (const one of toRole) one(checked); }); },
      onMessage: handler => { toParent.push(handler); },
      stop: hard => {
        if (stops.length === 0) {
          pendingStop = { hard: pendingStop?.hard === true || hard };
          return;
        }
        for (const one of stops) one(hard);
      },
    },
  };
}

/** A build identity: the version and the exact code of the module that composes `up`. Both roles must report the
 * parent's own, or the parent stops rather than run a console and a worker from different builds. */
export function buildIdentity(version: string, moduleFile: string): string {
  let digest = `unreadable-${randomUUID()}`;
  try { digest = createHash("sha256").update(readFileSync(moduleFile)).digest("hex").slice(0, 16); } catch { /* unique: never equal to any other identity */ }
  return `${version}+${digest}`;
}

/** How many replacements in a row may end before becoming ready, with no refusal said, before `up` says the role is
 * still restarting (self-healing, item 6: it keeps trying, at the supervisor's capped backoff, never stops for it). */
export const ROLE_NOT_READY_REPLACEMENTS = 3;

/**
 * One supervised role's generations (Codex review round 1, finding 5): readiness is per generation, not for the role's
 * whole life. When a generation ends, the verdict is:
 * - `fail-start`: the role never became ready at all; the start fails as one, as before the split;
 * - `restart`: this generation was ready and crashed afterwards, or a replacement ended before readiness with no
 *   refusal said (a transient start failure): the supervisor starts it again, at its capped backoff. Past
 *   ROLE_NOT_READY_REPLACEMENTS of those in a row, `struggling()` says so, for a truthful "still restarting";
 * - `end`: a replacement refused to start (another build, another database, a start refused) — permanent, so the whole
 *   `up` stops rather than loop.
 */
export class RoleGenerations {
  private everReady = false;
  private generationReady = false;
  private refusal: string | null = null;
  private notReadyStreak = 0;
  /** A new generation was spawned: nothing about it is known yet. */
  spawned(): void { this.generationReady = false; this.refusal = null; }
  /** This generation became ready; true when it is the role's first readiness ever. */
  ready(): boolean { const first = !this.everReady; this.everReady = true; this.generationReady = true; return first; }
  /** This generation refused its start for good (it said why, or its build is another). */
  refused(detail: string): void { this.refusal = detail; }
  /** What this generation said when it refused, if it did. */
  refusedWith(): string | null { return this.refusal; }
  /** Whether any generation ever became ready. */
  wasReady(): boolean { return this.everReady; }
  /** Whether the current generation became ready. */
  current(): boolean { return this.generationReady; }
  /** This generation ended (not stopped by `up`): what happens next. */
  ended(): "fail-start" | "restart" | "end" {
    if (!this.everReady) return "fail-start";
    if (this.refusal !== null) return "end";
    if (this.generationReady) { this.notReadyStreak = 0; return "restart"; }
    this.notReadyStreak += 1;
    return "restart";
  }
  /** How many replacements in a row ended before readiness. */
  notReady(): number { return this.notReadyStreak; }
  /** Replacements keep ending before readiness: still restarting, not restarted. */
  struggling(): boolean { return this.notReadyStreak >= ROLE_NOT_READY_REPLACEMENTS; }
}
