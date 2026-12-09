/**
 * Which processes hold a runner's credential, kept beside the plane's database so a later `up` can prove the previous
 * holder is gone (docs: the 2026-10-29 deploy incident). `toolroll up` registers its runner, then records itself and
 * every role child it hands the token to, each by process id AND start time, before the child receives the token.
 *
 * The pre-engine signed-record writer stays in TS until Rust owns `toolroll up` bootstrapping. All record reading,
 * HMAC verification, and live runner-holder proofs route through native Rust `toolroll-engine liveness`.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execEngineLivenessSync } from "./engine-launch.js";
import { sameMachineHost } from "./machine-identity.js";
import { identityProvider, lstartToIso, processIdentity, type IdentityProvider } from "./process-identity.js";
import type { Runner } from "./runner.js";

export type RunnerProcessRole = "up" | "console" | "worker";
/** `started`: the process's identity (process-identity.ts), `proc:<boot id>:<ticks>`, `darwin:<boot>:<sec>:<usec>`, or an ISO second. */
export type RunnerProcess = { pid: number; role: RunnerProcessRole; started: string };
export type RunnerProcessRecord = {
  v: 1;
  runner: string;
  host: string;
  registeredAt: string;
  /** A digest of the plane's credential hash for this registration: it names the incarnation, it proves nothing. */
  credential: string;
  processes: RunnerProcess[];
  /** Authenticated with the plane's stored credential hash; legacy/forged records prove nothing. */
  signature?: string;
};

export const RUNNER_PROCESS_DIR = "runner-processes";

/** The namespace is created before builds launch and denied by name, including in a shared state folder. */
export function ensureRunnerProcessFolder(folder: string): void {
  ensurePrivateStateFolder(folder, "runner process");
}

/** A Toolroll-owned folder beside the database: made owner-only if missing (never through a parent it would also make),
 * then proved a real folder (lstat: no link followed), owner-only (0700), owned by this user, and at exactly the pinned
 * path it was named by (its real path is that literal path). Anything else is refused, never repaired or followed. */
export function ensurePrivateStateFolder(folder: string, what: string): void {
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
    || (process.getuid && stat.uid !== process.getuid()) || realpathSync(folder) !== resolve(folder)) throw Error(`Untrusted ${what} folder`);
}

export function sealRunnerProcessRecord(record: RunnerProcessRecord, credentialHash: string): RunnerProcessRecord {
  const plain: Omit<RunnerProcessRecord, "signature"> = {
    v: record.v,
    runner: record.runner,
    host: record.host,
    registeredAt: record.registeredAt,
    credential: record.credential,
    processes: record.processes.map(p => ({ pid: p.pid, role: p.role, started: p.started })),
  };
  return { ...plain, signature: createHmac("sha256", credentialHash).update(JSON.stringify(plain)).digest("hex") };
}

/** Where a runner's record lives: beside the database, under a name derived from the runner's (never the name itself). */
export function runnerProcessFile(databaseFile: string, runner: string): string {
  let database = databaseFile;
  try { database = realpathSync(databaseFile); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return join(realpathSync(dirname(database)), RUNNER_PROCESS_DIR, `${createHash("sha256").update(runner, "utf8").digest("hex").slice(0, 32)}.json`);
}

/** The incarnation's name in a record: a digest of the stored credential hash, so the record never holds that hash. */
export function credentialDigest(credentialHash: string): string {
  return createHash("sha256").update(`runner-process:${credentialHash}`, "utf8").digest("hex").slice(0, 32);
}

/** `ps -o lstart=` (LC_ALL=C, TZ=UTC) as an ISO second, or null when it isn't exactly that shape. */
export function parseProcessStart(raw: string): string | null {
  return lstartToIso(raw);
}

/** The identity of the process holding `pid` via native Rust `toolroll-engine`, by `provider` when given; or null. */
export function processStart(pid: number, provider?: IdentityProvider): string | null {
  return processIdentity(pid, provider);
}

/** The probes a proof uses; real by default, supplied by tests. */
export type ProcessProbe = { exists: (pid: number) => "absent" | "present" | "unknown"; start: (pid: number, provider?: IdentityProvider) => string | null };
export const realProcessProbe: ProcessProbe = {
  exists: pid => {
    try { process.kill(pid, 0); return "present"; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ESRCH" ? "absent" : code === "EPERM" ? "present" : "unknown";
    }
  },
  start: processStart,
};

/**
 * Proved gone: no process has this id, or the one that has it started at another time (the id was reused), read by the
 * recorded identity's own provider. Production routes through native Rust `toolroll-engine liveness verify`.
 */
export function processGone(entry: Pick<RunnerProcess, "pid" | "started"> & { role?: RunnerProcessRole }, probe: ProcessProbe = realProcessProbe): boolean {
  if (probe === realProcessProbe) {
    const res = execEngineLivenessSync<{ status: "alive" | "gone" | "unknown" }>([
      "verify", "--pid", String(entry.pid), "--started", entry.started,
    ]);
    return res?.status === "gone";
  }
  const exists = probe.exists(entry.pid);
  if (exists === "absent") return true;
  if (exists === "unknown") return false;
  const provider = identityProvider(entry.started);
  if (provider === null) return false;
  const started = probe.start(entry.pid, provider);
  if (started === null) return probe.exists(entry.pid) === "absent";
  if (identityProvider(started) !== provider) return false;
  const normalize = (value: string) => provider === "ps" ? (lstartToIso(value) ?? value)
    : value.split(":").map((part, index) => index < 2 ? part : BigInt(part).toString()).join(":");
  return normalize(started) !== normalize(entry.started);
}

/** A record read strictly via Rust `toolroll-engine` (`PrivateDir::open_root` + `O_NOFOLLOW` + schema validation), or null. */
export function readRunnerProcessRecord(file: string): RunnerProcessRecord | null {
  const res = execEngineLivenessSync<{ record: RunnerProcessRecord | null }>(["read-runner-record", "--file", file]);
  return res?.record ?? null;
}

/** Replace the record atomically: a private temp file in a private folder, renamed into place. */
export function writeRunnerProcessRecord(file: string, record: RunnerProcessRecord): void {
  ensureRunnerProcessFolder(dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, file);
    if (process.platform !== "win32") {
      const directory = openSync(dirname(file), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally { rmSync(temp, { force: true }); }
}

/**
 * Authenticate a runner's signed process record against the database in Rust (`toolroll-engine liveness verify-runner-record`):
 * reads `runner.credential_hash` read-only from SQLite, verifies HMAC-SHA256 + host/machine + registration + credential digest.
 */
export function verifyRunnerRecord(
  databaseFile: string,
  runner: string,
  host?: string,
): { stands: true; record: RunnerProcessRecord } | { stands: false; why: string } {
  const args = [
    "verify-runner-record", "--db", databaseFile, "--runner", runner,
    ...(host === undefined ? [] : ["--host", host]),
  ];
  const res = execEngineLivenessSync<{ stands?: boolean; record?: RunnerProcessRecord; why?: string }>(args);
  if (res?.stands === true && res.record !== undefined) {
    return { stands: true, record: res.record };
  }
  return { stands: false, why: typeof res?.why === "string" ? res.why : "runner process record could not be verified" };
}

/**
 * Prove a registered runner's previous holder is gone in Rust (`toolroll-engine liveness prove-holder-gone`):
 * authenticates the HMAC-sealed record against SQLite, verifies every recorded process is gone by native OS identity,
 * and performs the TOCTOU post-exit re-read.
 */
export function proveRunnerHolderGone(
  databaseFile: string,
  runner: string,
  host?: string,
): { gone: true; detail: string } | { gone: false; why: string } {
  const args = [
    "prove-holder-gone", "--db", databaseFile, "--runner", runner,
    ...(host === undefined ? [] : ["--host", host]),
  ];
  const res = execEngineLivenessSync<{ gone?: boolean; detail?: string; why?: string }>(args);
  if (res?.gone === true && typeof res.detail === "string") {
    return { gone: true, detail: res.detail };
  }
  return { gone: false, why: typeof res?.why === "string" ? res.why : "runner holder exit could not be proved" };
}

/**
 * Whether a record is authentic for exactly this registration on this host: sealed with the stored credential hash,
 * for this runner, host, registration and credential. Null when it stands; otherwise why not.
 */
export function recordStandsFor(record: RunnerProcessRecord | null, holder: { runner: Runner; credentialHash: string }, host: string): string | null {
  if (record === null) return "no readable record of its processes";
  const expected = sealRunnerProcessRecord(record, holder.credentialHash).signature!;
  if (typeof record.signature !== "string" || !/^[a-f0-9]{64}$/.test(record.signature)
    || !timingSafeEqual(Buffer.from(record.signature, "hex"), Buffer.from(expected, "hex"))) return "its process record is not authenticated";
  if (record.runner !== holder.runner.name || record.host !== holder.runner.host || !sameMachineHost(record.host, host)) return "its record is for another worker or machine";
  if (record.registeredAt !== holder.runner.registeredAt || record.credential !== credentialDigest(holder.credentialHash)) return "its record is from an earlier start";
  return null;
}

/**
 * Whether the plane's current holder of a runner name is proved gone (used by synthetic-probe tests; production calls
 * `proveRunnerHolderGone` via Rust `toolroll-engine`).
 */
export function holderProvedGone(record: RunnerProcessRecord | null, holder: { runner: Runner; credentialHash: string }, host: string,
  probe: ProcessProbe = realProcessProbe): { gone: true; detail: string } | { gone: false; why: string } {
  const invalid = recordStandsFor(record, holder, host);
  if (invalid !== null || record === null) return { gone: false, why: invalid ?? "no readable record of its processes" };
  if (!record.processes.some(one => one.role === "up")) return { gone: false, why: "its record names no `up` process" };
  const left = record.processes.filter(one => !processGone(one, probe));
  if (left.length > 0) return { gone: false, why: `process ${left.map(one => one.pid).join(", ")} is still running` };
  return { gone: true, detail: `${record.runner}: process ${record.processes.map(one => `${one.pid} (${one.role})`).join(", ")} proved gone` };
}

/** Re-read after observing exit: an up may append a child between the first read and its own exit. */
export function recordedHolderProvedGone(file: string, holder: { runner: Runner; credentialHash: string }, host: string,
  probe: ProcessProbe = realProcessProbe): { gone: true; detail: string } | { gone: false; why: string } {
  const record = readRunnerProcessRecord(file);
  const proof = holderProvedGone(record, holder, host, probe);
  if (!proof.gone) return proof;
  const after = readRunnerProcessRecord(file);
  if (after === null || JSON.stringify(after) !== JSON.stringify(record)) return { gone: false, why: "its process record changed during the exit proof" };
  return proof;
}
