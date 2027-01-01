import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { classifyCliInstall, compareVersions, installIdentity, isAutoUpdateSafe, stableVersion, type CliInstall } from "./cli-freshness.js";
import { durableJson, updateActivationGated } from "./update-primitives.js";
import { nativeReleases } from "./cli-launch.js";
import { locateProgram } from "./program-folders.js";
import type { Store } from "./store.js";
import { activeUpdateWork, updateAdmissionPaused } from "./update-gate.js";

type MaintainedTool = "claude" | "codex";
const policy = z.enum(["off", "remind", "auto-when-idle"]);
const version = z.string().refine(stableVersion);
const time = z.number().int().nonnegative();
const approval = z.strictObject({
  actor: z.string(), generation: time, database: z.string(), launcher: z.string(), real: z.string(), feed: z.string(),
  before: version, target: version, identity: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), approvedAt: time,
});
const attempt = z.strictObject({
  id: z.string(), before: version, target: version, after: version.nullable(), rollback: z.array(z.string()),
  actor: z.string(), started: time, ended: time.nullable(), result: z.enum(["pending", "ok", "failed", "interrupted"]),
  reason: z.string().nullable(),
});
const schema = z.strictObject({
  tool: z.enum(["claude", "codex"]), policy, approval: approval.nullable(),
  firstSeen: time.nullable(), history: z.array(attempt).max(100),
});
type Ledger = z.infer<typeof schema>;
type Proof = { actor: string; generation: number; method: string };
type Observation = { install: CliInstall; installed: string | null; latest: string | null };
type Host = { home?: string; path?: string; signal?: AbortSignal; clock?: () => number };

function privatePath(file: string, folder: boolean) {
  const s = lstatSync(file);
  if (s.uid !== process.getuid?.() || (s.mode & 0o7777) !== (folder ? 0o700 : 0o600) ||
      !(folder ? s.isDirectory() : s.isFile() && s.nlink === 1) || realpathSync(file) !== file) {
    throw Error("Unsafe CLI maintenance state.");
  }
}

function directory(store: Store): string {
  const file = store.databaseFile();
  if (!file) throw Error("CLI maintenance needs a saved workspace.");
  return join(realpathSync(dirname(file)), "cli-maintenance");
}

// The same open-file lock is inherited by the probe. A crash releases it only
// after the last process exits. Different providers never share a lock.
function lock(root: string, tool: MaintainedTool, releases?: string): number | null {
  privatePath(root, true);
  const path = releases ?? join(root, tool + ".lock");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (releases ? constants.O_DIRECTORY : constants.O_CREAT), 0o600);
  try {
    if (!releases) privatePath(path, false);
    const held = spawnSync("/usr/bin/perl", ["-T", "-e", "flock(STDIN, 6) or exit 1"], {
      cwd: "/", env: {}, stdio: [fd, "ignore", "ignore"],
    });
    const opened = fstatSync(fd), current = lstatSync(path);
    if (held.status === 0 && opened.ino === current.ino && opened.dev === current.dev) return fd;
    if (held.status !== 1) throw Error("Couldn’t lock CLI maintenance.");
  } catch (error) { closeSync(fd); throw error; }
  closeSync(fd);
  return null;
}

const keyFile = (root: string, tool: MaintainedTool) => join(root, tool + ".key");
function mac(root: string, value: Ledger): string {
  const key = keyFile(root, value.tool);
  privatePath(key, false);
  const bytes = readFileSync(key);
  if (bytes.length !== 32) throw Error("Invalid maintenance key.");
  return createHmac("sha256", bytes).update("toolroll.cli-maintenance.v1\0").update(JSON.stringify(value)).digest("hex");
}

function read(root: string, tool: MaintainedTool): Ledger {
  const file = join(root, tool + ".json");
  if (!lstatSync(file, { throwIfNoEntry: false })) return { tool, policy: "remind", approval: null, firstSeen: null, history: [] };
  privatePath(root, true);
  privatePath(file, false);
  if (lstatSync(file).size > 1_000_000) throw Error("Invalid CLI maintenance ledger.");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const value = schema.parse(raw.value);
  if (value.tool !== tool || raw.signature !== mac(root, value)) throw Error("Couldn’t verify CLI maintenance history.");
  return value;
}

function save(root: string, data: Ledger) {
  const value = schema.parse(data);
  const file = join(root, data.tool + ".json");
  const key = keyFile(root, data.tool);
  if (!lstatSync(key, { throwIfNoEntry: false })) writeFileSync(key, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
  const signature = mac(root, value);
  durableJson(file, { value, signature });
}

export function maintenancePolicy(store: Store, tool: MaintainedTool) {
  return store.databaseFile() ? read(directory(store), tool).policy : "remind";
}

// Persist the launcher and binary identity across the release delay. The
// directory chain is checked separately at admission and again at execution.
function approvedFiles(install: CliInstall) {
  return [install.launcher, install.real].map(file => {
    const stat = lstatSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":");
  }).join("/");
}

function operator(store: Store, proof: Pick<Proof, "actor" | "generation">) {
  const account = store.accountOf(proof.actor);
  return account?.revokedAt === null && account.generation === proof.generation && store.isInstanceOperator(proof.actor) && !store.isDemo();
}

// Only opt into an exact, already staged native release. A self-updater that
// chooses "latest" can install a different release after consent.
function binary(home: string, tool: MaintainedTool, release: string) {
  const root = nativeReleases(home, tool);
  return tool === "claude" ? join(root, release) : join(root, release, "bin/codex");
}

export function setMaintenancePolicy(store: Store, tool: MaintainedTool, mode: string, proof: Proof, now: Date,
  target?: string, sha256?: string, host: Host = {}) {
  const root = directory(store);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const fd = lock(root, tool);
  if (fd === null) throw Error("Maintenance is running. Try again when it finishes.");
  try {
    const value = read(root, tool);
    if (value.history.at(-1)?.result === "pending") throw Error("Reconcile the interrupted update first.");
    value.policy = policy.parse(mode);
    value.approval = null;
    value.firstSeen = null;
    if (mode === "auto-when-idle") {
      const home = host.home ?? homedir();
      const row = store.handle.prepare("SELECT installed, latest FROM runtime_check WHERE tool = ?").get(tool);
      const launcher = locateProgram(tool, host.path);
      if (process.platform !== "darwin" || !stableVersion(target) || !stableVersion(row?.["installed"]) || row?.["latest"] !== target ||
          launcher !== join(home, ".local/bin", tool) || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) throw Error("Check the native CLI, target version and SHA-256 first.");
      const before = row["installed"];
      const install = classifyCliInstall(tool, launcher, before, home);
      if (!installIdentity(install) || !install.feed || install.real !== binary(home, tool, before) ||
          compareVersions(target, before) <= 0 || target.split(".")[0] !== before.split(".")[0]) throw Error("This installation needs a manual update.");
      value.approval = { actor: proof.actor, generation: proof.generation, database: store.databaseFile()!, launcher,
        real: install.real, feed: install.feed, before, target, identity: approvedFiles(install), sha256, approvedAt: now.getTime() };
      value.firstSeen = now.getTime();
    }
    store.transact(() => {
      if (!["fresh-password", "password-now"].includes(proof.method) || !operator(store, proof)) throw Error("An operator must confirm with their password.");
      save(root, value);
    });
  } finally { closeSync(fd); }
}

function idle(store: Store, tool: MaintainedTool): boolean {
  const db = store.handle;
  const work = activeUpdateWork(db);
  if (updateActivationGated(dirname(store.databaseFile()!)) || updateAdmissionPaused(db) || work["terminals"] || work["stopping"] || work["coding"] || work["codingDeliveries"]) return false;
  return !db.prepare(`SELECT 1 FROM run WHERE outcome IS NULL AND provider = ?
    UNION ALL SELECT 1 FROM claim c WHERE released_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM run r WHERE r.lease_id=c.lease_id AND r.outcome IS NULL)
    UNION ALL SELECT 1 FROM chat_turn WHERE provider IN (?, ?) AND state IN ('queued','running')
    UNION ALL SELECT 1 FROM mate_turn WHERE state IN ('queued','running')
    UNION ALL SELECT 1 FROM flexible_thread_launch WHERE provider = ? AND state != 'exited'
    UNION ALL SELECT 1 FROM direct_chat_turn t JOIN direct_chat_thread d ON d.id=t.thread_id
      WHERE d.provider = ? AND t.status='running' LIMIT 1`).get(tool, tool, tool + "-subscription", tool, tool);
}

/** No home, credentials, network, user configuration or writes. Even a version
 * probe is an executable and must stay inside a separate, read-only fence. */
async function maintenanceVersion(file: string, cwd: string, fd: number, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== "darwin" || signal?.aborted) return null;
  const profile = `(version 1)(deny default)(import "dyld-support.sb")(allow process-exec)(allow sysctl-read)
    (allow file-read* (subpath "/usr/lib") (subpath "/System") (subpath "/bin") (literal "/dev/null") (literal (param "CLI")))`;
  return new Promise(resolve => {
    const child = spawn("/usr/bin/sandbox-exec", ["-D", "CLI=" + file, "-p", profile, file, "--version"], {
      cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd, LANG: "C", CI: "1" },
      detached: true, stdio: ["ignore", "pipe", "pipe", fd],
    });
    let text = "", output = "", stopped = false;
    const stop = () => {
      stopped = true;
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    const timer = setTimeout(stop, 15_000);
    signal?.addEventListener("abort", stop, { once: true });
    const take = (chunk: Buffer, stdout: boolean) => {
      if (stopped) return;
      text += chunk.toString();
      if (stdout) output += chunk.toString();
      if (text.length > 16_384 || /password:|\by\s*\/\s*n\b|\byes\s*\/\s*no\b|press (?:any key|enter|return)|continue\?|proceed\?/i.test(text)) stop();
    };
    child.stdout?.on("data", chunk => take(chunk, true));
    child.stderr?.on("data", chunk => take(chunk, false));
    child.on("error", () => { stopped = true; });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      const found = /^(?:codex-cli )?v?(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(output.trim())?.[1];
      resolve(!stopped && code === 0 && stableVersion(found) ? found : null);
    });
  });
}

async function sha(file: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

/** The lock covers policy, reservation, installation and verification. The
 * atomic switch keeps the old executable intact, including for rollback. */
export async function maintainCli(store: Store, tool: MaintainedTool, observed: Observation | null, host: Host = {}) {
  if (!store.databaseFile() || maintenancePolicy(store, tool) !== "auto-when-idle") return null;
  const root = directory(store), fd = lock(root, tool);
  if (fd === null) return null;
  const clock = host.clock ?? Date.now;
  let machine: number | null = null;
  try {
    const value = read(root, tool), grant = value.approval;
    const last = value.history.at(-1);
    if (last?.result === "pending") {
      last.result = "interrupted";
      last.reason = "Check the installed version before retrying.";
      last.ended = clock();
      save(root, value);
      return last;
    }
    if (value.policy !== "auto-when-idle" || !grant || grant.database !== store.databaseFile() || !operator(store, grant)) return null;
    if (!observed || observed.latest !== grant.target || observed.install.feed !== grant.feed) {
      if (value.firstSeen !== null) { value.firstSeen = null; save(root, value); }
      return null;
    }
    if (value.firstSeen === null) { value.firstSeen = clock(); save(root, value); return null; }
    const { before, target, launcher, real } = grant;
    const { install } = observed;
    const home = host.home ?? homedir();
    const staged = binary(home, tool, target);
    const prior = value.history.filter(row => row.result !== "ok");
    const verifiedIdentity = installIdentity(install);
    const ready = () => !host.signal?.aborted && observed.installed === before && install.launcher === launcher &&
      install.tool === tool && install.real === real && locateProgram(tool, host.path) === launcher &&
      classifyCliInstall(tool, launcher, before, home).feed === grant.feed &&
      isAutoUpdateSafe(install, {
        approved: operator(store, grant), policyCurrent: value.policy === "auto-when-idle" && approvedFiles(install) === grant.identity,
        pinned: false, managedRoot: launcher === join(home, ".local/bin", tool) && real === binary(home, tool, before),
        guardReady: process.platform === "darwin", exactTarget: observed.latest === target, verifiedIdentity,
        installed: before, target, firstSeenMs: value.firstSeen!, lastFailureMs: prior.at(-1)?.ended ?? null, nowMs: clock(),
      });
    if (!verifiedIdentity || prior.filter(one => one.target === target).length >= 2 || !ready() || !idle(store, tool)) return null;
    const candidate = { ...install, launcher: staged, real: staged };
    const stagedStamp = installIdentity(candidate);
    if (!stagedStamp) return null;
    machine = lock(root, tool, nativeReleases(home, tool));
    if (machine === null) return null;
    const row: z.infer<typeof attempt> = {
      id: randomUUID(), actor: grant.actor, before, target, after: null,
      rollback: ["/bin/ln", "-sfn", real, launcher], started: clock(), ended: null, result: "pending", reason: null,
    };
    value.history = [...value.history.slice(-99), row];
    if (!ready() || installIdentity(candidate) !== stagedStamp) return null;
    save(root, value);
    const temp = join(root, row.id);
    try {
      if (await sha(staged, host.signal) !== grant.sha256 || !ready() || installIdentity(candidate) !== stagedStamp) throw Error("changed");
      if (await maintenanceVersion(real, root, fd, host.signal) !== before ||
          installIdentity(candidate) !== stagedStamp || await maintenanceVersion(staged, root, fd, host.signal) !== target) throw Error("probe");
      symlinkSync(staged, temp);
      try {
        if (!idle(store, tool)) {
          value.history.pop();
          save(root, value);
          return null;
        }
        store.transact(() => {
          if (!ready() || updateAdmissionPaused(store.handle) || updateActivationGated(dirname(store.databaseFile()!)) ||
              installIdentity(candidate) !== stagedStamp || realpathSync(temp) !== staged ||
              !store.handle.prepare("SELECT 1 FROM model_watch WHERE enabled = 1").get() ||
              !store.handle.prepare("SELECT 1 FROM runtime_check WHERE tool=? AND installed=? AND latest=?").get(tool, before, target)) throw Error("changed");
          renameSync(temp, launcher);
        });
      } finally {
        if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
      }
      const updated = classifyCliInstall(tool, launcher, target, home);
      const identity = installIdentity(updated);
      if (!identity || updated.real !== staged || await sha(staged, host.signal) !== grant.sha256 || installIdentity(updated) !== identity) throw Error("changed");
      row.after = await maintenanceVersion(staged, root, fd, host.signal);
      if (!row.after || compareVersions(row.after, target) < 0 || installIdentity(updated) !== identity) throw Error("verify");
      row.result = "ok";
      value.approval = null;
      value.policy = "remind";
    } catch (error) {
      row.result = "failed";
      const stage = error instanceof Error ? error.message : "";
      row.reason = stage === "probe" ? "Couldn’t verify the staged CLI. Check both versions." :
        stage === "changed" ? "The installation or approval changed. Check versions again." :
        "Couldn’t verify the installed CLI. Check versions before retrying.";
    }
    row.ended = clock();
    save(root, value);
    return row;
  } finally {
    if (machine !== null) closeSync(machine);
    closeSync(fd);
  }
}
