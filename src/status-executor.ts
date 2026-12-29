/** The console owns admission. Each status worker owns a complete command, including diagnosis and cleanup.
 * Two slots let both agents use their budget even while the other's ACL reads block. No waiting queue. */
import { fork, type ChildProcess } from "node:child_process";
import { access, constants, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { withoutLeadTokenEnv } from "./names.js";
import { programEnv } from "./program-folders.js";
import { readAuthMode } from "./keys.js";
import type { ProviderConnection } from "./provider-connection.js";
import type { ProviderId } from "./contracts/provider.js";
import type { Schedule } from "./maintenance.js";
import type { Store } from "./store.js";
import { BACKGROUND_STATUS_TIMEOUT_MS, statusInputs } from "./status-probe.js";

type StatusSource = {
  database: string | null;
  identity: string | null;
  schema: number;
  extra: string[];
  env: Record<string, string>;
  /** By this computer's time, which the worker reads too, even when the console is given another clock. */
  deadline: number;
};
export type StatusJob = StatusSource & { provider: ProviderId; binary: string; args: readonly string[] };
export type StatusAnswer = { value: ProviderConnection; failed: boolean; installed: boolean; problem: string | null };
type Reply = { kind: "admit" } | { kind: "group"; pid: number; cwd: string; timedOut: boolean } | { kind: "result"; answer: StatusAnswer | null };

function extraFolders(store: Store, repos: () => string[]): string[] {
  const extra = [...repos()];
  // An in-memory server has no second connection. Only the paths themselves cross to the worker.
  if (store.databaseFile() === null) extra.push(...store.knownRepos(), ...store.listProjects().map(one => one.path), ...store.listWorktrees().map(one => one.path));
  return extra;
}

export function statusSource(store: Store, repos: () => string[], env: NodeJS.ProcessEnv, deadline: number): StatusSource {
  return { database: store.databaseFile(), identity: store.openedFileIdentity, schema: store.schemaVersion(), extra: extraFolders(store, repos),
    env: statusInputs(env), deadline };
}

export function stillConfigured(store: Store, repos: () => string[], env: NodeJS.ProcessEnv, job: StatusSource): boolean {
  try {
    return !store.isClosed && JSON.stringify(extraFolders(store, repos)) === JSON.stringify(job.extra)
      && JSON.stringify(statusInputs(env)) === JSON.stringify(job.env);
  } catch { return false; }
}

/** A separate process lets the OS reap an orphaned command even if the worker dies during a probe.
 * Never inherit node flags, credentials, preload hooks or stdio from the console. */
export function statusWorker(): ChildProcess {
  const source = import.meta.url.endsWith(".ts");
  return fork(source ? new URL("./status-worker-child.ts", import.meta.url) : new URL("./status-worker-child.js", import.meta.url), [], {
    execArgv: source ? ["--import", import.meta.resolve("tsx")] : [],
    env: withoutLeadTokenEnv({ ...statusInputs(process.env), PATH: process.env["PATH"], ...programEnv() }), stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

export function killGroup(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* already gone */ }
}

type Slot = { worker: ChildProcess; cancel?: () => void; exited: Promise<void> };

export class StatusExecutor {
  private readonly slots = new Set<Slot>();
  private readonly details = new WeakMap<ProviderConnection, Omit<StatusAnswer, "value">>();
  private readonly expired = new WeakMap<ProviderConnection, Promise<void>>();
  private closed = false;

  constructor(private readonly store: Store, private readonly repos: () => string[], private readonly clock: () => Date, private readonly home: string,
    private readonly schedule: Schedule) {}

  context() {
    return [statusInputs(process.env), extraFolders(this.store, this.repos)];
  }

  display(value: ProviderConnection | null | undefined) {
    return value ? this.details.get(value) : undefined;
  }

  /** A retry must use a new worker after the old command has been reaped. */
  async retryableTimeout(value: ProviderConnection, provider: ProviderId): Promise<boolean> {
    const exited = this.expired.get(value);
    if (!exited) return false;
    this.expired.delete(value);
    await exited;
    return !this.closed && !this.store.isClosed && readAuthMode(provider, this.home) === "subscription";
  }

  /** An API key or file login has no status command. Match resolveExecutable on detection's absolute
   * PATH without blocking the console. This bit is only for the installed indicator. */
  async installed(value: ProviderConnection | undefined, binary: string, path: string): Promise<boolean> {
    const known = this.display(value);
    if (known) return known.installed;
    for (const folder of path.split(delimiter)) {
      if (!folder) continue;
      const file = join(folder, binary);
      try {
        await access(file, constants.X_OK);
        await realpath(file);
        return true;
      } catch { /* next folder */ }
    }
    return false;
  }

  private open(): Slot {
    const worker = statusWorker();
    const slot: Slot = { worker, exited: new Promise<void>(done => worker.once("close", () => {
      this.slots.delete(slot);
      done();
    })) };
    worker.on("error", () => slot.cancel?.());
    this.slots.add(slot);
    return slot;
  }

  async check(provider: ProviderId, binary: string, args: readonly string[]): Promise<ProviderConnection> {
    const deadline = this.clock().getTime() + BACKGROUND_STATUS_TIMEOUT_MS;
    const left = () => deadline - this.clock().getTime();
    let answer: StatusAnswer | null = null;
    let expired: Promise<void> | undefined;
    try {
      const until = Date.now() + left(); // wall-clock: the worker compares it with its own time
      const job = { ...statusSource(this.store, this.repos, process.env, until), provider, binary, args };
      const slot = [...this.slots].find(one => !one.cancel) ?? (this.slots.size < 2 && !this.closed ? this.open() : null);
      if (!this.closed && slot) {
        const result = await this.submit(slot, job, left);
        if (result === "timeout") expired = slot.exited;
        else answer = result;
      }
    } catch { /* unreadable records or worker creation failure */ }
    const checkedAt = this.clock().toISOString();
    const value: ProviderConnection = answer ? { ...answer.value, checkedAt } : { state: "unverified", mode: "subscription", checkedAt };
    if (expired) {
      value.timedOut = true;
      this.expired.set(value, expired);
    }
    this.details.set(value, { failed: answer?.failed ?? true, installed: answer?.installed ?? false, problem: answer?.problem ?? null });
    return value;
  }

  private submit(slot: Slot, job: StatusJob, left: () => number): Promise<StatusAnswer | "timeout" | null> {
    const { worker } = slot;
    const current = () => !this.closed && left() > 0 && readAuthMode(job.provider, this.home) === "subscription" && stillConfigured(this.store, this.repos, process.env, job);
    const temp = resolve(tmpdir());
    worker.ref();
    worker.channel?.ref();
    return new Promise(done => {
      // `timedOut` is the worker's word that the deadline ended the command, never inferred from when a reply arrived.
      let stopping = false, pid = 0, timedOut = false, cwd = "";
      let reap: NodeJS.Timeout | undefined;
      const cancel = (expired = false) => {
        if (stopping) return;
        stopping = true;
        // A blocked ACL lookup, refusal or worker crash never authorizes a second launch.
        done(expired && (pid > 0 || timedOut) ? "timeout" : null);
        // Give the worker time to kill the group, close pipes and remove its temporary directory.
        reap = setTimeout(() => worker.kill("SIGKILL"), 750);
        // At expiry the command owns its normal SIGTERM / SIGKILL grace. Shutdown interrupts it.
        if (!expired && worker.connected) worker.send("stop");
      };
      const stopTimer = this.schedule(() => cancel(true), Math.max(0, left()));
      const finish = (reply: StatusAnswer | null) => {
        stopTimer();
        clearTimeout(reap);
        worker.off("message", receive);
        worker.off("close", failed);
        delete slot.cancel;
        worker.unref();
        worker.channel?.unref();
        done(!stopping && current() ? reply : null);
      };
      const failed = () => {
        killGroup(pid);
        if (dirname(cwd) === temp && /^toolroll-status-[a-zA-Z0-9]{6}$/.test(basename(cwd))) {
          void rm(cwd, { recursive: true, force: true }).catch(() => {});
        }
        finish(null);
      };
      const receive = (reply: Reply) => {
        if (reply.kind === "group") {
          ({ pid, cwd, timedOut } = reply);
        }
        else if (reply.kind === "admit") worker.send(!stopping && current());
        else if (reply.kind === "result") {
          // The worker timer can fire first. Use the same exit barrier as a console timeout.
          if (timedOut) cancel(true);
          if (!stopping) finish(reply.answer);
          else worker.kill("SIGKILL");
        }
      };
      slot.cancel = cancel;
      worker.on("message", receive);
      worker.once("close", failed);
      try { worker.send(job); } catch { cancel(); }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slots].map(slot => {
      // Idle slots do not keep a console alive, but an explicit close must wait for their exit.
      slot.worker.ref();
      if (slot.cancel) slot.cancel();
      else slot.worker.kill("SIGKILL");
      return slot.exited;
    }));
  }
}
