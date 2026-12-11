/**
 * `toolroll update`: a verified, drained, undoable update of an npm-installed
 * Toolroll. It reuses the update engine's primitives (update-primitives.ts, update-gate.ts):
 * the SQLite admission gate that lets running work finish, the verified
 * private backup (the coding catalog's inside the same reservation), the
 * durable journal written before every irreversible step, the OS lock that
 * shows whether an updater is alive, and resume after a crash. What differs
 * is what gets swapped: a staged npm runtime instead of an app bundle.
 *
 *   verify → drain → stop and back up → rehearse → switch → restart → health
 *
 * The new release is installed from the npm registry into a Toolroll-managed
 * runtimes folder (`staged-upgrades/`, as deploy-browser stages), never over
 * the running one. npm's own signature and attestation check covers what it
 * installed, the installed bytes must be the ones downloaded and hashed, and
 * the certificate that signed their provenance must name ap9000/toolroll, its
 * publish workflow and GitHub Actions, checked by npm's own Sigstore verifier. The
 * service is stopped, and its processes seen gone, before the final backup,
 * so nothing written before the switch is lost. A failed health check puts
 * back the previous runtime, database and coding catalog on its own, keeping
 * what the new version wrote in a named copy. `--rollback` returns to the
 * previous runtime and its backups. Every update, rollback, refusal and
 * failure is a ledger entry.
 */
import { inReadOnlyRequest } from "./read-only-request.js";
import { installMethod } from "./install-method.js";
import { createHash, randomUUID, verify as signatureValid, X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { adoptionCoversRepos, durableJson, isSqliteBusy, readWorkerAdoptionMarker, retrySqliteBusy, retrySqliteBusyAsync, settleLeftoverRecords, settleProcesslessUpdateClaims, sqliteLock, lockHeld, updateWaitingWords, verifiedDatabaseBackup, type UpdateWaiting } from "./update-primitives.js";
import { activeUpdateWork } from "./update-gate.js";
import { distSupportsAdopt, distSupportsCustodyReceipts, distSupportsEngineSupervision, inspectRunHost, liveRunHostRuntimes, pruneClosedRunHostRecords, removeVerifiedRunHostRecord, scanRunHosts, superviseRunHost, writeRunHostStopBound, type InspectedRunHost, type RunHostRecord } from "./run-host.js";
import { hostIdentityKey as custodyIdentityKey, hostedLeaseHeld, runOccupancyProblem } from "./host-custody.js";
import { runHostCustodyCallbacks } from "./process-custody.js";
import { handBackRunForSwitch, readSchemaVersion, Store, updateSafeSchema } from "./store.js";
import { processMayBeAlive } from "./process-liveness.js";
import { removeTerminalUpdateGate } from "./terminal-catalog.js";
import { assertCodingUpdateStopped, backupCodingCatalog, codingCatalogExists, releaseStaleCodingOwner, removeCodingUpdateGate } from "./agent-thread/coding-compat.js";
import { installLaunchdService, launchdPlist, stopLaunchdService, validateLaunchdPlist, writeFileDurably, type SupervisorRunner } from "./daemon.js";
import { LAPTOP_LABEL_DARWIN, LAPTOP_LABEL_LINUX, unitCommand, unitFlag } from "./laptop-service.js";
import { isPatchedNodeSqlite, nodeCandidates, nodeSqliteWarning, nodeSwitchRefusal, readNodeRuntime, type NodeRuntime } from "./engine-sqlite-floor.js";
import { processGone, readRunnerProcessRecord, realProcessProbe, RUNNER_PROCESS_DIR, verifyRunnerRecord, type ProcessProbe, type RunnerProcess } from "./runner-process.js";
import { NAME, withoutLeadTokenEnv } from "./names.js";
import { isNewer, REGISTRY } from "./releases.js";
import { markNeverIndex } from "./never-index.js";
import { protectTree } from "./trust-repair.js";
import { readRuntimeUpdateJournal, RUNTIME_PHASES, RUNTIME_UPDATE_STEPS, stagedStartedAt, updaterStartingOf, type RuntimeUpdateJournalRecord } from "./contracts/update-journal.js";
import { stageHasProtectedBackup } from "./staged-runtimes.js";
import { sleep } from "./sleep.js";
import { fetchStrictTarball, isAllowedGithubDownloadUrl, isAllowedNpmTarballUrl, isStrictSha512Integrity, resolveReleaseWithIntegrity, resolveVerifiedTarball, sha512MatchesIntegrity, TarballUnavailableError } from "./release-tarball.js";

/** Loaded on first use (as backup.ts and store.ts do), so modules that only import this one (the console,
 * and tests that load it in a browser-like environment) never need `node:sqlite` itself. */
function sqlite(): typeof import("node:sqlite") {
  return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
}


export const PROVENANCE_REPOSITORY = "https://github.com/ap9000/toolroll";
export const PROVENANCE_WORKFLOW = ".github/workflows/publish.yml";
export const PROVENANCE_ISSUER = "https://token.actions.githubusercontent.com";
/** How long a watch's `toolroll up` may take to exit once launchd stops it (controller-supervisor's shutdown). */
const UP_EXIT_MS = 45_000;
/** The steps a person sees, in order. */
export const UPDATE_STEPS = RUNTIME_UPDATE_STEPS;
export type UpdateStep = typeof UPDATE_STEPS[number];
export type RuntimePhase = typeof RUNTIME_PHASES[number];
export const STEP_WORDS: Record<UpdateStep, string> = {
  verifying: "Verify the package", "backing-up": "Stop worker and back up",
  rehearsing: "Rehearse the migration", switching: "Switch to the new version", restarting: "Restart", health: "Health check",
};
export type When = "now" | "when-idle" | "at";
/** Default expected restart time (seconds) when no completed update timings exist yet. */
export const DEFAULT_RESTART_SECONDS = 60;
export type RuntimeRef = { version: string; dist: string };
/** How many release-* runtimes stay on disk: the running one and the one before it. */
export const KEEP_RUNTIMES = 2;
/** The one-off launchd job the console starts the updater as. */
export const UPDATE_JOB_LABEL = "com.toolroll.update";

/** The update's journal (`toolroll-update.json`, `.last.json` and the stage's `update.json`):
 * src/contracts/update-journal.ts. */
export type RuntimeUpdateJournal = RuntimeUpdateJournalRecord;

export type PackageRelease = { version: string; tarball: string; integrity: string; attestations: string | null };
export type UpdateSystem = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  release: (version: string) => Promise<PackageRelease>;
  download: (url: string) => Promise<Uint8Array>;
  /** Optional GitHub release mirror download, tried only when npm's packument already lists the target
   * version and sha512 dist.integrity while npm's tarball CDN is not serving it yet. Never a trust anchor. */
  downloadGithub?: (url: string) => Promise<Uint8Array>;
  /** How long to fall back to polling npm when the npm tarball wasn't served yet and GitHub was refused/unavailable. */
  npmTarballWaitMs?: number;
  npmTarballPollMs?: number;
  attestations: (url: string) => Promise<unknown>;
  /** Installs `release` from the registry into `runtimeDir`, has npm verify its
   * registry signature and attestation there, checks the installed bytes are
   * `release.integrity`, and returns the package's dist. When `verifiedTarball` is
   * provided (verified GitHub mirror fallback), installs those exact integrity- and
   * provenance-verified bytes while resolving dependencies from the npm registry. */
  install: (runtimeDir: string, release: PackageRelease, verifiedTarball?: Uint8Array) => Promise<string>;
  /** Opens `copy` with the runtime at `dist`, which migrates it as that build would, run by `node` (the Node the
   * service will run it on; this process's own when no service names one). */
  rehearse: (dist: string, copy: string, node?: string) => Promise<void>;
  /** What the Node at `path` says it is (engine-sqlite-floor.ts readNodeRuntime). */
  nodeRuntime?: (path: string) => NodeRuntime | { problem: string };
  /** Node paths found on this computer, listed in a warning/refusal and never run (engine-sqlite-floor.ts nodeCandidates). */
  nodeCandidates?: () => string[];
  /** Every `toolroll` and `standing-orders` command on PATH: each must be a link into `from` to be switched. */
  commands: (from: RuntimeRef) => string[];
  /** The background service's definition: one that runs `from`, or Toolroll's own service (by its label) for
   * `databaseFile`, whichever build it runs now, so an update brings a service that drifted along. */
  serviceUnit: (from: RuntimeRef, databaseFile?: string) => string | null;
  /** Every repo's watch daemon definition that runs `from`. */
  watchUnits: (from: RuntimeRef) => string[];
  /** npm's own Sigstore verifier: the bundle's certificate chains to Sigstore, its signature is in the transparency
   * log, and the certificate names exactly this identity. */
  sigstore: (bundle: unknown, identity: { issuer: string; identity: string }) => Promise<void>;
  /** The processes the service runs now. `keep`: live detached run hosts this update hands over (their pids, by
   * recorded identity): each, and every process under it, is left out, so the stop never waits on a running agent. */
  servicePids: (unit: string, keep?: ReadonlySet<number>) => Promise<number[]>;
  /** Every process under `pid` (pgrep -P, bounded), for leaving a kept run host's whole tree out of a recorded list. */
  descendants?: (pid: number) => Promise<number[]>;
  /** Whether launchd has the service loaded now. */
  serviceLoaded: (unit: string) => Promise<boolean>;
  /** Unload the service; resolves once launchd no longer has it. */
  stopService: (unit: string) => Promise<void>;
  /** Load and start the service from its definition on disk. */
  restartService: (unit: string, options?: { restoring?: boolean }) => Promise<void>;
  processAlive: (pid: number) => boolean;
  healthy: (j: RuntimeUpdateJournal) => Promise<boolean>;
  /** Optional plain diagnostic naming which sub-check last failed inside `healthy(j)`. */
  lastHealthFailure?: (j: RuntimeUpdateJournal) => string | null;
  healthTimeoutMs?: number;
  /** How long stopped service processes may take to exit. */
  exitTimeoutMs?: number;
  /** How long live detached run hosts are given to exit before aborting a switch to a non-adopting runtime (default 15_000). */
  hostStopTimeoutMs?: number;
  /** Grace age before a claimed-but-unstarted run is released during startup/backup (default PROCESSLESS_CLAIM_GRACE_MS). */
  processlessGraceMs?: number;
  /** Optional process probe seam for live run-host inspection (tests). */
  hostProbe?: ProcessProbe;
  /** Bytes free for this user in the folder `dir` is on. */
  freeBytes?: (dir: string) => number;
  /** Fault injection for state-machine tests, never selectable by a flag. `kept-aside`: the live database was just
   * kept aside, before the backup is put back. */
  checkpoint?: (phase: RuntimePhase | "kept-aside") => void;
};

export type UpdateOutcome = { ok: boolean; phase: RuntimeUpdateJournal["phase"]; message: string; journal: RuntimeUpdateJournal | null; warning?: string };

const TERMINAL: readonly RuntimePhase[] = ["complete", "restored", "refused", "cancelled"];
export const runtimeUpdateTerminal = (phase: string) => TERMINAL.some(known => known === phase);
const journalFile = (stateDir: string) => join(stateDir, "toolroll-update.json");
/** The last completed update, kept apart from the journal: what `--rollback` returns from. */
const lastUpdateFile = (stateDir: string) => join(stateDir, "toolroll-update.last.json");
const cancelFile = (j: RuntimeUpdateJournal) => join(j.stageDir, "cancel-request.json");
/** A person asked for Update now while the update was scheduled or waiting for idle (the updater holds the journal). */
const escalateFile = (j: RuntimeUpdateJournal) => join(j.stageDir, "escalate-request.json");
/** An updater on its way to this update before it holds the lock: the console's job once launched (launchd may not
 * have started it yet), or a resume about to drive it. */
const startingFile = (j: RuntimeUpdateJournal) => join(j.stageDir, "updater-starting.json");
/** How long a launched or resuming updater is expected to take to start and hold the lock. */
export const UPDATER_START_MS = 2 * 60_000;
function markStarting(j: RuntimeUpdateJournal, state: "launched" | "resuming", now: Date): void {
  durableJson(startingFile(j), { id: j.id, state, at: now.toISOString() });
}
function updaterStarting(j: RuntimeUpdateJournal, now: Date): boolean {
  try {
    const mark = updaterStartingOf(JSON.parse(readFileSync(startingFile(j), "utf8")));
    if (mark === null) return false;
    const age = now.getTime() - mark.at;
    return mark.id === j.id && age >= 0 && age < UPDATER_START_MS;
  } catch { return false; }
}
const sha = (bytes: Uint8Array | string, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
const fileHash = (file: string) => sha(readFileSync(file));
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const codingFile = (databaseFile: string) => `${databaseFile}.coding.sqlite`;
class Refusal extends Error {}

/** A saved record there: an empty file is the placeholder the agent fence makes before any launch (agent-fence.ts),
 * not a record. */
const hasRecord = (file: string): boolean => { try { const stat = lstatSync(file); return !stat.isFile() || stat.size > 0; } catch { return false; } };

export function readRuntimeUpdate(stateDir: string, file = journalFile(stateDir)): RuntimeUpdateJournal | null {
  if (!hasRecord(file)) return null;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error("The saved update record is not a regular file. Nothing was changed.");
  const read = readRuntimeUpdateJournal(JSON.parse(readFileSync(file, "utf8")));
  if (!read.ok) throw Error(`The saved update record is invalid. Preserve it and its backups; nothing was changed. (${read.issues.map(issue => issue.line).join("; ")})`);
  const j = read.value;
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  if (!/^[a-f0-9-]{36}$/.test(j.id) || typeof j.stateDir !== "string" || real(j.stateDir) !== real(stateDir) || !isAbsolute(j.stageDir ?? "") || real(dirname(j.stageDir)) !== real(join(stateDir, "staged-upgrades"))) throw Error("The saved update record is invalid. Preserve it and its backups; nothing was changed.");
  return j;
}

/** The runtime an update replaced: the one its service definition ran before the switch (saved then), when that names a
 * Toolroll runtime with a version, else its recorded `from`. 0.9.152 and older recorded the `toolroll` command's own
 * runtime as `from` even when the service ran another build (`npm i -g` moved the command first), so a rollback went
 * "back" to the release it was already on; the saved definition says what really ran. */
export function replacedRuntime(j: RuntimeUpdateJournal): RuntimeRef {
  const saved = j.kind === "update" ? j.switched?.unit?.saved : undefined;
  if (saved) {
    try {
      for (const dist of unitRuntimes(readFileSync(saved, "utf8"))) {
        const version = runtimeVersionAt(dist);
        if (version !== null) return { version, dist };
      }
    } catch { /* the recorded `from` below */ }
  }
  return j.from;
}

/** An update that moved to another release: what `--rollback` returns from. One that reinstalled the release already
 * running (`--node` alone, or bringing a drifted command along) changed no release, so it never replaces it. */
const changesRelease = (j: RuntimeUpdateJournal): boolean => j.kind === "update" && replacedRuntime(j).version !== j.to.version;
const rollbackPoint = (j: RuntimeUpdateJournal | null): j is RuntimeUpdateJournal => j !== null && j.phase === "complete" && changesRelease(j);

/** The update `--rollback` returns from: the last one that completed and changed the release, whatever was attempted
 * since. */
export function lastCompletedUpdate(stateDir: string): RuntimeUpdateJournal | null {
  const kept = hasRecord(lastUpdateFile(stateDir)) ? readRuntimeUpdate(stateDir, lastUpdateFile(stateDir)) : readRuntimeUpdate(stateDir);
  return rollbackPoint(kept) ? kept : null;
}

/** Before a new attempt replaces the saved journal: a completed update is kept as what `--rollback` returns from.
 * 0.8.0 and older never wrote `.last.json`, so the update that brought this version would otherwise be lost to the
 * first refused or failed attempt. */
function keepCompletedUpdate(stateDir: string): void {
  const saved = readRuntimeUpdate(stateDir);
  if (!rollbackPoint(saved)) return;
  const kept = hasRecord(lastUpdateFile(stateDir)) ? readRuntimeUpdate(stateDir, lastUpdateFile(stateDir)) : null;
  if (kept && (kept.finishedAt ?? "") >= (saved.finishedAt ?? "")) return;
  durableJson(lastUpdateFile(stateDir), saved);
}

/** A null phase saves progress without changing the saved phase, including one a newer release wrote. */
function save(j: RuntimeUpdateJournal, phase: RuntimePhase | null, detail: string, now: Date): void {
  if (phase !== null) {
    if (j.phase !== phase) j.steps.push({ phase, at: now.toISOString() });
    j.phase = phase;
  }
  j.detail = detail; j.updatedAt = now.toISOString();
  if (runtimeUpdateTerminal(j.phase)) j.finishedAt = now.toISOString();
  durableJson(join(j.stageDir, "update.json"), j);
  durableJson(journalFile(j.stateDir), j);
}

/** Every update, rollback, refusal and failure. Plain SQL any build can run,
 * written after any database restore so the restore cannot erase it. */
function ledger(databaseFile: string, now: Date, actor: string, action: string, outcome: string, detail: string): void {
  // Never an empty database where the live one should be.
  if (!existsSync(databaseFile)) throw Error("The database is not in place.");
  const db = new (sqlite().DatabaseSync)(databaseFile);
  try {
    db.exec("PRAGMA busy_timeout=250");
    retrySqliteBusy(() => {
      db.prepare("INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (?,?,NULL,NULL,NULL,?,?,'policy',?)")
        .run(now.toISOString(), actor, action, outcome, detail.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300));
    }, { attempts: 5, baseMs: 50 });
  } finally { db.close(); }
}

/** Running work by name, for a refusal a person can act on. */
export function runningWorkWords(db: DatabaseSync): string | null {
  const active = activeUpdateWork(db);
  if (Object.values(active).every(n => n === 0)) return null;
  const runs = db.prepare("SELECT tr.external_id id, COALESCE(t.title, tr.external_id) title FROM run r JOIN task_ref tr ON tr.id = r.task_ref LEFT JOIN task t ON t.id = tr.external_id WHERE r.outcome IS NULL ORDER BY r.id LIMIT 3").all()
    .map(row => `${String(row["id"])} (${String(row["title"]).slice(0, 60)})`);
  const more = Number(active["runs"] ?? 0) - runs.length;
  const other = Object.entries(active).filter(([key, n]) => key !== "runs" && n > 0).map(([key, n]) => `${n} ${key === "claims" ? "claimed task" : key === "conversations" ? "chat request" : key === "stopping" ? "run still stopping" : key === "codingDeliveries" ? "unconfirmed coding message" : "coding session"}${n === 1 ? "" : "s"}`);
  const parts = [...(runs.length ? [`running ${runs.join(", ")}${more > 0 ? ` and ${more} more` : ""}`] : []), ...other];
  return parts.join("; ");
}

/** Sigstore's certificate extensions (Fulcio's OID registry) and subjectAltName. */
const OID = { issuerV1: "1.3.6.1.4.1.57264.1.1", repositoryV1: "1.3.6.1.4.1.57264.1.5", issuer: "1.3.6.1.4.1.57264.1.8", buildSigner: "1.3.6.1.4.1.57264.1.9", sourceRepository: "1.3.6.1.4.1.57264.1.12", subjectAltName: "2.5.29.17" } as const;

/** One DER element at `at`: its tag and where its contents start and end. */
function derAt(der: Buffer, at: number): { tag: number; start: number; end: number } {
  let length = der[at + 1] ?? 0, start = at + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes < 1 || bytes > 4) throw Error("unsupported DER length");
    length = 0; for (let i = 0; i < bytes; i++) length = length * 256 + (der[start + i] ?? 0);
    start += bytes;
  }
  if (at >= der.length || start + length > der.length) throw Error("truncated DER");
  return { tag: der[at]!, start, end: start + length };
}
function derChildren(der: Buffer, parent: { start: number; end: number }): { tag: number; start: number; end: number }[] {
  const children = [];
  for (let at = parent.start; at < parent.end;) { const child = derAt(der, at); children.push(child); at = child.end; }
  return children;
}
function oidText(bytes: Buffer): string {
  const parts = [Math.floor(bytes[0]! / 40), bytes[0]! % 40];
  let n = 0;
  for (const byte of bytes.subarray(1)) { n = n * 128 + (byte & 0x7f); if (!(byte & 0x80)) { parts.push(n); n = 0; } }
  return parts.join(".");
}
/** A certificate's extensions by OID: each one's value octets. Node's X509Certificate does not expose them. */
function certificateExtensions(der: Buffer): Map<string, Buffer> {
  const tbs = derChildren(der, derAt(der, 0))[0]!;
  const found = new Map<string, Buffer>();
  const wrapper = derChildren(der, tbs).find(element => element.tag === 0xa3);
  if (!wrapper) return found;
  for (const extension of derChildren(der, derChildren(der, wrapper)[0]!)) {
    const parts = derChildren(der, extension), oid = parts[0]!, value = parts[parts.length - 1]!;
    if (oid.tag !== 0x06 || value.tag !== 0x04) throw Error("malformed extension");
    found.set(oidText(der.subarray(oid.start, oid.end)), der.subarray(value.start, value.end));
  }
  return found;
}
/** The signing certificate's own words: who asked Sigstore for it (issuer), which repository and which workflow. */
function certificateIdentity(der: Buffer): { issuer: string | null; repository: string | null; repositoryV1: string | null; signer: string | null; uris: string[] } {
  const extensions = certificateExtensions(der);
  const utf8 = (oid: string) => { const value = extensions.get(oid); if (!value) return null; const one = derAt(value, 0); if (one.tag !== 0x0c) throw Error("not a UTF8String"); return value.subarray(one.start, one.end).toString("utf8"); };
  const raw = (oid: string) => extensions.get(oid)?.toString("utf8") ?? null;
  const san = extensions.get(OID.subjectAltName);
  const uris = san ? derChildren(san, derAt(san, 0)).filter(name => name.tag === 0x86).map(name => san.subarray(name.start, name.end).toString("ascii")) : [];
  return { issuer: utf8(OID.issuer) ?? raw(OID.issuerV1), repository: utf8(OID.sourceRepository), repositoryV1: raw(OID.repositoryV1), signer: utf8(OID.buildSigner), uris };
}

export type Provenance = { repository: string; workflow: string; issuer: string; identity: string; bundle: unknown };
type AttestationBundle = { verificationMaterial?: { certificate?: { rawBytes?: string }; x509CertificateChain?: { certificates?: { rawBytes?: string }[] } }; dsseEnvelope?: { payload?: string; payloadType?: string; signatures?: { sig?: string }[] } };

/** The npm provenance for exactly these bytes of Toolroll itself must be signed by a certificate that names the
 * Toolroll repository, its publish workflow and GitHub Actions as the issuer. The statement's own claims name
 * nobody: only the certificate, whose key must have signed the statement. Sigstore's chain and transparency log are
 * then checked by npm's own verifier (UpdateSystem.sigstore) for the identity returned here. */
export function checkProvenance(attestations: unknown, version: string, sha512Hex: string): Provenance {
  const list = (attestations as { attestations?: unknown[] } | null)?.attestations;
  if (!Array.isArray(list) || list.length === 0) throw new Refusal(`Toolroll ${version} has no npm provenance, so it cannot be verified. Nothing was changed.`);
  const found = (list as { predicateType?: string; bundle?: AttestationBundle }[]).find(one => String(one?.predicateType ?? "").startsWith("https://slsa.dev/provenance/"));
  if (!found) throw new Refusal(`Toolroll ${version} has no build provenance statement. Nothing was changed.`);
  const bundle = found.bundle ?? {}, envelope = bundle.dsseEnvelope ?? {};
  let statement: { subject?: { name?: string; digest?: { sha512?: string } }[] }, certificate: X509Certificate, who: ReturnType<typeof certificateIdentity>;
  const payload = Buffer.from(String(envelope.payload ?? ""), "base64"), payloadType = String(envelope.payloadType ?? "");
  try {
    const material = bundle.verificationMaterial;
    const der = Buffer.from(String(material?.certificate?.rawBytes ?? material?.x509CertificateChain?.certificates?.[0]?.rawBytes ?? ""), "base64");
    certificate = new X509Certificate(der);
    who = certificateIdentity(der);
    statement = JSON.parse(payload.toString("utf8"));
  } catch { throw new Refusal(`Toolroll ${version}'s provenance could not be read. Nothing was changed.`); }
  // DSSE: the signature covers the pre-authentication encoding of the payload and its type.
  const signed = Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `), payload]);
  const signatures = envelope.signatures ?? [];
  let valid = false;
  try { valid = signatures.length === 1 && typeof signatures[0]!.sig === "string" && signatureValid("sha256", signed, certificate.publicKey, Buffer.from(signatures[0]!.sig, "base64")); } catch { valid = false; }
  if (!valid) throw new Refusal(`Toolroll ${version}'s provenance is not signed by the certificate it carries. Nothing was changed.`);
  const subject = statement.subject?.find(s => s.name === `pkg:npm/${NAME}@${version}`);
  if (!subject || subject.digest?.sha512 !== sha512Hex) throw new Refusal(`Toolroll ${version}'s provenance is for different bytes than the package downloaded. Nothing was changed.`);
  const workflow = `${PROVENANCE_REPOSITORY}/${PROVENANCE_WORKFLOW}@`;
  const identity = who.uris.length === 1 ? who.uris[0]! : null;
  const repository = who.repository ?? (who.repositoryV1 === null ? null : `https://github.com/${who.repositoryV1}`);
  const named = who.issuer === PROVENANCE_ISSUER && repository === PROVENANCE_REPOSITORY
    && (who.repositoryV1 === null || `https://github.com/${who.repositoryV1}` === PROVENANCE_REPOSITORY)
    && identity !== null && identity.startsWith(workflow) && (who.signer === null || who.signer.startsWith(workflow));
  if (!named || identity === null || who.issuer === null) {
    const by = identity ?? repository ?? "an unnamed workflow";
    throw new Refusal(`Toolroll ${version} was built by ${by}${who.issuer === PROVENANCE_ISSUER ? "" : ` (signed in by ${who.issuer ?? "no issuer"})`}, not ${PROVENANCE_REPOSITORY.replace("https://github.com/", "")} (${PROVENANCE_WORKFLOW}) on GitHub Actions. Nothing was changed.`);
  }
  return { repository: PROVENANCE_REPOSITORY, workflow: PROVENANCE_WORKFLOW, issuer: who.issuer, identity, bundle };
}

/** Headlines of this version's changelog section: its bold lead phrases. */
export function releaseNotes(changelog: string, version: string): string[] {
  const lines = changelog.split("\n"); const start = lines.findIndex(line => new RegExp(`^## ${version.replaceAll(".", "\\.")}( |$)`).test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
  return [...section.matchAll(/^- \*\*(.+?)\*\*/gm)].map(m => m[1]!.replace(/\.$/, "")).slice(0, 6);
}

// ---- durable files ----------------------------------------------------------

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Every rename here: what is renamed is flushed first (a file itself, a link
 * by its directory), and the directory after, so a crash never leaves a torn
 * database, catalog or command. */
export function durableRename(temp: string, target: string): void {
  fsyncPath(lstatSync(temp).isSymbolicLink() ? dirname(temp) : temp);
  renameSync(temp, target);
  if (process.platform !== "win32") fsyncPath(dirname(target));
}

// ---- database: snapshot, rehearse, restore --------------------------------

/** How a rehearsed migration may change each saved table. An unlisted table keeps every column, its row count and
 * its last rowid (a WITHOUT ROWID table, all small, keeps the hash of its rows). `appendOnly`: every row through the
 * last one before hashes the same, in rowid order; new rows may follow. */
type HistoryRule = { appendOnly?: true };
const HISTORY_RULES: Record<string, HistoryRule> = {
  action_ledger: { appendOnly: true },
  ledger_seal: { appendOnly: true },
  ledger_checkpoint: { appendOnly: true },
};
/** The engine's derived tables (engine-schema.ts, engine-triggers-schema.ts): a projection, a change feed and their
 * cursors, rebuilt from the saved tables whenever the engine starts, and written by the triggers any write to a saved
 * table fires. Their rows are never saved history, so a rehearsal may change them; their shape is checked all the same
 * (still there, every column kept), since the triggers on saved tables write into them. */
export const DERIVED_TABLES: ReadonlySet<string> = new Set(["engine_dirty", "task_dispatch_state", "engine_event", "housekeeping_cursor"]);
export type TableDigest = { name: string; columns: string[]; rowid: boolean; count: number; last: number; hash?: string; derived?: true };
const tableColumns = (db: DatabaseSync, name: string) => db.prepare("PRAGMA table_info(" + quote(name) + ")").all().map(r => String(r["name"]));
const plainValue = (_: string, v: unknown) => v instanceof Uint8Array ? Buffer.from(v).toString("hex") : typeof v === "bigint" ? String(v) : v;
/** Rows streamed into a sha256, never held together: through a rowid in rowid order, or a WITHOUT ROWID table whole. */
function rowsHash(db: DatabaseSync, name: string, columns: string[], through?: number): { count: number; hash: string } {
  const select = "SELECT " + (through === undefined ? "" : 'rowid AS "rowid:", ') + columns.map(quote).join(",") + " FROM " + quote(name);
  const key = () => db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(name).map(r => quote(String(r["name"]))).join(",");
  const rows = through === undefined ? db.prepare(select + " ORDER BY " + key()).iterate() : db.prepare(select + " WHERE rowid <= ? ORDER BY rowid").iterate(through);
  const hash = createHash("sha256"); let count = 0;
  for (const row of rows) { hash.update(JSON.stringify(Object.values(row), plainValue) + "\n"); count++; }
  return { count, hash: hash.digest("hex") };
}
/** Each saved table's columns, row count and last rowid; the append-only ones hashed (deploy-browser's rehearsal check).
 * Bounded: only the ledger and small tables are read row by row. */
export function historySnapshot(db: DatabaseSync): TableDigest[] {
  return db.prepare("SELECT name, wr FROM pragma_table_list WHERE schema='main' AND type IN ('table','shadow') AND name NOT LIKE 'sqlite_%' AND name <> 'schema_version' ORDER BY name").all()
    .map(row => {
      const name = String(row["name"]), rowid = row["wr"] === 0, columns = tableColumns(db, name), rule = HISTORY_RULES[name];
      if (DERIVED_TABLES.has(name)) return { name, columns, rowid, count: 0, last: 0, derived: true as const };
      if (!rowid) return { name, columns, rowid, last: 0, ...rowsHash(db, name, columns) };
      const r = db.prepare("SELECT count(*) AS n, coalesce(max(rowid),0) AS last FROM " + quote(name)).get()!;
      const t: TableDigest = { name, columns, rowid, count: Number(r["n"]), last: Number(r["last"]) };
      if (rule?.appendOnly) t.hash = rowsHash(db, name, columns, t.last).hash;
      return t;
    });
}
/** Reviewed allowlist of retired dead schema objects (docs/plans/deferred-schema-cleanup.md) that a future release's
 * migration may drop without failing the rehearsal's saved-history check. Tables in `tables` may be dropped outright;
 * columns in `columns[table]` may be dropped while every surviving column and row count/last rowid stays intact.
 * Nothing outside this reviewed list may be dropped. */
export const ALLOWED_RETIRED_DROPS: {
  readonly tables: ReadonlySet<string>;
  readonly columns: Readonly<Record<string, ReadonlySet<string>>>;
} = {
  tables: new Set(["check_progress", "eval_baseline_pin", "eval_debt", "execution_slot"]),
  columns: {
    run: new Set(["contestant", "attended_authorization"]),
    runner: new Set(["capacity_mode"]),
    spend_defaults: new Set(["race_per_agent_microusd", "race_total_microusd", "race_agents"]),
    decision: new Set(["contestant", "closed_reason", "session_turn", "delivered_turn"]),
  },
};
/** The tables whose saved history the migration changed beyond what HISTORY_RULES and ALLOWED_RETIRED_DROPS declare. */
export function changedHistory(db: DatabaseSync, before: TableDigest[]): string[] {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r["name"])));
  return before.filter(t => {
    if (!tables.has(t.name)) return !ALLOWED_RETIRED_DROPS.tables.has(t.name);
    const rule = HISTORY_RULES[t.name], present = new Set(tableColumns(db, t.name));
    const allowedDroppedCols = ALLOWED_RETIRED_DROPS.columns[t.name];
    if (t.columns.some(c => !present.has(c) && !allowedDroppedCols?.has(c))) return true;
    if (t.derived === true) return false;
    const columns = t.columns.filter(c => present.has(c));
    if (!t.rowid) { const after = rowsHash(db, t.name, columns); return after.count !== t.count || after.hash !== t.hash; }
    if (rule?.appendOnly) { const after = rowsHash(db, t.name, columns, t.last); return after.count !== t.count || after.hash !== t.hash; }
    const r = db.prepare("SELECT count(*) AS n, coalesce(max(rowid),0) AS last FROM " + quote(t.name)).get()!, count = Number(r["n"]), last = Number(r["last"]);
    return count !== t.count || last !== t.last;
  }).map(t => t.name);
}

async function rehearse(j: RuntimeUpdateJournal, system: UpdateSystem, source: string): Promise<{ tables: number; rows: number }> {
  const copy = join(j.stageDir, `rehearsal.${randomUUID()}.db`);
  copyFileSync(source, copy); chmodSync(copy, 0o600);
  try {
    let db = new (sqlite().DatabaseSync)(copy, { readOnly: true });
    const orphans = (): Set<string> => new Set([...db.prepare("PRAGMA foreign_key_check").iterate()].map(row => JSON.stringify({ table: row["table"], rowid: row["rowid"], parent: row["parent"], fkid: row["fkid"] })));
    const before = historySnapshot(db), orphaned = orphans(); db.close();
    await system.rehearse(j.to.dist, copy, serviceNodes(j, system)[0]);
    db = new (sqlite().DatabaseSync)(copy, { readOnly: true });
    try {
      const changed = changedHistory(db, before);
      if (changed.length > 0) throw new Refusal(`Toolroll ${j.to.version} would change saved history in ${changed.slice(0, 4).join(", ")}${changed.length > 4 ? ` and ${changed.length - 4} more` : ""}. Nothing was changed.`);
      if (db.prepare("PRAGMA integrity_check").get()?.["integrity_check"] !== "ok") throw new Refusal(`The rehearsed database failed its integrity check under ${j.to.version}. Nothing was changed.`);
      if ([...orphans()].some(row => !orphaned.has(row))) throw new Refusal(`The rehearsed database has rows pointing at missing rows under ${j.to.version}. Nothing was changed.`);
    } finally { db.close(); }
    return { tables: before.length, rows: before.reduce((n, t) => n + t.count, 0) };
  } finally { for (const suffix of ["", "-wal", "-shm"]) rmSync(copy + suffix, { force: true }); }
}

/** Put a verified backup in place of a live SQLite file. Only once the service's processes are gone. The live file
 * is replaced only by a complete copy: a copy that fails leaves it as it was. */
function restoreFile(live: string, backup: string, hash: string, what: string): void {
  if (fileHash(backup) !== hash) throw Error(`The retained ${what} backup changed. It was not put back.`);
  const temp = `${live}.${randomUUID()}.restore`;
  try {
    copyFileSync(backup, temp); chmodSync(temp, 0o600);
    for (const suffix of ["-wal", "-shm"]) rmSync(live + suffix, { force: true });
    durableRename(temp, live);
  } finally { rmSync(temp, { force: true }); }
}

type Backups = { path: string; hash: string; codingPath?: string; codingHash?: string };

/** Before anything is moved or replaced: every backup is still the one recorded, and there is room for the copy
 * kept aside and for the backups put back. */
function assertRestorable(j: RuntimeUpdateJournal, from: Backups, system: UpdateSystem): void {
  if (fileHash(from.path) !== from.hash) throw Error("The retained database backup changed. Nothing was put back; the live database is as it was.");
  if (from.codingPath && fileHash(from.codingPath) !== from.codingHash) throw Error("The retained coding catalog backup changed. Nothing was put back; the live database is as it was.");
  const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
  const live = size(j.databaseFile) + size(`${j.databaseFile}-wal`);
  const needs = new Map<number, { dir: string; bytes: number }>();
  const need = (dir: string, bytes: number) => { const dev = statSync(dir).dev; const at = needs.get(dev) ?? { dir, bytes: 0 }; at.bytes += bytes; needs.set(dev, at); };
  need(j.stageDir, live);
  need(dirname(j.databaseFile), size(from.path) + (from.codingPath ? size(from.codingPath) : 0));
  const free = system.freeBytes ?? freeBytes;
  for (const { dir, bytes } of needs.values()) {
    const available = free(dir);
    if (available < bytes) throw Error(`${dir} has ${megabytes(available)} free and the restore needs ${megabytes(bytes)}. Nothing was put back; the live database is as it was. Free some space, then run toolroll update --resume.`);
  }
}
function freeBytes(dir: string): number {
  const fs = statfsSync(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}
const megabytes = (bytes: number) => `${Math.ceil(bytes / 1_048_576)} MB`;

/** The database and, when one was backed up, the coding catalog, then this run's coding gate lifted. */
function restoreDatabase(j: RuntimeUpdateJournal, from: Backups): void {
  restoreFile(j.databaseFile, from.path, from.hash, "database");
  if (from.codingPath && from.codingHash) restoreFile(codingFile(j.databaseFile), from.codingPath, from.codingHash, "coding catalog");
  ungateCoding(j);
}

/** SQLite's own answer for a file it cannot read as a database: corrupt, or not a database at all. Anything else
 * (busy, a full disk, a permission) is not a reason to move the live database. */
function unreadableDatabase(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" && [11, 26].includes(code & 0xff);
}

/** The kept-aside copies a journal names, oldest first; a journal written by 0.8.1 names only its newest. */
function keptOf(j: RuntimeUpdateJournal): { path: string; unreadable: boolean }[] {
  return j.kept ?? (j.keptAside ? [{ path: j.keptAside, unreadable: j.keptAsideUnreadable === true }] : []);
}
function recordKept(j: RuntimeUpdateJournal, path: string, unreadable: boolean): void {
  j.kept = [...keptOf(j), { path, unreadable }];
  j.keptAside = path;
  if (unreadable) j.keptAsideUnreadable = true; else delete j.keptAsideUnreadable;
}

function forgetKept(j: RuntimeUpdateJournal, path: string): void {
  j.kept = keptOf(j).filter(one => one.path !== path);
  const newest = j.kept[j.kept.length - 1];
  if (newest) { j.keptAside = newest.path; if (newest.unreadable) j.keptAsideUnreadable = true; else delete j.keptAsideUnreadable; }
  else { delete j.keptAside; delete j.keptAsideUnreadable; }
}

/** A private copy of the live database before a restore replaces it: what the new version wrote is kept, and named.
 * Only a database SQLite says is corrupt or not a database is moved aside whole, with its WAL; any other failure
 * stops the restore with the live database where it was. Returns what was moved, so a failed restore moves it back. */
async function keepAside(j: RuntimeUpdateJournal): Promise<{ from: string; to: string }[]> {
  // Nothing at the live path: an earlier attempt moved it aside and stopped before putting the backup back. That
  // copy stays named in `kept`.
  if (!existsSync(j.databaseFile)) return [];
  const id = randomUUID().slice(0, 8), kept = join(j.stageDir, `orders.kept.${id}.db`);
  try {
    const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
    try { await sqlite().backup(db, kept); } finally { db.close(); }
    chmodSync(kept, 0o600); fsyncPath(kept);
    recordKept(j, kept, false);
    return [];
  } catch (error) {
    rmSync(kept, { force: true });
    if (!unreadableDatabase(error)) throw Error(`The live database could not be copied aside before the restore (${(error as Error).message || "no reason given"}). It was left as it was, and nothing was put back.`);
  }
  const unreadable = join(j.stageDir, `orders.unreadable.${id}.db`);
  const moved: { from: string; to: string }[] = [];
  try {
    for (const suffix of ["-wal", "-shm", ""]) {
      if (!existsSync(j.databaseFile + suffix)) continue;
      durableRename(j.databaseFile + suffix, unreadable + suffix);
      moved.push({ from: j.databaseFile + suffix, to: unreadable + suffix });
    }
  } catch (error) {
    moveBack(moved);
    throw Error(`The unreadable live database could not be moved aside (${(error as Error).message}). It was left as it was, and nothing was put back.`);
  }
  recordKept(j, unreadable, true);
  return moved;
}

/** Undo keepAside's moves: the live database goes back where it was, never leaving the path empty. */
function moveBack(moved: readonly { from: string; to: string }[]): void {
  for (const one of [...moved].reverse()) if (!existsSync(one.from) && existsSync(one.to)) durableRename(one.to, one.from);
}

/** Every process under `pid`, level by level (`pgrep -P`), bounded: the service's tree is controller -> `up` -> its
 * role children, and the one that owns the coding catalog is a grandchild. Only its direct children were recorded once,
 * so a console that didn't release its record read as "not one this update stopped" and every update refused.
 * `exclude`: live run hosts an update hands over. A detached host keeps the worker as its parent until the worker
 * exits, so without this its pid and its agent's would be recorded as the service's and the stop would wait on them;
 * each excluded pid is skipped and nothing under it is walked. */
export async function descendantsOf(pid: number, supervise: (file: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string }>,
  limits: { depth: number; count: number } = { depth: 6, count: 256 }, exclude: ReadonlySet<number> = new Set()): Promise<number[]> {
  const found: number[] = [];
  let level = [pid];
  for (let depth = 0; depth < limits.depth && level.length > 0 && found.length < limits.count; depth++) {
    const next: number[] = [];
    for (const parent of level) {
      const children = await supervise("pgrep", ["-P", String(parent)]);
      if (children.code !== 0) continue;
      for (const one of children.stdout.trim().split(/\s+/).map(Number)) {
        if (exclude.has(one)) continue;
        if (Number.isSafeInteger(one) && one > 1 && one !== pid && !found.includes(one) && found.length < limits.count) { found.push(one); next.push(one); }
      }
    }
    level = next;
  }
  return found;
}

/** The service's processes from its main pid: it and every process under it, less each kept run host's whole tree (an
 * update hands those over). launchd's and systemd's servicePids both answer this, from the pid each reports. */
export async function serviceTreePids(pid: number, supervise: (file: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string }>,
  keep: ReadonlySet<number> = new Set()): Promise<number[]> {
  if (keep.has(pid)) return [];
  return [pid, ...await descendantsOf(pid, supervise, undefined, keep)];
}

// ---- the service: stop, and see it gone -------------------------------------

/** The service and watch daemons this run stops, switches and restarts: once switched, the ones it switched. */
function unitsOf(j: RuntimeUpdateJournal): { main: string | null; watches: string[] } {
  return { main: j.switched?.unit?.path ?? j.service?.unit ?? null, watches: j.switched?.watches?.map(w => w.path) ?? j.watches?.map(w => w.unit) ?? [] };
}

/** The watch daemons launchd had loaded before the update: the only ones stopped and started again. One a person
 * unloaded stays unloaded (its definition is still switched, so it starts the new version when they load it). */
const loadedWatches = (j: RuntimeUpdateJournal, watches: readonly string[]) => watches.filter(unit => j.watches?.find(w => w.unit === unit)?.loaded !== false);

/** Stop the service and every loaded watch daemon, and wait until every process they ran has exited: only then may
 * a file they write be replaced. */
async function stopServices(j: RuntimeUpdateJournal, system: UpdateSystem, main: string | null, watches: readonly string[]): Promise<void> {
  if (!main && watches.length === 0) return;
  // Handing live runs over: each live run host (proved by its recorded pid, start time and protocol) and every process
  // under it stays out of what the stop waits on. Everything else under the service is still waited on.
  const kept = j.handoff === true ? await keptRunHostTrees(j, system) : new Set<number>();
  // The updater itself may run under the service (an update started from the console, /engine/update): it never
  // waits for its own exit.
  kept.add(process.pid);
  const pidsOf = async (unit: string, earlier: number[]) => [...new Set([...earlier.filter(pid => !kept.has(pid)), ...await system.servicePids(unit, kept)])].filter(pid => !kept.has(pid));
  if (main) j.service = { unit: main, pids: await pidsOf(main, j.service?.unit === main ? j.service.pids : []) };
  const watching: { unit: string; pids: number[]; loaded: boolean }[] = [];
  for (const unit of watches) {
    const earlier = j.watches?.find(w => w.unit === unit);
    // Recorded once, before the first stop: a resumed run must not read its own stop as the person's choice.
    const loaded = earlier ? earlier.loaded !== false : await system.serviceLoaded(unit);
    watching.push({ unit, pids: loaded ? await pidsOf(unit, earlier?.pids ?? []) : [], loaded });
  }
  if (watching.length > 0) j.watches = watching;
  save(j, null, j.detail, system.now());
  for (const unit of [main, ...loadedWatches(j, watches)]) if (unit) await system.stopService(unit);
  const pids = [...(main ? j.service!.pids : []), ...watching.flatMap(w => w.pids)].filter(pid => !kept.has(pid));
  const deadline = system.now().getTime() + (system.exitTimeoutMs ?? 60_000);
  for (;;) {
    const alive = pids.filter(pid => system.processAlive(pid));
    if (alive.length === 0) return;
    if (system.now().getTime() >= deadline) throw Error(`The background service is still running (process ${alive.join(", ")}) after it was stopped. Nothing was replaced.`);
    await system.sleep(250);
  }
}

// ---- runtime switch: service definition and commands ----------------------

const xmlText = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const xmlBasic = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unxmlText = (text: string): string => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const textNamesRuntime = (text: string, dist: string): boolean => text.includes(dist) || text.includes(xmlText(dist)) || text.includes(xmlBasic(dist));

export type UnitFormat = "plist" | "systemd";

/** Determine unit format from its file path/extension (`.plist` vs `.service`), never by sniffing content. */
export function unitFormatForPath(path: string): UnitFormat | null {
  if (path.endsWith(".plist")) return "plist";
  if (path.endsWith(".service")) return "systemd";
  return null;
}

/** The runtime folders (each a `…/dist`) a service definition runs: every `<dist>/<entry>.js` its command names
 * (a plist's ProgramArguments; the whole text when it has none). */
export function unitRuntimes(text: string): string[] {
  const command = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? text;
  return [...new Set([...command.matchAll(/<string>(\/[^<]*\/dist)\/[^/<]+\.js<\/string>/g)].map(match => unxmlText(match[1]!)))];
}

/** A definition pointed at `to`: `from` and every runtime its command names, in one pass (nothing replaced twice). */
export function pointUnitAt(text: string, from: string, to: string, format: UnitFormat | null = "plist"): string {
  const plist = format === "plist";
  const raw = (plist ? [...new Set([from, ...unitRuntimes(text)])] : [from]).filter(Boolean);
  const runtimes = (plist
    ? [...new Set(raw.flatMap(one => [xmlText(one), xmlBasic(one), one]))]
    : raw
  ).sort((a, b) => b.length - a.length);
  if (runtimes.length === 0) return text;
  const replacement = plist ? xmlText(to) : to;
  return text.replace(new RegExp(runtimes.map(one => one.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), () => replacement);
}

/** Validate a completed macOS `.plist` service definition with native `plutil -lint` before writing. */
function validateCompletedUnit(path: string, content: string): void {
  if (unitFormatForPath(path) !== "plist") return;
  const problem = validateLaunchdPlist(content);
  if (problem !== null) {
    throw Error(`Refusing to write invalid service definition ${path}: ${problem}. Nothing was changed.`);
  }
}

/** Ensure a macOS launchd plist sets ProcessType=Interactive when unspecified: omitting ProcessType lets macOS
 * throttle CPU, disk I/O, and timer wakeups (stretching startup by 10-30x under host load). Existing explicit
 * top-level ProcessType values and non-plist units (systemd) are left untouched. Parses the XML plist's root
 * `<dict>` directly so nested `<dict>` keys and comments are ignored and insertion always lands in the root dict. */
export function ensureLaunchdInteractive(text: string): string {
  let pos = 0;
  const len = text.length;
  let inPlist = false;
  let rootDictFound = false;
  let depth = 0;
  let hasRootProcessType = false;
  let rootKeyIndent: string | null = null;
  let rootCloseStart = -1;
  let selfClosingRootDict: { start: number; end: number } | null = null;

  const lineIndentBefore = (index: number): string => {
    const lineStart = text.lastIndexOf("\n", index - 1) + 1;
    const prefix = text.slice(lineStart, index);
    return /^[ \t]*$/.test(prefix) ? prefix : "";
  };

  while (pos < len) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0) return text;
      pos = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end < 0) return text;
      pos = end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end < 0) return text;
      pos = end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      let i = lt + 2;
      let inBracket = false;
      while (i < len) {
        const ch = text[i]!;
        if (ch === "[") inBracket = true;
        else if (ch === "]") inBracket = false;
        else if (ch === ">" && !inBracket) { i++; break; }
        i++;
      }
      pos = i;
      continue;
    }
    let gt = -1;
    for (let i = lt + 1, quote = ""; i < len; i++) {
      const ch = text[i]!;
      if (quote !== "") {
        if (ch === quote) quote = "";
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }
    if (gt < 0) return text;
    const rawTag = text.slice(lt + 1, gt);
    const closing = rawTag.startsWith("/");
    const selfClosing = !closing && rawTag.trimEnd().endsWith("/");
    const nameMatch = /^\/?\s*([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(rawTag);
    if (nameMatch === null) { pos = gt + 1; continue; }
    const tag = nameMatch[1]!;

    if (!inPlist) {
      if (!closing && !selfClosing && tag === "plist") inPlist = true;
      pos = gt + 1;
      continue;
    }

    if (!rootDictFound) {
      if (closing && tag === "plist") return text;
      if (!closing && tag === "dict") {
        rootDictFound = true;
        if (selfClosing) {
          selfClosingRootDict = { start: lt, end: gt + 1 };
          break;
        }
        depth = 1;
      }
      pos = gt + 1;
      continue;
    }

    if (!closing && !selfClosing && (tag === "dict" || tag === "array")) {
      depth++;
      pos = gt + 1;
      continue;
    }
    if (closing && (tag === "dict" || tag === "array")) {
      if (tag === "dict" && depth === 1) {
        const lineStart = text.lastIndexOf("\n", lt - 1) + 1;
        const prefix = text.slice(lineStart, lt);
        rootCloseStart = /^[ \t]*$/.test(prefix) ? lineStart : lt;
        depth = 0;
        break;
      }
      depth--;
      if (depth < 1) return text;
      pos = gt + 1;
      continue;
    }
    if (!closing && !selfClosing && tag === "key" && depth === 1) {
      if (rootKeyIndent === null) {
        const ind = lineIndentBefore(lt);
        if (ind !== "") rootKeyIndent = ind;
      }
      let kPos = gt + 1;
      let keyText = "";
      let closedKey = false;
      while (kPos < len) {
        const nextLt = text.indexOf("<", kPos);
        if (nextLt < 0) return text;
        keyText += text.slice(kPos, nextLt);
        if (text.startsWith("<!--", nextLt)) {
          const cEnd = text.indexOf("-->", nextLt + 4);
          if (cEnd < 0) return text;
          kPos = cEnd + 3;
          continue;
        }
        const closeEnd = text.indexOf(">", nextLt + 1);
        if (closeEnd < 0) return text;
        if (/^\/\s*key\s*$/.test(text.slice(nextLt + 1, closeEnd))) {
          pos = closeEnd + 1;
          closedKey = true;
          break;
        }
        return text;
      }
      if (!closedKey) return text;
      if (keyText.trim() === "ProcessType") hasRootProcessType = true;
      continue;
    }

    pos = gt + 1;
  }

  if (!inPlist || !rootDictFound || hasRootProcessType) return text;
  if (selfClosingRootDict !== null) {
    const closeIndent = lineIndentBefore(selfClosingRootDict.start);
    const keyIndent = `${closeIndent}  `;
    return `${text.slice(0, selfClosingRootDict.start)}<dict>\n${keyIndent}<key>ProcessType</key>\n${keyIndent}<string>Interactive</string>\n${closeIndent}</dict>${text.slice(selfClosingRootDict.end)}`;
  }
  if (rootCloseStart < 0 || depth !== 0) return text;
  const indent = rootKeyIndent ?? (text.includes("\t<key>") ? "\t" : "  ");
  const needsNewline = rootCloseStart > 0 && text[rootCloseStart - 1] !== "\n";
  return `${text.slice(0, rootCloseStart)}${needsNewline ? "\n" : ""}${indent}<key>ProcessType</key>\n${indent}<string>Interactive</string>\n${text.slice(rootCloseStart)}`;
}

/** The Node a service definition runs (the first argument of its command, which runs the script after it), or null
 * when it names none: a desktop app's own runtime, or a command whose first argument runs no script. */
export function unitNode(text: string, format?: UnitFormat | null): string | null {
  const platform = format === "plist" ? "darwin" : format === "systemd" ? "linux" : text.includes("<plist") ? "darwin" : "linux";
  const [first, script] = unitCommand(text, platform);
  // By shape, not by name: the interpreter is what runs a script (a Node installed as `node24` is still the Node).
  return first !== undefined && isAbsolute(first) && script !== undefined && /\.(?:c|m)?js$/.test(script) ? first : null;
}

const systemdWord = (part: string, command = true): string => { const text = command ? part.replace(/%/g, "%%").replace(/\$/g, "$$$$") : part.replace(/%/g, "%%"); return /[\s"'\\]/.test(text) || text === "" ? `"${text.replace(/(["\\])/g, "\\$1")}"` : text; };

/** A definition whose command runs `node` instead of the Node it names (every argument that was that Node: the
 * launcher and the Node it hands the CLI), with `node`'s folder first on its PATH. Nothing else changes. */
export function pointUnitNode(text: string, node: string, format?: UnitFormat | null): string {
  const resolved: UnitFormat = format ?? (text.includes("<plist") ? "plist" : "systemd");
  const old = unitNode(text, resolved);
  if (old === null || old === node) return text;
  const dir = dirname(node);
  if (resolved === "plist") {
    const pointed = text.replaceAll(`<string>${xmlText(old)}</string>`, `<string>${xmlText(node)}</string>`);
    return pointed.replace(/(<key>PATH<\/key>\s*<string>)([^<]*)(<\/string>)/, (_all, open: string, path: string, close: string) =>
      `${open}${[xmlText(dir), ...path.split(":").filter(one => one !== "" && one !== xmlText(dir))].join(":")}${close}`);
  }
  return text.split("\n").map(line => {
    if (line.startsWith("ExecStart=")) return `ExecStart=${(line.slice("ExecStart=".length).match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map(word => word === systemdWord(old) ? systemdWord(node) : word).join(" ")}`;
    const env = /^Environment=("?)PATH=(.*?)\1$/.exec(line);
    if (env === null) return line;
    return `Environment=${systemdWord(`PATH=${[dir, ...env[2]!.split(":").filter(one => one !== "" && one !== dir)].join(":")}`, false)}`;
  }).join("\n");
}

/** The Nodes the new release will run on: `--node` when given, else each one the service and watch definitions name. */
function serviceNodes(j: RuntimeUpdateJournal, system: UpdateSystem): string[] {
  if (j.node !== undefined) return [j.node];
  const units = [system.serviceUnit(j.from, j.databaseFile), ...new Set(runtimesReplaced(j).flatMap(one => system.watchUnits(one)))].filter((one): one is string => one !== null);
  const nodes = units.map(unit => { try { return unitNode(readFileSync(unit, "utf8"), unitFormatForPath(unit)); } catch { return null; } }).filter((one): one is string => one !== null);
  return [...new Set(nodes)];
}

/** Whether the release at `dist` runs the engine and checks for the Node SQLite WAL-reset fix. */
export function distNeedsSqliteFloor(dist: string): boolean {
  return existsSync(join(dist, "engine-sqlite-floor.js"));
}

/**
 * Checks the Node the new release will run on before anything is stopped or switched:
 * - Explicit `--node <path>` (`j.node`): still strictly validated (must exist, answer as Node, and have a patched SQLite).
 * - Existing service Node (`j.node === undefined`): warns once when unpatched (listing candidate Nodes without executing
 *   them) and allows the update to proceed.
 */
function nodeFloorPreflight(j: RuntimeUpdateJournal, system: UpdateSystem): string | null {
  if (!distNeedsSqliteFloor(j.to.dist)) return null;
  const read = system.nodeRuntime ?? readNodeRuntime;
  if (j.node !== undefined) {
    const runtime = read(j.node);
    if ("problem" in runtime) throw new Refusal(`--node: ${runtime.problem}. Nothing was changed.`);
    if (!isPatchedNodeSqlite(runtime.sqlite)) {
      const found = (system.nodeCandidates ?? (() => nodeCandidates(homedir())))();
      throw new Refusal(`--node: ${nodeSwitchRefusal(runtime, found, path => `toolroll update --node ${path} --yes`)} Nothing was changed.`);
    }
    return null;
  }
  for (const node of serviceNodes(j, system)) {
    const runtime = read(node);
    if ("problem" in runtime) continue;
    if (isPatchedNodeSqlite(runtime.sqlite)) continue;
    const found = (system.nodeCandidates ?? (() => nodeCandidates(homedir())))();
    return nodeSqliteWarning(runtime, found, { subject: "The background service" });
  }
  return null;
}

/** The Toolroll version a runtime folder holds (its package.json beside it), or null when it says none. */
export function runtimeVersionAt(dist: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    return (pkg.name === NAME || pkg.name === "standing-orders") && typeof pkg.version === "string" && /^\d+\.\d+\.\d+$/.test(pkg.version) ? pkg.version : null;
  } catch { return null; }
}

function pointLink(path: string, target: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID().slice(0, 8)}`);
  symlinkSync(target, temp); durableRename(temp, path);
}

/** The runtimes an update switches away from: the service's (`from`) and, when the `toolroll` command ran another
 * build, the command's. */
const runtimesReplaced = (j: RuntimeUpdateJournal): RuntimeRef[] => j.command && j.command.dist !== j.from.dist ? [j.from, j.command] : [j.from];

/** What runs the current version: its service definition (or this database's own service, whatever build it runs)
 * and every command on PATH. */
function switchable(j: RuntimeUpdateJournal, system: UpdateSystem): { unit: string | null; watches: string[]; links: string[] } {
  // A rollback switches from what the service definition runs now, whatever the journals said: the runtime it found
  // there stays as `from`, and the one it was told (the command's, then) is kept as `command`.
  if (j.kind === "rollback") {
    const drift = serviceDrift(system.serviceUnit(j.from, j.databaseFile), j.from);
    if (drift !== null && drift.service.version !== null) {
      if (j.command === undefined) j.command = j.from;
      j.from = { version: drift.service.version, dist: drift.service.dist };
    }
  }
  const sources = runtimesReplaced(j);
  const unit = system.serviceUnit(j.from, j.databaseFile) ?? (j.command ? system.serviceUnit(j.command, j.databaseFile) : null);
  const watches = [...new Set(sources.flatMap(one => system.watchUnits(one)))], links = [...new Set(sources.flatMap(one => system.commands(one)))];
  if (!unit && watches.length === 0 && links.length === 0) throw new Refusal(`No background service or toolroll command runs ${j.from.version} from ${j.from.dist}, so there is nothing to switch. Nothing was changed.`);
  const real = (path: string) => { try { return realpathSync(path); } catch { return null; } };
  const roots = sources.map(one => real(dirname(one.dist)) ?? dirname(one.dist));
  for (const link of links) {
    if (!lstatSync(link).isSymbolicLink()) throw new Refusal(`${link} is not a link Toolroll can switch (a shim or a copy), so it would keep running ${j.from.version}. Remove it or reinstall with npm, then update again. Nothing was changed.`);
    const target = real(link);
    if (target === null || !roots.some(root => target.startsWith(root + sep))) throw new Refusal(`${link} runs a different Toolroll (${target ?? "a missing file"}), not ${j.from.version}, so it cannot be switched. Remove it, then update again. Nothing was changed.`);
    // A link is replaced by a rename beside it: its folder must take one, or the switch would stop halfway.
    try { accessSync(dirname(link), constants.W_OK); }
    catch { throw new Refusal(`${dirname(link)} cannot be written, so ${link} would keep running ${j.from.version}. Make that folder writable, then update again. Nothing was changed.`); }
  }
  // The service may run an older build than `from` (it drifted); it must still name a Toolroll runtime to point anew.
  if (unit) { const text = readFileSync(unit, "utf8"); const isPlist = unitFormatForPath(unit) === "plist"; if (!textNamesRuntime(text, j.from.dist) && (!isPlist || unitRuntimes(text).length === 0)) throw new Refusal("The service definition does not name a Toolroll runtime. Nothing was changed."); }
  for (const one of watches) { const text = readFileSync(one, "utf8"); if (!sources.some(source => textNamesRuntime(text, source.dist))) throw new Refusal("The service definition does not name the current runtime. Nothing was changed."); }
  return { unit, watches, links };
}

function isCorruptDatabaseFile(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    const probeDb = new (sqlite().DatabaseSync)(file, { readOnly: true });
    try { probeDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get(); } finally { probeDb.close(); }
    return false;
  } catch (error) {
    return unreadableDatabase(error);
  }
}

/** During a corrupt-database rollback, prove zero live hosts and zero open/reserved runs from the hash-verified pre-switch backup.
 * Only valid while the failed runtime remained behind the activation gate (`!j.restoredDatabase && j.activation === true`);
 * once restore opened admission, the pre-switch snapshot can never substitute for a corrupt live database. */
function verifyCorruptDbSafeForRollback(j: RuntimeUpdateJournal): ReturnType<typeof scanRunHosts> | null {
  if (j.restoredDatabase === true || j.activation !== true) return null;
  if (!j.backupPath || !j.backupHash || !existsSync(j.backupPath)) return null;
  if (fileHash(j.backupPath) !== j.backupHash) {
    throw Error("The retained database backup changed. Nothing was put back; the live database is as it was.");
  }
  if ((j.custody?.length ?? 0) > 0 || (j.switchRunHosts?.length ?? 0) > 0) return null;
  const backupDb = new (sqlite().DatabaseSync)(j.backupPath, { readOnly: true });
  try {
    const openRun = backupDb.prepare("SELECT 1 FROM run WHERE outcome IS NULL LIMIT 1").get();
    if (openRun !== undefined) return null;
    const hasServiceCursor = backupDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_cursor'").get() !== undefined;
    if (hasServiceCursor) {
      const unquiescent = backupDb.prepare(`SELECT 1 FROM service_cursor h
        WHERE h.key LIKE 'host-reserved:%' AND h.value <> 0
          AND COALESCE((SELECT q.value FROM service_cursor q WHERE q.key = 'host-quiescent:' || substr(h.key, 15)), 0) <> 1
        LIMIT 1`).get();
      if (unquiescent !== undefined) return null;
    }
  } catch {
    return null;
  } finally {
    backupDb.close();
  }
  const backupCensus = scanRunHosts(j.stateDir, { databaseFile: j.backupPath });
  if (backupCensus.status !== "ok" || backupCensus.records.length > 0 || backupCensus.livePids.length > 0) return null;
  return backupCensus;
}

/** The updater's journal stays outside the database being replaced. The admission
 * gate precedes this snapshot. A launch which had already crossed it is either
 * bound here or still visibly awaiting publication. */
function captureCustody(j: RuntimeUpdateJournal, now: Date, options: { allowCorruptSource?: boolean } = {}): void {
  if (options.allowCorruptSource === true && j.phase === "rolling-back" && isCorruptDatabaseFile(j.databaseFile)) {
    if (verifyCorruptDbSafeForRollback(j) === null) {
      throw new Refusal("Cannot verify live running agents while the live database is unreadable.");
    }
    return;
  }
  const census = scanRunHosts(j.stateDir, { databaseFile: j.databaseFile });
  if (census.status !== "ok") throw new Refusal(`Cannot inventory live running agents: ${census.reason}`);
  const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r["name"])),
    );
    const hasHousekeeping = tables.has("housekeeping_cursor");
    const hasServiceCursor = tables.has("service_cursor");
    const hasWorkspaceIdentity = tables.has("workspace_identity");
    if (!hasHousekeeping && !hasServiceCursor && census.records.length === 0) return;
    const identity = hasWorkspaceIdentity
      ? db.prepare("SELECT workspace_id,recovery_generation FROM workspace_identity WHERE singleton=1").get()
      : undefined;
    const obligations = [...(j.custody ?? [])];
    const boundRows = hasHousekeeping && hasServiceCursor
      ? db.prepare(`SELECT r.id,r.lease_id,COALESCE(c.lease_generation,0) AS lease_generation,b.value binding
          FROM run r LEFT JOIN claim c ON r.lease_id=c.lease_id
          LEFT JOIN housekeeping_cursor b ON b.key='run_launch:'||r.id
          LEFT JOIN service_cursor h ON h.key='host-reserved:'||r.id
          WHERE r.outcome IS NULL AND (b.key IS NOT NULL OR h.value=1)`).all()
      : hasHousekeeping
        ? db.prepare(`SELECT r.id,r.lease_id,COALESCE(c.lease_generation,0) AS lease_generation,b.value binding
            FROM run r LEFT JOIN claim c ON r.lease_id=c.lease_id
            JOIN housekeeping_cursor b ON b.key='run_launch:'||r.id
            WHERE r.outcome IS NULL`).all()
        : hasServiceCursor
          ? db.prepare(`SELECT r.id,r.lease_id,COALESCE(c.lease_generation,0) AS lease_generation,NULL AS binding
              FROM run r LEFT JOIN claim c ON r.lease_id=c.lease_id
              JOIN service_cursor h ON h.key='host-reserved:'||r.id
              WHERE r.outcome IS NULL AND h.value=1`).all()
          : [];
    for (const row of boundRows) {
      const runId = Number(row.id);
      const record = census.records.find(r => r.runId === runId && r.leaseId === row.lease_id);
      type SavedBinding = { phase?: unknown; pid?: unknown; started?: unknown; specDigest?: unknown };
      let bound: SavedBinding | null = null;
      try { bound = JSON.parse(String(row.binding)) as SavedBinding; } catch { bound = null; }
      if (!record || !bound || bound.phase !== "host-launch-started" || record.pid !== bound.pid
          || record.started !== bound.started || record.specDigest !== bound.specDigest)
        throw new Refusal(`Run #${runId} has an incomplete launch record. Its claim remains held.`);
      if (!identity) throw new Refusal("The source database identity is unavailable");
      const launch = custodyIdentityKey(record);
      const applied = hasServiceCursor
        ? Number(db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`host-prefix:${runId}:${launch}`)?.value ?? 0)
        : 0;
      const prior = obligations.find(o => o.runId === runId && o.launch === launch && o.lease === row.lease_id);
      if (prior) {
        if (prior.legacy === true) throw new Refusal(`Run #${runId} changed supervisor ownership mid-update.`);
        prior.applied = Math.max(prior.applied, applied);
      } else {
        obligations.push({runId, launch, lease: String(row.lease_id), generation: Number(row.lease_generation),
          workspace: String(identity.workspace_id), databaseGeneration: String(identity.recovery_generation), applied});
      }
    }
    for (const record of census.records) {
      const run = hasHousekeeping && hasServiceCursor
        ? db.prepare(`SELECT r.outcome, COALESCE(c.lease_generation,0) AS lease_generation, b.key has_binding, h.value reserved
            FROM run r
            LEFT JOIN claim c ON r.lease_id=c.lease_id
            LEFT JOIN housekeeping_cursor b ON b.key='run_launch:'||r.id
            LEFT JOIN service_cursor h ON h.key='host-reserved:'||r.id
            WHERE r.id=? AND r.lease_id=?`).get(record.runId, record.leaseId)
        : db.prepare(`SELECT r.outcome, COALESCE(c.lease_generation,0) AS lease_generation, NULL AS has_binding, 0 AS reserved
            FROM run r LEFT JOIN claim c ON r.lease_id=c.lease_id WHERE r.id=? AND r.lease_id=?`).get(record.runId, record.leaseId);
      if (!run) throw new Refusal(`Run #${record.runId} has no matching database launch`);
      const launch = custodyIdentityKey(record);
      if (run.outcome === null && (run.has_binding !== null || Number(run.reserved ?? 0) === 1)) {
        if (!obligations.some(o => o.launch === launch)) {
          throw new Refusal(`Run #${record.runId} has no matching database launch`);
        }
      } else if (run.outcome === null) {
        if (!identity) throw new Refusal("The source database identity is unavailable");
        const cursorApplied = hasServiceCursor
          ? Number(db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`legacy-host-seq:${record.runId}:${launch}`)?.value ?? 0)
          : 0;
        const applied = Math.max(record.lastSeq, cursorApplied);
        const prior = obligations.find(o => o.runId === record.runId && o.launch === launch && o.lease === record.leaseId);
        if (prior) {
          prior.applied = Math.max(prior.applied, applied);
        } else {
          obligations.push({
            runId: record.runId, launch, lease: record.leaseId, generation: Number(run.lease_generation),
            workspace: String(identity.workspace_id), databaseGeneration: String(identity.recovery_generation), applied,
            legacy: true,
          });
        }
      }
    }
    j.custody = obligations;
    save(j, null, j.detail, now);
  } finally { db.close(); }
}

function verifyCustodyDatabase(j: RuntimeUpdateJournal, path: string): void {
  if (!j.custody?.length) return;
  const db = new (sqlite().DatabaseSync)(path, { readOnly: true });
  try {
    const hasServiceCursor = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_cursor'").get() !== undefined;
    for (const obligation of j.custody) {
      if (obligation.legacy === true) {
        const applied = hasServiceCursor
          ? Number(db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`legacy-host-seq:${obligation.runId}:${obligation.launch}`)?.value ?? 0)
          : 0;
        // A legacy host's initial `obligation.applied` may come from `record.lastSeq` before Slice 2 ever wrote
        // `legacy-host-seq`, so only verify DB cursor monotonicity when the DB itself recorded a legacy cursor.
        if (applied > 0 && applied < obligation.applied)
          throw new Refusal(`The selected database is missing applied events for run #${obligation.runId}.`);
        const row = db.prepare(`SELECT w.workspace_id,w.recovery_generation FROM run r
          LEFT JOIN claim c ON c.lease_id=r.lease_id
          JOIN workspace_identity w ON w.singleton=1 WHERE r.id=? AND r.lease_id=? AND COALESCE(c.lease_generation,0)=?`)
          .get(obligation.runId, obligation.lease, obligation.generation);
        if (!row || row.workspace_id !== obligation.workspace || row.recovery_generation !== obligation.databaseGeneration)
          throw new Refusal(`The selected database cannot account for run #${obligation.runId}. Its recovery evidence is still held.`);
        continue;
      }
      const applied = db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`host-prefix:${obligation.runId}:${obligation.launch}`);
      if (Number(applied?.value ?? 0) < obligation.applied)
        throw new Refusal(`The selected database is missing applied events for run #${obligation.runId}.`);
      const row = db.prepare(`SELECT b.value, w.workspace_id,w.recovery_generation FROM run r
        LEFT JOIN claim c ON c.lease_id=r.lease_id JOIN housekeeping_cursor b ON b.key='run_launch:'||r.id
        JOIN workspace_identity w ON w.singleton=1 WHERE r.id=? AND r.lease_id=? AND COALESCE(c.lease_generation,0)=?`)
        .get(obligation.runId, obligation.lease, obligation.generation);
      if (!row || row.workspace_id !== obligation.workspace || row.recovery_generation !== obligation.databaseGeneration
          || custodyIdentityKey({...JSON.parse(String(row.value)), runId: obligation.runId}) !== obligation.launch)
        throw new Refusal(`The selected database cannot account for run #${obligation.runId}. Its recovery evidence is still held.`);
    }
  } finally { db.close(); }
}

/** Every change is recorded before it is made; `revert` undoes exactly those.
 * A rollback puts the earlier database back only once the service is gone. */
async function switchRuntime(j: RuntimeUpdateJournal, system: UpdateSystem): Promise<void> {
  // A resumed switch keeps what it first recorded, so a revert still reaches the original.
  if (!j.switched) {
    const { unit, watches, links } = switchable(j, system);
    j.switched = { links: links.map(path => ({ path, previous: readlinkSync(path) })), unit: null, watches: [] };
    if (unit) { const saved = join(j.stageDir, "service.saved.plist"); writeFileDurably(saved, readFileSync(unit)); j.switched.unit = { path: unit, saved }; }
    for (const [i, path] of watches.entries()) { const saved = join(j.stageDir, `watch.${i}.saved.plist`); writeFileDurably(saved, readFileSync(path)); j.switched.watches!.push({ path, saved }); }
    save(j, "switching", `Pointing ${unit || watches.length > 0 ? "the service and " : ""}the toolroll and standing-orders commands at ${j.to.version}.`, system.now());
  }
  // Prepare and (on updates) validate every completed unit before touching any installed file or restoring the database.
  // Rollback restore must never be blocked by the validator.
  const plannedUnits: { path: string; content: string }[] = [];
  for (const one of [j.switched.unit, ...j.switched.watches ?? []]) {
    if (!one) continue;
    const format = unitFormatForPath(one.path);
    const pointed = pointUnitAt(readFileSync(one.saved, "utf8"), j.from.dist, j.to.dist, format);
    const updated = j.node === undefined ? pointed : pointUnitNode(pointed, j.node, format);
    const next = format === "plist" ? ensureLaunchdInteractive(updated) : updated;
    if (j.kind !== "rollback") validateCompletedUnit(one.path, next);
    plannedUnits.push({ path: one.path, content: next });
  }
  const { main, watches } = unitsOf(j);
  if (j.restoreFrom && !j.switched.databaseRestored) {
    await stopServices(j, system, main, watches);
    refuseWhileWatching(j, system, true);
    assertRestorable(j, j.restoreFrom, system);
    verifyCustodyDatabase(j, j.restoreFrom.path);
    restoreDatabase(j, j.restoreFrom);
    j.switched.databaseRestored = true; save(j, "switching", j.detail, system.now());
  }
  for (const one of plannedUnits) writeFileDurably(one.path, one.content, 0o644);
  for (const link of j.switched.links) pointLink(link.path, join(j.to.dist, "bin.js"));
}

/** Put back every definition and command it can; one it cannot write is skipped and named, so the restore goes on. */
function revertSwitch(j: RuntimeUpdateJournal): string[] {
  const stuck: string[] = [];
  for (const one of [j.switched?.unit, ...j.switched?.watches ?? []]) {
    if (!one || !existsSync(one.saved)) continue;
    try { writeFileDurably(one.path, readFileSync(one.saved), 0o644); } catch (error) { stuck.push(`${one.path} (${(error as Error).message})`); }
  }
  for (const link of j.switched?.links ?? []) {
    try { pointLink(link.path, link.previous); } catch (error) { stuck.push(`${link.path} (${(error as Error).message})`); }
  }
  return stuck;
}

function ungateCoding(j: RuntimeUpdateJournal): void {
  const db = new (sqlite().DatabaseSync)(j.databaseFile);
  try {
    db.exec("PRAGMA busy_timeout=250");
    retrySqliteBusy(() => removeCodingUpdateGate(db, j.id), { attempts: 5, baseMs: 50 });
    retrySqliteBusy(() => removeTerminalUpdateGate(db, j.id), { attempts: 5, baseMs: 50 });
  } finally { db.close(); }
}

/** A foreground `toolroll up` holds a live watch lease; the runtime or database under it must not be replaced.
 * (A watch daemon releases its lease when it is stopped.) `restoring`: checked right before a backup is put back,
 * where a database that cannot be read has no watch on it to protect. */
function refuseWhileWatching(j: RuntimeUpdateJournal, system: UpdateSystem, restoring = false): void {
  let row: Record<string, unknown> | undefined;
  try {
    const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
    try { row = db.prepare("SELECT runner, repo FROM watch_lease WHERE expires_at > ? LIMIT 1").get(system.now().toISOString()); } finally { db.close(); }
  } catch (error) {
    if (restoring && unreadableDatabase(error)) return;
    if (restoring && isSqliteBusy(error)) {
      throw new Refusal(`The live database could not be copied aside before the restore (${error instanceof Error ? error.message : String(error)}). It was left as it was, and nothing was put back.`);
    }
    throw new Refusal(`Could not verify watch leases before switching: ${String(error)}`);
  }
  if (!row) return;
  const what = `toolroll up is running for ${String(row["repo"])} (${String(row["runner"])}).`;
  throw new Refusal(restoring ? `${what} The database was not put back under it; stop it first.` : `${what} Stop it first; ${j.kind === "update" ? "an update replaces the version it runs" : "a rollback replaces the database"}. Nothing was changed.`);
}

// ---- the journaled run ----------------------------------------------------

export type StartOptions = {
  stateDir: string; databaseFile: string; current: RuntimeRef; actor: string;
  version: string; when: When; at?: string | null;
  /** An older version replaces the current one only when asked for by name. */
  allowDowngrade?: boolean;
  /** The service runs another build than the current one: reinstall the current release, verified, and point the
   * service and the commands at it (`toolroll update --yes` when the command is already current). */
  realign?: boolean;
  /** `toolroll update --node <path>`: the Node the service and every watch run from now on (already validated). */
  node?: string;
  /** The runtime the background service runs when it is not `current` (the `toolroll` command was moved first, e.g.
   * by `npm i -g`): that is what the update replaces and what `--rollback` returns to. `current` stays the runtime the
   * commands are switched from. startRuntimeUpdate reads it from the service definition when not given. */
  service?: RuntimeRef;
  /** When set (paired-device passkey approval), the exact prior saved journal id (or null if none) that MUST still
   * stand under `updateStateLock` when preparing this attempt; any mismatch refuses as stale. */
  expectedPriorId?: string | null;
};

function nextAt(hhmm: string, now: Date): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const at = new Date(now); at.setHours(h!, m!, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at;
}

function newJournal(kind: "update" | "rollback", o: { stateDir: string; databaseFile: string; from: RuntimeRef; to: RuntimeRef; when: When; at: string | null; actor: string }, now: Date): RuntimeUpdateJournal {
  const id = randomUUID(), stageDir = join(resolve(o.stateDir), "staged-upgrades", `${kind === "update" ? "release" : "rollback"}-${o.to.version}-${id.slice(0, 8)}`);
  mkdirSync(stageDir, { recursive: true, mode: 0o700 }); chmodSync(stageDir, 0o700);
  markNeverIndex(dirname(stageDir));
  return { version: 1, id, kind, stateDir: resolve(o.stateDir), databaseFile: o.databaseFile, stageDir, from: o.from, to: o.to, when: o.when, at: o.at, actor: o.actor, phase: "scheduled", detail: "", steps: [], startedAt: now.toISOString(), updatedAt: now.toISOString() };
}

function assertNoneActive(stateDir: string): void {
  const existing = readRuntimeUpdate(stateDir);
  if (existing && !runtimeUpdateTerminal(existing.phase)) {
    if (existing.phase === "needs-attention") {
      const noun = existing.kind === "rollback" ? "rollback" : "update";
      throw new Refusal(`An earlier ${noun} to ${existing.to.version} needs attention (${existing.detail}). Run toolroll update --resume to retry it, toolroll update --cancel to clear it, or toolroll update --yes once a newer release is available.`);
    }
    throw new Refusal(`An update to ${existing.to.version} is already ${existing.phase === "scheduled" ? "scheduled" : "under way"} (${existing.detail}) Cancel it with toolroll update --cancel, or resume it with toolroll update --resume.`);
  }
}

/** Record an update without running it: the console's job resumes exactly this journal id.
 * Work is NEVER paused for an update (c2-no-pause): no admission triggers are installed. */
export function prepareRuntimeUpdate(o: StartOptions, now: Date): RuntimeUpdateJournal | { refused: string; stale?: boolean } {
  if (!/^\d+\.\d+\.\d+$/.test(o.version)) return { refused: `${o.version} is not a release version (x.y.z).` };
  if (!o.allowDowngrade && !isNewer(o.version, o.current.version) && !(o.realign === true && o.version === o.current.version)) return { refused: `Toolroll ${o.version} is not newer than ${o.current.version}. To go back to an older release, run toolroll update --version ${o.version} --allow-downgrade.` };
  // Nothing set up here: refused before anything is staged, and no database is made to update.
  if (!existsSync(o.databaseFile)) return { refused: `Toolroll isn't set up on this computer yet (there's no database at ${o.databaseFile}), so there's nothing to update. Nothing was changed. To get the newest command, run npm install -g toolroll@latest.` };
  const stateLock = sqliteLock(updateStateLock(o.stateDir), 1000);
  if (!stateLock) return { refused: "Another update operation is in progress. Try again." };
  try { return prepareRuntimeUpdateLocked(o, now); }
  finally { stateLock.close(); }
}

/** Start an update: stage, verify, then run the journaled steps. */
export async function startRuntimeUpdate(o: StartOptions, system: UpdateSystem): Promise<UpdateOutcome> {
  if (o.version === o.current.version && o.realign !== true && o.node === undefined) return { ok: true, phase: "complete", message: `Toolroll ${o.version} is current.`, journal: null };
  let existing: RuntimeUpdateJournal | null = null;
  try { existing = readRuntimeUpdate(o.stateDir); } catch { existing = null; }
  if (existing !== null && existing.phase === "needs-attention") {
    const prepared = await supersedeAndPrepareUpdate(o, system, existing);
    if (!prepared.ok) return prepared.outcome;
    return driveRuntimeUpdate(prepared.journal, system);
  }
  const j = prepareRuntimeUpdate({ ...o, ...(o.service === undefined ? serviceRuntimeOf(system, o) : {}) }, system.now());
  if ("refused" in j) return { ok: false, phase: "refused", message: j.refused, journal: null };
  return driveRuntimeUpdate(j, system);
}

/** The runtime the service definition runs when it is another build than the command's (`current`), with its version. */
function serviceRuntimeOf(system: UpdateSystem, o: { current: RuntimeRef; databaseFile: string }): { service: RuntimeRef } | Record<string, never> {
  let unit: string | null;
  try { unit = system.serviceUnit(o.current, o.databaseFile); } catch { return {}; }
  const drift = serviceDrift(unit, o.current);
  return drift !== null && drift.service.version !== null ? { service: { version: drift.service.version, dist: drift.service.dist } } : {};
}

/** Return to the runtime and database backup an update replaced. */
export async function startRuntimeRollback(o: { stateDir: string; databaseFile: string; current: RuntimeRef; actor: string; when: When }, system: UpdateSystem): Promise<UpdateOutcome> {
  // The `toolroll` command asking runs `current`: its links are switched from it too.
  const j = prepareRuntimeRollback({ ...o, command: o.current }, system.now());
  if ("refused" in j) return { ok: false, phase: "refused", message: j.refused, journal: null };
  return driveRuntimeUpdate(j, system);
}

/** Record a rollback without running it (the console's job resumes exactly this journal id, as for an update). */
export function prepareRuntimeRollback(o: { stateDir: string; databaseFile: string; actor: string; when: When; command?: RuntimeRef; expectedAttemptId?: string }, now: Date): RuntimeUpdateJournal | { refused: string; stale?: boolean } {
  if (!existsSync(o.stateDir)) return { refused: "There is no completed update to roll back." };
  const stateLock = sqliteLock(updateStateLock(o.stateDir), 1000);
  if (!stateLock) return { refused: "Another update operation is in progress. Try again." };
  try {
    let last: RuntimeUpdateJournal | null, saved: RuntimeUpdateJournal | null;
    try { assertNoneActive(o.stateDir); keepCompletedUpdate(o.stateDir); last = lastCompletedUpdate(o.stateDir); saved = readRuntimeUpdate(o.stateDir); } catch (error) { return { refused: (error as Error).message }; }
    if (!last || !last.backupPath || !last.backupHash) return { refused: "There is no completed update to roll back." };
    if (o.expectedAttemptId !== undefined && last.id !== o.expectedAttemptId) {
      return { refused: "That completed update is no longer the rollback target. Refresh and try again.", stale: true };
    }
    const back = replacedRuntime(last);
    if (!existsSync(join(back.dist, "bin.js")) || !existsSync(last.backupPath) || (last.codingBackupPath && !existsSync(last.codingBackupPath))) return { refused: `The previous runtime (${back.version}) or its backup is no longer on this machine. Nothing was changed.` };
    // What runs now, never what a later attempt only tried: the newest completed update's runtime (`last` itself, or a
    // later one that kept the release, `--node` alone), or what a cancelled, refused or restored attempt left in place
    // (its `from`, and its command's). The switch reads the service definition again before it changes anything.
    const leftInPlace = saved !== null && saved.kind === "update" && saved.id !== last.id && ["cancelled", "refused", "restored"].includes(saved.phase) ? saved : null;
    const running = saved?.kind === "update" && saved.phase === "complete" ? saved.to : leftInPlace !== null ? leftInPlace.from : last.to;
    if (running.version === back.version) return { refused: `Toolroll is already running ${back.version}. Nothing was changed.` };
    const j = newJournal("rollback", { stateDir: o.stateDir, databaseFile: o.databaseFile, from: running, to: back, when: o.when, at: null, actor: o.actor }, now);
    if (saved !== null && ["refused", "cancelled", "restored"].includes(saved.phase) && saved.switchRunHosts && saved.switchRunHosts.length > 0) {
      j.switchRunHosts = saved.switchRunHosts.map(h => ({ runId: h.runId, pid: h.pid, started: h.started }));
    }
    const command = o.command ?? leftInPlace?.command;
    if (command !== undefined && realOr(command.dist) !== realOr(running.dist)) j.command = command;
    j.restoreFrom = { path: last.backupPath, hash: last.backupHash, updateId: last.id, ...(last.codingBackupPath && last.codingBackupHash ? { codingPath: last.codingBackupPath, codingHash: last.codingBackupHash } : {}) };
    save(j, "scheduled", `Rolling back to ${j.to.version}.`, now);
    return j;
  } finally { stateLock.close(); }
}

/** Continue a saved update after a crash, where it left off. With `id` (the console's job), only that update:
 * a job never starts a fresh one, and a finished, replaced or rolled-back one is left alone. */
export async function resumeRuntimeUpdate(stateDir: string, system: UpdateSystem, id?: string): Promise<UpdateOutcome> {
  const j = readRuntimeUpdate(stateDir);
  if (id !== undefined && j?.id !== id) return { ok: true, phase: j?.phase ?? "complete", message: "The update this job was started for is no longer the saved one. Nothing was changed.", journal: j };
  if (!j || runtimeUpdateTerminal(j.phase)) return { ok: true, phase: j?.phase ?? "complete", message: "No update is in progress.", journal: j };
  markStarting(j, "resuming", system.now());
  return driveRuntimeUpdate(j, system);
}

/** A prepared update whose job could not start. */
export function abandonRuntimeUpdate(stateDir: string, id: string, why: string, now: Date): void {
  const j = readRuntimeUpdate(stateDir);
  if (j?.id === id && j.phase === "scheduled") {
    delete j.activation;
    delete j.handoff;
    save(j, "refused", why, now);
  }
}

const CANCELLABLE: readonly RuntimePhase[] = ["scheduled", "verifying", "waiting-for-idle"];
/** `locked`: a test's seam, called once the updater's lock is held and before the journal is read again.
 * `expectedId`: when set (paired-device passkey approval), refuses unless the saved journal under lock has this exact id. */
export function requestRuntimeUpdateCancel(stateDir: string, now = new Date(), seams: { locked?: () => void; expectedId?: string } = {}): string {
  if (!existsSync(stateDir)) return seams.expectedId !== undefined ? "A different update was saved while cancelling. Nothing was cancelled." : "No update is in progress.";
  const stateLock = sqliteLock(updateStateLock(stateDir), 1000);
  if (!stateLock) return "Another update operation is in progress. Try again.";
  try {
    const j = readRuntimeUpdate(stateDir);
    if (!j || runtimeUpdateTerminal(j.phase)) {
      return seams.expectedId !== undefined ? "A different update was saved while cancelling. Nothing was cancelled." : "No update is in progress.";
    }
    if (seams.expectedId !== undefined && j.id !== seams.expectedId) {
      return "A different update was saved while cancelling. Nothing was cancelled.";
    }
    const tooLate = (at: RuntimeUpdateJournal) => `The update to ${at.to.version} is past the point it can be cancelled (${at.phase}); it will finish or restore on its own.`;
    if (!CANCELLABLE.some(phase => phase === j.phase)) return tooLate(j);
    const lock = sqliteLock(join(j.stageDir, "worker.sqlite"));
    if (!lock) {
      durableJson(cancelFile(j), { id: j.id, action: "cancel" });
      return `Cancelling the update to ${j.to.version}. Nothing is switched.`;
    }
    try {
      seams.locked?.();
      // An updater may have moved on, finished or been replaced between the first read and the lock.
      const held = readRuntimeUpdate(stateDir);
      if (!held || runtimeUpdateTerminal(held.phase)) return seams.expectedId !== undefined ? "A different update was saved while cancelling. Nothing was cancelled." : "No update is in progress.";
      if (held.id !== j.id || (seams.expectedId !== undefined && held.id !== seams.expectedId)) return "A different update was saved while cancelling. Nothing was cancelled.";
      if (!CANCELLABLE.some(phase => phase === held.phase)) return tooLate(held);
      durableJson(cancelFile(held), { id: held.id, action: "cancel" });
      delete held.activation;
      delete held.handoff;
      if (held.kind === "update") rmSync(join(held.stageDir, "runtime"), { recursive: true, force: true });
      const noun = held.kind === "update" ? "update" : "rollback";
      save(held, "cancelled", `The ${noun} to ${held.to.version} was cancelled. Nothing changed.`, now);
      try { ledger(held.databaseFile, now, held.actor, `toolroll ${noun} cancelled`, "cancelled", `${held.from.version} → ${held.to.version}`); } catch { /* the journal still says what happened */ }
      return `Cancelled the ${noun} to ${held.to.version}. Nothing was switched.`;
    } finally { lock.close(); }
  } finally { stateLock.close(); }
}
function signalMatchesJournal(file: string, expectedId: string, expectedAction: "cancel" | "now"): boolean {
  if (!existsSync(file)) return false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown; action?: unknown };
    return raw.id === expectedId && raw.action === expectedAction;
  } catch { return false; }
}
const cancelRequested = (j: RuntimeUpdateJournal) => signalMatchesJournal(cancelFile(j), j.id, "cancel");
const escalateRequested = (j: RuntimeUpdateJournal) => signalMatchesJournal(escalateFile(j), j.id, "now");
/** Phases where Update now still applies: before anything is stopped, for an update that waits (when-idle or at). */
const ESCALATABLE: readonly RuntimePhase[] = ["scheduled", "verifying", "waiting-for-idle"];
export const runtimeUpdateEscalatable = (j: RuntimeUpdateJournal | null): boolean =>
  j !== null && j.when !== "now" && j.escalated !== true && !escalateRequested(j) && ESCALATABLE.some(phase => phase === j.phase);

/** Update now, for an update that is scheduled or waiting for idle: it stops waiting and takes the same adopt-and-switch
 * path at once. Asked through a file the updater reads between waits (it holds the journal); refused once past it.
 * When `expectedId` is set, serializes under `updateStateLock` and refuses as stale if another attempt is saved. */
export function requestRuntimeUpdateNow(stateDir: string, now = new Date(), expectedId?: string): { ok: boolean; stale?: boolean; message: string } {
  if (!existsSync(stateDir)) {
    return expectedId !== undefined
      ? { ok: false, stale: true, message: "A different update is saved now. Nothing was changed." }
      : { ok: false, message: "No update is in progress." };
  }
  const stateLock = sqliteLock(updateStateLock(stateDir), 1000);
  if (!stateLock) return { ok: false, message: "Another update operation is in progress. Try again." };
  try {
    const j = readRuntimeUpdate(stateDir);
    if (!j || runtimeUpdateTerminal(j.phase)) {
      return expectedId !== undefined
        ? { ok: false, stale: true, message: "A different update is saved now. Nothing was changed." }
        : { ok: false, message: "No update is in progress." };
    }
    if (expectedId !== undefined && j.id !== expectedId) {
      return { ok: false, stale: true, message: "A different update is saved now. Nothing was changed." };
    }
    if (j.when === "now" || j.escalated === true || escalateRequested(j)) return { ok: true, message: `The update to ${j.to.version} is already starting now.` };
    if (!ESCALATABLE.some(phase => phase === j.phase)) return { ok: false, message: `The update to ${j.to.version} is already under way (${j.phase}); it will finish or restore on its own.` };
    durableJson(escalateFile(j), { id: j.id, action: "now", at: now.toISOString() });
    return { ok: true, message: `Updating to ${j.to.version} now. Running agents will continue.` };
  } finally { stateLock.close(); }
}

async function driveRuntimeUpdate(j: RuntimeUpdateJournal, system: UpdateSystem): Promise<UpdateOutcome> {
  const acquired = acquireDriveStageLock(j);
  if (!acquired.ok) return acquired.outcome;
  const lock = acquired.lock;
  // The lock now says an updater is here; the starting mark has done its job.
  rmSync(startingFile(j), { force: true });
  const at = (phase: string) => UPDATE_STEPS.findIndex(step => step === phase);
  const step = (phase: RuntimePhase, detail: string) => { save(j, phase, detail, system.now()); system.checkpoint?.(phase); };
  const noun = j.kind === "update" ? "update" : "rollback";
  const verb = j.kind === "update" ? `${j.from.version} → ${j.to.version}` : `${j.from.version} → ${j.to.version} (back)`;
  let warning: string | null = null;
  const finish = (ok: boolean, phase: RuntimePhase, message: string, action: string, outcome: string, detail: string): UpdateOutcome => {
    save(j, phase, message, system.now());
    try { ledger(j.databaseFile, system.now(), j.actor, action, outcome, detail); } catch { /* the journal still says what happened */ }
    return { ok, phase, message, journal: j, ...(warning === null ? {} : { warning }) };
  };
  try {
    // Scheduled: wait for the time, still cancellable.
    if (j.phase === "scheduled" && j.at) {
      while (system.now() < new Date(j.at)) {
        if (cancelRequested(j)) return finish(true, "cancelled", `The ${noun} to ${j.to.version} was cancelled before it started. Nothing changed.`, `toolroll ${noun} cancelled`, "cancelled", verb);
        if (escalateRequested(j)) { j.escalated = true; save(j, null, `Updating to ${j.to.version} now.`, system.now()); break; }
        await system.sleep(Math.min(5_000, new Date(j.at).getTime() - system.now().getTime()));
      }
    }
    // Resumed past the switch: the only question left is whether the new runtime is healthy.
    // Waiting for idle comes after the verified download (not a step): a resumed wait keeps the staged runtime.
    const resumedAt = j.phase === "waiting-for-idle" ? at("verifying") + 0.5 : at(j.phase);
    if (j.phase === "rolling-back" || j.phase === "needs-attention") return await restore(j, system, finish, verb, j.error ?? "An earlier attempt stopped.");
    if (resumedAt < at("switching")) {
      if (cancelRequested(j)) return finish(true, "cancelled", `The ${noun} to ${j.to.version} was cancelled. Nothing changed.`, `toolroll ${noun} cancelled`, "cancelled", verb);
      if (resumedAt <= at("verifying")) {
        step("verifying", j.kind === "update" ? `Downloading and verifying Toolroll ${j.to.version}.` : `Checking the previous runtime (${j.to.version}) and its backup.`);
        if (j.kind === "update") await verify(j, system);
        else if (fileHash(j.restoreFrom!.path) !== j.restoreFrom!.hash || (j.restoreFrom!.codingPath && fileHash(j.restoreFrom!.codingPath) !== j.restoreFrom!.codingHash)) throw new Refusal("The update's backup changed since it was made. Nothing was changed.");
        if (cancelRequested(j)) {
          if (j.kind === "update") rmSync(join(j.stageDir, "runtime"), { recursive: true, force: true });
          return finish(true, "cancelled", `The ${noun} to ${j.to.version} was cancelled. Nothing changed.`, `toolroll ${noun} cancelled`, "cancelled", verb);
        }
      }
      // Check the Node the new release will run on before anything waits, stops or switches (engine-sqlite-floor.ts).
      // Explicit `--node` is validated strictly; an existing unpatched service Node warns and proceeds.
      if (j.kind === "update") warning = nodeFloorPreflight(j, system);
      // --when-idle: its own waiting-for-idle phase, never pausing admission (c8-no-drain); Update now ends the wait.
      if (j.when === "when-idle" && resumedAt < at("backing-up")) {
        await waitForIdle(j, system);
        if (cancelRequested(j)) {
          if (j.kind === "update") rmSync(join(j.stageDir, "runtime"), { recursive: true, force: true });
          return finish(true, "cancelled", `The ${noun} to ${j.to.version} was cancelled. Nothing changed.`, `toolroll ${noun} cancelled`, "cancelled", verb);
        }
      }
      const { unit, watches } = switchable(j, system);
      if (!unit && watches.length === 0) refuseWhileWatching(j, system);
      // Target capability check (Milestone 8 / c7-rollback): never cross-transfer a live host between supervisors.
      // Forward/explicit switches run behind the activation gate until health passes; pre-receipt targets cannot
      // rebind claims while gated, so only targets supporting both adoption and custody receipts carry live hosts.
      const targetAdopts = distSupportsAdopt(j.to.dist);
      const targetSupportsEngine = distSupportsEngineSupervision(j.to.dist);
      const targetCarriesLiveHosts = targetAdopts && targetSupportsEngine;
      j.activation = true;
      // Record custody BEFORE exposing `handoff: true` so a live legacy tail never observes handoff without its obligation.
      captureCustody(j, system.now());
      j.handoff = true;
      j.timing = { ...j.timing, stopStartedAt: j.timing?.stopStartedAt ?? system.now().toISOString() };
      step("backing-up", unit || watches.length > 0
        ? (targetCarriesLiveHosts ? "Stopping the worker (running agents stay alive), then taking the database snapshot." : "Stopping running work safely and the worker, then taking the database snapshot.")
        : "Taking the database snapshot.");
      await stopServices(j, system, unit, watches);
      captureCustody(j, system.now());
      if (!targetCarriesLiveHosts) {
        await stopLiveRunHostsForSwitch(j, system, `Stopping before switching to ${j.to.version}`, "all");
      }
      // The old worker is gone now: only a heartbeat or adoption record after this moment is the new worker's.
      j.timing = { ...j.timing, stoppedAt: system.now().toISOString() };
      save(j, null, j.detail, system.now());
      refuseWhileWatching(j, system);
      // c3-never-stuck: settle claimed-but-unstarted processless claims & leftover records so nothing blocks backup/restart.
      await retrySqliteBusyAsync(() => {
        const settleDb = new (sqlite().DatabaseSync)(j.databaseFile);
        try {
          settleDb.exec("PRAGMA busy_timeout=250");
          settleProcesslessUpdateClaims(settleDb, system.now(), { underHold: true, graceMs: 0 });
          settleLeftoverRecords(settleDb, system.now());
        } finally { settleDb.close(); }
      }, system.sleep, { attempts: 5, baseMs: 50 });
      const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
      try {
        // An older runtime killed before its close left its owner record behind: released once its processes are proved gone.
        const released = releaseStaleCodingOwner(db, [...j.service?.pids ?? [], ...(j.watches ?? []).flatMap(w => w.pids)], (pid, group) => system.processAlive(pid) || processMayBeAlive(pid, group));
        if (released !== null) {
          j.codingOwnerReleased = released;
          ledger(j.databaseFile, system.now(), j.actor, "toolroll coding owner released", "released", `${j.from.version} stopped without releasing the coding workspace; process ${released.pid}${released.nativePid === null ? "" : ` and agent ${released.nativePid}`} proved gone`);
        }
        assertCodingUpdateStopped(db);
      } finally { db.close(); }
      const backup = join(j.stageDir, existsSync(join(j.stageDir, "orders.backup.db")) ? `orders.backup.${randomUUID()}.db` : "orders.backup.db");
      // A database one or more update-safe migrations behind is backed up as it is: the rehearsal below proves the
      // migration on a copy, and the new runtime runs it. Any other schema needs the separate migration procedure.
      j.backupHash = await verifiedDatabaseBackup(j.databaseFile, backup, j.id, async () => { await codingBackup(j); }, undefined, updateSafeSchema); j.backupPath = backup;
      save(j, "backing-up", "Database snapshot verified.", system.now());
      step("rehearsing", `Rehearsing ${j.to.version} on a copy of the database.`);
      j.rehearsal = await rehearse(j, system, j.restoreFrom?.path ?? j.backupPath);
    }
    if (resumedAt <= at("switching")) {
      step("switching", `Switching to ${j.to.version}.`);
      captureCustody(j, system.now());
      await switchRuntime(j, system);
    }
    if (resumedAt <= at("restarting")) {
      const { main, watches } = unitsOf(j);
      // Milestone 6: start the new worker behind the journal-owned activation gate (adopts + heartbeats, claims nothing new).
      j.activation = true;
      step("restarting", main || watches.length > 0 ? "Starting the new version behind the activation gate." : "No background service runs here; the commands now start the new version.");
      for (const unit of [main, ...loadedWatches(j, watches)]) if (unit) await system.restartService(unit, j.kind === "rollback" ? { restoring: true } : undefined);
    }
    step("health", `Checking that ${j.to.version} is healthy and has adopted live runs.`);
    const deadline = system.now().getTime() + (system.healthTimeoutMs ?? 90_000);
    let healthy = false;
    do {
      healthy = await system.healthy(j);
      if (!healthy) await system.sleep(1000);
    } while (!healthy && system.now().getTime() < deadline);
    if (!healthy) {
      const why = system.lastHealthFailure?.(j) ?? null;
      const message = why === null
        ? `Toolroll ${j.to.version} did not pass its health check.`
        : `Toolroll ${j.to.version} did not pass its health check (${why}).`;
      throw Error(message);
    }
    // Commit: record stop-to-healthy timing and adoption summary, lift the activation gate and handoff flag.
    const healthyNow = system.now();
    const stopStartMs = j.timing?.stopStartedAt ? Date.parse(j.timing.stopStartedAt) : NaN;
    const restartMs = Number.isFinite(stopStartMs) ? Math.max(0, healthyNow.getTime() - stopStartMs) : null;
    j.timing = { ...j.timing, stopStartedAt: j.timing?.stopStartedAt ?? null, healthyAt: healthyNow.toISOString(), restartMs };
    const marker = readWorkerAdoptionMarker(j.stateDir);
    if (marker !== null && marker.version === j.to.version) {
      j.carried = { ...marker.carried, adoptionDoneAt: marker.at };
    }
    j.activation = false;
    j.handoff = false;
    // Committed: run-host records kept behind the gate for a possible rollback go once their runs are closed.
    try { pruneGatedRunHostRecords(j); } catch { /* the next worker start prunes them */ }
    // An update that kept the release (`--node` alone) leaves the rollback to the release before it as it was.
    const kept = j.kind !== "update" ? null : changesRelease(j) ? null : (() => { try { return lastCompletedUpdate(j.stateDir); } catch { return null; } })();
    const back = kept === null ? null : replacedRuntime(kept);
    const done = j.kind === "update"
      ? finish(true, "complete", changesRelease(j) ? `Toolroll ${j.to.version} is running. Your previous version (${replacedRuntime(j).version}) and its backup are kept; toolroll update --rollback returns to them.`
        : `Toolroll ${j.to.version} is running.${j.node === undefined ? "" : ` The service now runs on ${j.node}.`}${back === null ? "" : ` toolroll update --rollback still returns to ${back.version}.`}`, "toolroll updated", "complete", verb)
      : finish(true, "complete", `Back on Toolroll ${j.to.version} with the database from before the update. The records made since are kept in ${basename(j.backupPath ?? "")}.`, "toolroll rolled back", "complete", verb);
    // What --rollback returns from, kept apart from the journal a later refused or failed attempt replaces.
    // The update is done: failing to write this must never send it back through the restore below.
    try { if (j.kind !== "update") rmSync(lastUpdateFile(j.stateDir), { force: true }); else if (changesRelease(j)) durableJson(lastUpdateFile(j.stateDir), j); } catch { /* the journal still holds it until the next attempt */ }
    try { pruneRuntimes(j.stateDir, [j.to.dist, j.from.dist, replacedRuntime(j).dist, ...back === null ? [] : [back.dist]], system.hostProbe, j.databaseFile); } catch { /* an old runtime left on disk is harmless */ }
    return done;
  } catch (error) {
    if ((error as { simulatedCrash?: boolean }).simulatedCrash) throw error;
    const message = error instanceof Error ? error.message : String(error);
    j.error = message.slice(0, 1500);
    if (!j.switched) {
      j.activation = false;
      j.handoff = false;
      // Nothing uses a refused download; the database backup is kept.
      if (j.kind === "update") rmSync(join(j.stageDir, "runtime"), { recursive: true, force: true });
      // A service and watch daemons stopped for the backup start again, unchanged.
      let restarted = "";
      for (const unit of [j.service?.unit, ...(j.watches ?? []).filter(w => w.loaded !== false).map(w => w.unit)]) {
        if (!unit) continue;
        try { await system.restartService(unit, { restoring: true }); }
        catch (again) { restarted += ` ${unit === j.service?.unit ? "The background service" : `The watch ${basename(unit, ".plist")}`} did not start again: ${(again as Error).message}`; }
      }
      const refused = error instanceof Refusal;
      return finish(false, "refused", (refused ? message : `The ${noun} stopped before anything was switched: ${message} Nothing changed.`) + restarted, refused ? `toolroll ${noun} refused` : `toolroll ${noun} failed`, refused ? "refused" : "failed", `${verb}: ${message}`);
    }
    return await restore(j, system, finish, verb, message);
  } finally { lock.close(); }
}

/** The coding catalog, backed up inside the database's write reservation (as the desktop update does). */
async function codingBackup(j: RuntimeUpdateJournal): Promise<void> {
  const source = codingFile(j.databaseFile);
  if (!codingCatalogExists(source)) return;
  const target = join(j.stageDir, existsSync(join(j.stageDir, "coding.backup.sqlite")) ? `coding.backup.${randomUUID()}.sqlite` : "coding.backup.sqlite");
  await backupCodingCatalog(source, target, j.id);
  j.codingBackupPath = target; j.codingBackupHash = fileHash(target);
}

type Finish = (ok: boolean, phase: RuntimePhase, message: string, action: string, outcome: string, detail: string) => UpdateOutcome;
/** Put back the previous runtime, then this run's own backups of the database and coding catalog, keeping what
 * was written since in a named copy. */
async function restore(j: RuntimeUpdateJournal, system: UpdateSystem, finish: Finish, verb: string, why: string): Promise<UpdateOutcome> {
  const noun = j.kind === "update" ? "update" : "rollback";
  try {
    const oldAdopts = distSupportsAdopt(j.from.dist);
    const oldSupportsEngine = distSupportsEngineSupervision(j.from.dist);
    // Keep the failed version behind the activation gate until it has stopped and the database backup is restored;
    // lifting the gate earlier lets the dying worker settle runs, delete run-host records, or claim new work.
    if (!j.restoredDatabase) j.activation = true;
    j.handoff = oldAdopts;
    save(j, "rolling-back", `${why} Restoring ${j.from.version} and the database backup.`, system.now());
    system.checkpoint?.("rolling-back");
    if (!j.backupPath || !j.backupHash) throw Error("No verified backup was recorded.");
    const from = { path: j.backupPath, hash: j.backupHash, ...(j.codingBackupPath && j.codingBackupHash ? { codingPath: j.codingBackupPath, codingHash: j.codingBackupHash } : {}) };
    // Check backup integrity and free space before stopping live hosts or reverting commands.
    if (!j.restoredDatabase) assertRestorable(j, from, system);
    // Never cross-transfer a live host between supervisors when restoring an older release.
    if (!oldAdopts) {
      await stopLiveRunHostsForSwitch(j, system, `Stopping before restoring ${j.from.version} (no live-host adoption)`, "all");
    } else if (!oldSupportsEngine) {
      await stopLiveRunHostsForSwitch(j, system, `Stopping engine-supervised agents before restoring ${j.from.version}`, "engine-only");
    }
    // The commands go back first, so a stop that fails never leaves them on the failed version.
    const stuck = revertSwitch(j);
    const { main, watches } = unitsOf(j);
    await stopServices(j, system, main, watches);
    // The failed version's worker is gone: only a heartbeat or adoption record after this is the restored worker's.
    j.timing = { ...j.timing, restoreStoppedAt: system.now().toISOString() };
    save(j, null, j.detail, system.now());
    if (!j.restoredDatabase) {
      // Nothing moves until the backups are the ones recorded and there is room to put them back.
      assertRestorable(j, from, system);
      refuseWhileWatching(j, system, true);
      // A fresh copy before EVERY attempt that is about to replace the database, not only the first: a retry
      // after a failure earlier in the restore must not overwrite writes made since without keeping them.
      captureCustody(j, system.now(), { allowCorruptSource: true });
      verifyCustodyDatabase(j, from.path);
      const moved = await keepAside(j); save(j, "rolling-back", j.detail, system.now());
      try {
        system.checkpoint?.("kept-aside");
        restoreDatabase(j, from);
      } catch (error) {
        // The backup did not go in: the live database comes back to its own path, and is no longer named as kept.
        if (moved.length > 0 && !existsSync(j.databaseFile)) { moveBack(moved); forgetKept(j, j.keptAside!); save(j, "rolling-back", j.detail, system.now()); }
        throw error;
      }
      j.restoredDatabase = true; save(j, "rolling-back", j.detail, system.now());
    }
    // Run-host records were kept behind the gate: the restored worker adopts the same live runs, and closes out from its
    // exit record a run that finished behind the gate. Handoff stays on until the restored runtime is proved healthy.
    j.activation = false;
    save(j, "rolling-back", `${why} Starting ${j.from.version} again and checking it.`, system.now());
    for (const unit of [main, ...loadedWatches(j, watches)]) if (unit) await system.restartService(unit, { restoring: true });
    const restoredCheck = await restoredRuntimeHealthy(j, system, main !== null || watches.length > 0);
    j.handoff = false;
    if (!restoredCheck.ok) {
      save(j, "rolling-back", j.detail, system.now());
      const checkOutcome = restoredCheck.why === null
        ? "it did not pass its health check."
        : `it did not pass its health check (${restoredCheck.why}).`;
      const failureReason = restoredCheck.why === null
        ? "the restored runtime failed its health check"
        : `the restored runtime failed its health check (${restoredCheck.why})`;
      return finish(false, "needs-attention", `${why} Toolroll ${j.from.version} and its database were put back, but ${checkOutcome} Run toolroll update --resume to try again; the backup is kept at ${j.backupPath ?? "(none)"}.`, `toolroll ${noun} failed`, "needs attention", `${verb}: ${why} / ${failureReason}`.slice(0, 300));
    }
    const copies = keptOf(j), readable = copies.filter(one => !one.unreadable).map(one => one.path), unreadable = copies.filter(one => one.unreadable).map(one => one.path);
    const kept = (unreadable.length > 0 ? ` The live database could not be read, so it was left as it was at ${unreadable.join(" and ")}.` : "") + (readable.length > 0 ? ` Anything written since the backup is kept in ${readable.join(" and ")}.` : "");
    const restored = `${why} Toolroll ${j.from.version} and its database were restored.${kept}`;
    if (stuck.length > 0) return finish(false, "needs-attention", `${restored} ${stuck.join("; ")} could not be pointed back at ${j.from.version}. Make ${stuck.length === 1 ? "its folder" : "those folders"} writable, then run toolroll update --resume.`, `toolroll ${noun} failed`, "needs attention", `${verb}: ${why} / ${stuck.join("; ")}`.slice(0, 300));
    return finish(false, "restored", restored, `toolroll ${noun} failed`, "restored", `${verb}: ${why}`.slice(0, 300));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish(false, "needs-attention", `${why} Restoring the previous version also failed: ${message} Run toolroll update --resume to try again; the backup is kept at ${j.backupPath ?? "(none)"}.`, `toolroll ${noun} failed`, "needs attention", `${verb}: ${why} / ${message}`.slice(0, 300));
  }
}

async function verify(j: RuntimeUpdateJournal, system: UpdateSystem): Promise<void> {
  const waitMs = Math.max(0, system.npmTarballWaitMs ?? 0);
  const pollMs = Math.max(10, system.npmTarballPollMs ?? 5_000);
  const metadata = await resolveReleaseWithIntegrity(j.to.version, {
    fetchRelease: system.release,
    validateRelease: candidate => {
      if (candidate.version !== j.to.version) throw new Refusal(`The registry answered with ${candidate.version}, not ${j.to.version}. Nothing was changed.`);
      if (!candidate.attestations) throw new Refusal(`Toolroll ${j.to.version} has no npm provenance, so it cannot be verified. Nothing was changed.`);
      if (!onRegistry(candidate.attestations)) throw new Refusal(`Toolroll ${j.to.version}'s provenance is not served by the npm registry (${candidate.attestations.slice(0, 120)}). Nothing was changed.`);
    },
    now: system.now,
    sleep: system.sleep,
    waitMs,
    pollMs,
    cancelled: () => cancelRequested(j),
  });
  if (!metadata.ok) {
    if (metadata.cancelled === true) return;
    throw new Refusal(metadata.reason);
  }
  const release = metadata.release;
  if (!release.attestations || !onRegistry(release.attestations)) throw new Refusal(`Toolroll ${j.to.version} has no npm provenance, so it cannot be verified. Nothing was changed.`);
  const resolved = await resolveVerifiedTarball(release, {
    downloadNpm: system.download,
    ...(system.downloadGithub === undefined ? {} : { downloadGithub: system.downloadGithub }),
    now: system.now,
    sleep: system.sleep,
    waitMs: metadata.remainingWaitMs,
    pollMs,
    cancelled: () => cancelRequested(j),
  });
  if (!resolved.ok) {
    if (resolved.cancelled === true) return;
    throw new Refusal(resolved.reason);
  }
  const bytes = resolved.bytes;
  const sha512 = createHash("sha512").update(bytes).digest();
  if (release.integrity !== `sha512-${sha512.toString("base64")}`) throw new Refusal(`The downloaded package does not match the registry's checksum. Nothing was changed.`);
  const provenance = checkProvenance(await system.attestations(release.attestations), j.to.version, sha512.toString("hex"));
  await system.sigstore(provenance.bundle, { issuer: provenance.issuer, identity: provenance.identity });
  const runtime = join(j.stageDir, "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  j.to.dist = resolved.source === "github"
    ? await system.install(runtime, release, bytes)
    : await system.install(runtime, release);
  if (!j.to.dist.startsWith(runtime + sep) || !existsSync(join(j.to.dist, "bin.js"))) throw new Refusal("The staged runtime has no Toolroll command. Nothing was changed.");
  j.package = { sha512: sha512.toString("hex"), repository: provenance.repository, workflow: provenance.workflow };
  try { j.notes = releaseNotes(readFileSync(join(dirname(j.to.dist), "CHANGELOG.md"), "utf8"), j.to.version); } catch { j.notes = []; }
}

/** Served over HTTPS by the registry itself, as the package is. */
function onRegistry(url: string): boolean {
  try { const at = new URL(url), registry = new URL(REGISTRY); return at.protocol === "https:" && at.host === registry.host && !at.username && !at.password; } catch { return false; }
}

/** `--when-idle`: the waiting-for-idle phase. Claims that never started a process are settled first (requeued with no
 * strike) so they never hold it up; then it waits, never pausing admission, until no run, chat turn, coding session or
 * terminal is live, saying which task ids it waits on. A cancel or Update now ends the wait. */
async function waitForIdle(j: RuntimeUpdateJournal, system: UpdateSystem): Promise<void> {
  for (;;) {
    if (cancelRequested(j)) return;
    if (escalateRequested(j)) { j.escalated = true; delete j.waitingOn; save(j, null, `Updating to ${j.to.version} now.`, system.now()); return; }
    let live: LiveWork;
    try {
      const db = new (sqlite().DatabaseSync)(j.databaseFile);
      try {
        db.exec("PRAGMA busy_timeout=1000");
        settleProcesslessUpdateClaims(db, system.now(), { underHold: true, ...(system.processlessGraceMs === undefined ? {} : { graceMs: system.processlessGraceMs }) });
        live = liveWorkOf(db);
      } finally { db.close(); }
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      await system.sleep(250);
      continue;
    }
    if (live.count === 0) { delete j.waitingOn; return; }
    j.waitingOn = live.ids;
    save(j, "waiting-for-idle", waitingWords(live), system.now());
    await system.sleep(2000);
  }
}

type LiveWork = { count: number; agents: number; ids: string[] };
/** Live work an idle switch waits on: open runs (by task id), chat turns, coding sessions and terminals. */
function liveWorkOf(db: DatabaseSync): LiveWork {
  const active = activeUpdateWork(db);
  const agents = Number(active["runs"] ?? 0);
  const other = Object.entries(active).filter(([key]) => key !== "runs" && key !== "claims" && key !== "stopping").reduce((sum, [, n]) => sum + n, 0);
  const ids = db.prepare("SELECT DISTINCT tr.external_id id FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.outcome IS NULL ORDER BY r.id LIMIT 20").all().map(row => String(row["id"]));
  return { count: agents + other, agents, ids };
}
function waitingWords(live: LiveWork): string {
  const shown = live.ids.slice(0, 5).join(", ") + (live.ids.length > 5 ? "…" : "");
  if (live.agents === 0) return "Waiting on chat or coding work to finish. New work is not paused.";
  return `Waiting on ${live.agents} running ${live.agents === 1 ? "agent" : "agents"}${shown ? ` (${shown})` : ""}. New work is not paused.`;
}

/** Everything the saved journals still point at: the rollback point (`.last.json`) and the newest attempt, each with
 * its own stage (database and coding backups, the saved service definition), what it replaced and what it brought.
 * Updates that keep the release (`--node` alone) don't move the rollback point, so its stage can be older than the
 * newest runtimes and must never go with them. A journal that can't be read keeps nothing extra (pruning is optional;
 * the newest runtimes are still kept). */
function retainedByJournals(stateDir: string): string[] {
  const paths: string[] = [];
  for (const read of [() => readRuntimeUpdate(stateDir, lastUpdateFile(stateDir)), () => readRuntimeUpdate(stateDir)]) {
    let j: RuntimeUpdateJournal | null = null;
    try { j = read(); } catch { j = null; }
    if (j === null) continue;
    paths.push(join(j.stageDir, "update.json"), j.from.dist, j.to.dist, replacedRuntime(j).dist);
  }
  return paths;
}

/** Keep the newest release-* runtimes (and any in `keep` or named by a live run-host spec), at most KEEP_RUNTIMES;
 * deploy-browser's browser-* and the rollback-* records are not this updater's to remove. */
export function pruneRuntimes(stateDir: string, keep: readonly string[], probe?: ProcessProbe, databaseFile?: string): string[] {
  const root = join(stateDir, "staged-upgrades");
  if (!existsSync(root)) return [];
  const liveRuntimes = liveRunHostRuntimes(stateDir, probe, databaseFile);
  if (liveRuntimes === "unknown") return [];
  const allKeep = [...new Set([...keep, ...retainedByJournals(stateDir), ...liveRuntimes])];
  // A partial or older stage file still says when it started; one that is not JSON (or is null) falls back to the mtime.
  const started = (dir: string) => { try { const at = stagedStartedAt(JSON.parse(readFileSync(join(dir, "update.json"), "utf8"))); if (at !== null) return at; } catch { /* below */ } return statSync(dir).mtime.toISOString(); };
  const releases = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith("release-"))
    .map(entry => join(root, entry.name)).sort((a, b) => started(b).localeCompare(started(a)));
  const kept = new Set(releases.filter(dir => allKeep.some(dist => dist !== "" && dist.startsWith(dir + sep))));
  for (const dir of releases) if (kept.size < KEEP_RUNTIMES) kept.add(dir);
  // A database a failed update kept aside, or a backup held by a needs-attention / superseded stage (or an unreadable
  // stage journal), is preserved until a person removes it: shared fail-closed rule with staged-runtimes.ts.
  const removed = releases.filter(dir => !kept.has(dir) && !stageHasProtectedBackup(dir));
  for (const dir of removed) rmSync(dir, { recursive: true, force: true });
  return removed;
}

// ---- status for the console -----------------------------------------------

export type RuntimeUpdateStatus = {
  journal: RuntimeUpdateJournal | null;
  running: boolean;
  /** A completed update whose What's new card has not been dismissed. */
  whatsNew: { version: string; notes: string[] } | null;
  /** The last completed update `--rollback` returns from, whatever was attempted since. */
  lastUpdate: { from: string; to: string } | null;
  /** Expected stop-to-healthy restart time in seconds (median of recent completed updates, or 60 s default). */
  expectedRestartSeconds: number;
  /** How many running agents will carry over across the restart (or were carried over). */
  carryingOver: number;
};
export function runtimeUpdateStatus(stateDir: string, now: Date = new Date()): RuntimeUpdateStatus {
  let j: RuntimeUpdateJournal | null = null;
  try { j = readRuntimeUpdate(stateDir); } catch { j = null; }
  let running = false;
  if (j && !runtimeUpdateTerminal(j.phase)) running = lockHeld(join(j.stageDir, "worker.sqlite"));
  const whatsNew = j && j.kind === "update" && j.phase === "complete" && !j.seen ? { version: j.to.version, notes: j.notes ?? [] } : null;
  let last: RuntimeUpdateJournal | null = null;
  try { last = lastCompletedUpdate(stateDir); } catch { last = null; }
  const expectedRestartSeconds = estimateRestartSeconds(stateDir);
  // The carried count belongs to an active or just-finished update only (not dismissed, within a day); otherwise what is
  // live now: a new release must never show the previous update's carried count.
  const finishedMs = Date.parse(j?.finishedAt ?? j?.updatedAt ?? "");
  const recent = j !== null && (!runtimeUpdateTerminal(j.phase)
    || ((j.phase === "complete" || j.phase === "restored") && j.seen !== true && Number.isFinite(finishedMs) && now.getTime() - finishedMs <= 24 * 60 * 60 * 1000));
  const carryingOver = j?.carried !== undefined && recent
    ? j.carried.adopted + j.carried.closedOut
    : countOpenAgents(j?.databaseFile ?? join(stateDir, "orders.db"));
  return { journal: j, running, whatsNew, lastUpdate: last ? { from: replacedRuntime(last).version, to: last.to.version } : null, expectedRestartSeconds, carryingOver };
}
/** An update that is waiting, what on, and the one action that clears it: for `toolroll status` and the console.
 * `inTheWay` asks whether a finished run still holds it up; a stopped update whose run has since cleared says nothing. */
export type { UpdateWaiting };
export function updateWaitingOf(stateDir: string, inTheWay: (run: number) => boolean): UpdateWaiting | null {
  let j: RuntimeUpdateJournal | null;
  try { j = readRuntimeUpdate(stateDir); } catch { return null; }
  if (!j || j.kind !== "update") return null;
  const version = j.to.version;
  if (j.phase !== "refused" || !j.waiting || !inTheWay(j.waiting.run)) return null;
  return updateWaitingWords({ app: false, version, stopped: true, lingering: j.waiting });
}
const STALLABLE: readonly RuntimePhase[] = ["scheduled", "verifying", "waiting-for-idle", "backing-up", "rehearsing"];
/** An updater that ended before switching (a crash, a kill, the Mac restarting) leaves the journal open with nobody
 * holding the lock. Mark it refused cleanly so another update can run. Nothing was switched and nothing was paused. */
export function releaseStalledUpdate(stateDir: string, now: Date): string | null {
  let j: RuntimeUpdateJournal | null;
  try { j = readRuntimeUpdate(stateDir); } catch { return null; }
  if (!j || !STALLABLE.some(phase => phase === j.phase)) return null;
  const lock = sqliteLock(join(j.stageDir, "worker.sqlite"));
  if (!lock) return null;
  try {
    // An updater may have moved on, or a resumed one replaced it, between the first read and the lock.
    const held = readRuntimeUpdate(stateDir);
    if (!held || held.id !== j.id || !STALLABLE.some(phase => phase === held.phase)) return null;
    // A job launched or a resume under way has not taken the lock yet: it continues this update; nothing is lifted under it.
    if (updaterStarting(held, now)) return null;
    // Backing up and rehearsing come after the service was stopped: closing the update here would leave Toolroll
    // stopped with "nothing changed". The journal stays open, and resuming finishes the update and starts it again.
    if (held.phase === "backing-up" || held.phase === "rehearsing") {
      return `The update to ${held.to.version} stopped after Toolroll's service was stopped. Run toolroll update --resume to finish it and start Toolroll again.`;
    }
    delete held.activation;
    delete held.handoff;
    if (held.kind === "update") rmSync(join(held.stageDir, "runtime"), { recursive: true, force: true });
    const noun = held.kind === "update" ? "update" : "rollback";
    const whenEnded = held.phase === "verifying" ? "while verifying the release" : held.phase === "waiting-for-idle" ? "while waiting for idle" : held.phase === "backing-up" ? "while backing up the database" : held.phase === "rehearsing" ? "while rehearsing the migration" : "before the update started";
    const words = `The ${noun} to ${held.to.version} stopped: its updater ended ${whenEnded}. Nothing was changed. Run toolroll ${noun === "update" ? "update" : "update --rollback"} to try again.`;
    save(held, "refused", words, now);
    try { ledger(held.databaseFile, now, held.actor, `toolroll ${noun} stopped`, "refused", `${held.from.version} → ${held.to.version}: the updater ended while ${held.phase}`); } catch { /* the journal still says what happened */ }
    return words;
  } finally { lock.close(); }
}
/** What `toolroll status` and the console show: a stalled `toolroll update` released first, then this installation's
 * waiting update. */
export function waitingUpdate(databaseFile: string, inTheWay: (run: number) => boolean, now: Date, _desktopStates?: readonly string[]): UpdateWaiting | null {
  const stateDir = dirname(databaseFile);
  // A page visit only reads (docs/plans/get-side-effects.md): the console's background pass releases a stalled update.
  if (!inReadOnlyRequest()) { try { releaseStalledUpdate(stateDir, now); } catch { /* an unreadable record is shown as it is */ } }
  return updateWaitingOf(stateDir, inTheWay);
}
export function markWhatsNewSeen(stateDir: string): void {
  const j = readRuntimeUpdate(stateDir);
  if (!j || j.seen || j.phase !== "complete") return;
  j.seen = true; durableJson(journalFile(stateDir), j); durableJson(join(j.stageDir, "update.json"), j);
}

// ---- the real machine -------------------------------------------------------

type Exec = (command: string, args: string[], options?: { cwd?: string; timeout?: number; input?: string }) => { status: number | null; stdout: string; stderr: string };
const exec: Exec = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: "utf8", timeout: options.timeout ?? 300_000, maxBuffer: 16 * 1024 * 1024, env: withoutLeadTokenEnv(process.env), ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.input !== undefined ? { input: options.input } : {}) });
const LABELS = ["com.toolroll.browser", "com.standing-orders.browser", LAPTOP_LABEL_DARWIN];

export function currentRuntime(version: string): RuntimeRef {
  return { version, dist: dirname(fileURLToPath(import.meta.url)) };
}

const realOr = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Toolroll's own launchd service on this Mac (by label): the one that runs `from`, or else the one serving
 * `databaseFile` (its `--db`), whichever installed Toolroll release it runs now. Another label, another database's
 * service, the Toolroll app's own runtime (it updates as a whole app) or a source checkout is never ours to switch. */
export function ownServiceUnit(home: string, from: RuntimeRef, databaseFile?: string): string | null {
  const units = LABELS.map(label => join(home, "Library", "LaunchAgents", `${label}.plist`)).filter(unit => existsSync(unit));
  const read = (unit: string) => { try { return readFileSync(unit, "utf8"); } catch { return ""; } };
  const running = units.find(unit => textNamesRuntime(read(unit), from.dist));
  if (running !== undefined || databaseFile === undefined) return running ?? null;
  return units.find(unit => {
    const text = read(unit), db = unitFlag(text, "darwin", "--db");
    const runtimes = unitRuntimes(text);
    return db !== null && isAbsolute(db) && realOr(db) === realOr(databaseFile) && runtimes.length > 0
      && runtimes.every(dist => !["desktop", "source"].includes(installMethod(join(dist, "bin.js")).kind));
  }) ?? null;
}

/** The service running another Toolroll build than the `toolroll` command (`cli`): which, and what version. */
export type ServiceDrift = { unit: string; service: { dist: string; version: string | null }; cli: RuntimeRef };
export function serviceDrift(unit: string | null, cli: RuntimeRef): ServiceDrift | null {
  if (unit === null) return null;
  let text: string;
  try { text = readFileSync(unit, "utf8"); } catch { return null; }
  const other = unitRuntimes(text).find(dist => realOr(dist) !== realOr(cli.dist));
  return other === undefined ? null : { unit, service: { dist: other, version: runtimeVersionAt(other) }, cli };
}
/** This Mac's drift for `databaseFile`, for `toolroll status` (macOS only: elsewhere null). */
export function serviceDriftHere(databaseFile: string, cli: RuntimeRef, seams: { home?: string; platform?: NodeJS.Platform } = {}): ServiceDrift | null {
  if ((seams.platform ?? process.platform) !== "darwin") return null;
  return serviceDrift(ownServiceUnit(seams.home ?? homedir(), cli, databaseFile), cli);
}
/** The plain fact: the service runs one build and the command another. */
export function driftFact(service: { version: string | null; dist: string }, cli: { version: string }): string {
  return service.version !== null && service.version !== cli.version
    ? `Your Toolroll service runs ${service.version}, but \`toolroll\` is ${cli.version}.`
    : `Your Toolroll service runs a different copy of Toolroll (${service.dist}) than \`toolroll\` (${cli.version}).`;
}
/** The `toolroll` command on PATH: the runtime its bin.js sits in and that runtime's version, or null when it is not a
 * linked Toolroll runtime. For the console, which runs as the service and so asks where the command points. */
export function commandRuntime(path = process.env["PATH"] ?? ""): { dist: string; version: string | null } | null {
  for (const dir of path.split(":").filter(one => isAbsolute(one))) {
    const candidate = join(dir, NAME);
    if (!existsSync(candidate)) continue;
    const real = realOr(candidate);
    return basename(real) === "bin.js" && basename(dirname(real)) === "dist" ? { dist: dirname(real), version: runtimeVersionAt(dirname(real)) } : null;
  }
  return null;
}
/** The console's view: it runs as the service (`service`), so drift is the command on PATH running another build. */
export function consoleDriftWords(service: RuntimeRef, command: { dist: string; version: string | null } | null): string | null {
  if (command === null || command.version === null || realOr(command.dist) === realOr(service.dist)) return null;
  return driftWords({ version: service.version, dist: service.dist }, { version: command.version });
}
/** The fact and the one command that fixes it. */
export function driftWords(service: { version: string | null; dist: string }, cli: { version: string }): string {
  return `${driftFact(service, cli)} Run \`toolroll update --yes\` to bring them together.`;
}

async function json(url: string, fetcher: typeof fetch = fetch): Promise<unknown> {
  const response = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Refusal(`${url} answered ${response.status}. Nothing was changed.`);
  return response.json();
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Seams for tests: npm, node and ps (`exec`), launchctl or systemctl (`run`), process liveness, and launchd's waits
 * (`sleep`); for the laptop service on Linux, the platform, process identity (`probe`), the host name its process
 * record names, and the console proof (`consoleProof`: the database's console is live at that version). */
export type MachineSeams = { exec?: Exec; run?: SupervisorRunner; alive?: (pid: number) => boolean; sleep?: (ms: number) => Promise<void>; execPath?: string;
  platform?: NodeJS.Platform; probe?: ProcessProbe; host?: string; consoleProof?: (databaseFile: string, version: string) => Promise<boolean>;
  fetch?: typeof fetch; now?: () => Date; npmTarballWaitMs?: number; npmTarballPollMs?: number };

/** The Sigstore verifier npm itself ships (npm install and npm audit signatures use it): no dependency of Toolroll's.
 * It checks the certificate chain, the transparency log entry and that the certificate names this identity. */
const SIGSTORE_SCRIPT = `const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
require(input.verifier).verify(input.bundle, { certificateIssuer: input.issuer, certificateIdentityURI: input.identity })
  .then(() => process.exit(0), error => { process.stderr.write(String(error && error.message || error)); process.exit(1); });`;

export function machineSystem(home = homedir(), env: Record<string, string | undefined> = process.env, seams: MachineSeams = {}): UpdateSystem {
  const sh = seams.exec ?? exec;
  const fetcher = seams.fetch ?? fetch;
  const supervise = seams.run ?? (async (file, args, options) => (await import("./exec.js")).run(file, args, options));
  // Linux: the laptop service is a systemd user unit; nothing else here runs under systemd (watches use launchd's road).
  if ((seams.platform ?? process.platform) === "linux") return { ...machineSystem(home, env, { ...seams, platform: "darwin" }), ...systemdLaptopService(home, sh, supervise, seams) };
  const labelOf = (unit: string) => basename(unit, ".plist");
  const domain = `gui/${typeof process.getuid === "function" ? process.getuid() : userInfo().uid}`;
  const healthReason = new WeakMap<RuntimeUpdateJournal, string>();
  const failHealth = (j: RuntimeUpdateJournal, why: string): false => {
    healthReason.set(j, why);
    return false;
  };
  const definition = (unit: string) => {
    const content = readFileSync(unit, "utf8");
    const logPath = content.match(/<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? join(dirname(unit), `${labelOf(unit)}.log`);
    return { platform: "darwin" as const, label: labelOf(unit), unitPath: unit, unitContent: content, logPath, bin: process.execPath, entry: null };
  };
  return {
    now: seams.now ?? (() => new Date()),
    sleep: seams.sleep ?? sleep,
    npmTarballWaitMs: seams.npmTarballWaitMs ?? 5 * 60_000,
    npmTarballPollMs: seams.npmTarballPollMs ?? 5_000,
    release: async version => {
      const body = await json(`${REGISTRY}/${NAME}/${version}`, fetcher) as { version?: string; dist?: { tarball?: string; integrity?: string; attestations?: { url?: string } } };
      return { version: String(body.version ?? ""), tarball: String(body.dist?.tarball ?? ""), integrity: String(body.dist?.integrity ?? ""), attestations: body.dist?.attestations?.url ?? null };
    },
    download: async url => {
      if (!isAllowedNpmTarballUrl(url, REGISTRY)) throw new Refusal("The package is not hosted on the npm registry. Nothing was changed.");
      const fetched = await fetchStrictTarball(url, { allowedUrl: candidate => isAllowedNpmTarballUrl(candidate, REGISTRY), allowRedirects: false, fetchImpl: fetcher });
      if (!fetched.ok) {
        if (fetched.kind === "unavailable") throw new TarballUnavailableError(fetched.status ?? 404, `The package download answered ${fetched.status ?? "unavailable"}. Nothing was changed.`);
        throw new Refusal(`The package download failed (${fetched.reason}). Nothing was changed.`);
      }
      return fetched.bytes;
    },
    downloadGithub: async url => {
      if (!isAllowedGithubDownloadUrl(url)) throw new Refusal("The GitHub release asset URL is not hosted on GitHub. Nothing was changed.");
      const fetched = await fetchStrictTarball(url, { allowedUrl: isAllowedGithubDownloadUrl, allowRedirects: true, fetchImpl: fetcher });
      if (!fetched.ok) throw new Refusal(`The GitHub release download failed (${fetched.reason}). Nothing was changed.`);
      return fetched.bytes;
    },
    attestations: url => json(url, fetcher),
    install: async (runtime, release, verifiedTarball) => {
      const registry = `--registry=${REGISTRY}/`;
      if (verifiedTarball !== undefined) {
        // Verified GitHub release fallback: re-verify against npm's dist.integrity right before staging on disk
        // (and again before removing the temporary tarball) so only exact npm-registered bytes are ever installed.
        if (!/^\d+\.\d+\.\d+$/.test(release.version) || !isStrictSha512Integrity(release.integrity) || !sha512MatchesIntegrity(verifiedTarball, release.integrity)) {
          throw new Refusal(`The verified tarball does not match the registry's checksum for Toolroll ${release.version}. Nothing was changed.`);
        }
        const tarballName = `.verified-${NAME}-${release.version}.tgz`;
        const tarballPath = join(runtime, tarballName);
        writeFileSync(tarballPath, verifiedTarball, { mode: 0o600 });
        writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: `${NAME}-runtime`, private: true, dependencies: { [NAME]: `file:./${tarballName}` } }, null, 2));
        try {
          const installed = sh("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-color", registry], { cwd: runtime });
          if (installed.status !== 0) throw new Refusal(`npm could not install Toolroll ${release.version}: ${(installed.stderr || installed.stdout).trim().slice(-400)} Nothing was changed.`);
          if (!sha512MatchesIntegrity(readFileSync(tarballPath), release.integrity)) {
            throw new Refusal(`The verified tarball changed while installing Toolroll ${release.version}. Nothing was changed.`);
          }
        } finally {
          rmSync(tarballPath, { force: true });
        }
        protectTree(join(runtime, "node_modules"));
        let lockPackages: Record<string, { integrity?: string; resolved?: string; version?: string }> | undefined;
        try { lockPackages = (JSON.parse(readFileSync(join(runtime, "package-lock.json"), "utf8")) as { packages?: Record<string, { integrity?: string; resolved?: string; version?: string }> }).packages; } catch { lockPackages = undefined; }
        const locked = lockPackages?.[`node_modules/${NAME}`];
        const expectedResolved = locked?.resolved === `file:${tarballName}` || locked?.resolved === `file:./${tarballName}`;
        if (locked?.version !== release.version || locked.integrity !== release.integrity || !expectedResolved) {
          throw new Refusal(`npm installed different bytes than the verified Toolroll ${release.version}. Nothing was changed.`);
        }
        const hasRegistryDeps = Object.entries(lockPackages ?? {}).some(([key, pkg]) => key !== "" && key !== `node_modules/${NAME}` && typeof pkg?.resolved === "string" && pkg.resolved.startsWith(`${REGISTRY}/`));
        if (hasRegistryDeps) {
          const signatures = sh("npm", ["audit", "signatures", "--no-color", registry], { cwd: runtime });
          const output = `${signatures.stdout}\n${signatures.stderr}`;
          if (signatures.status !== 0) throw new Refusal(`npm could not verify the package signatures: ${output.trim().slice(-400)} Nothing was changed.`);
        }
        return join(runtime, "node_modules", NAME, "dist");
      }
      // From the registry by name, so npm's signature and attestation check covers the package itself (a local
      // tarball is not checked), and the lockfile records exactly which bytes were installed.
      writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: `${NAME}-runtime`, private: true, dependencies: { [NAME]: release.version } }, null, 2));
      const installed = sh("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-color", registry], { cwd: runtime });
      if (installed.status !== 0) throw new Refusal(`npm could not install Toolroll ${release.version}: ${(installed.stderr || installed.stdout).trim().slice(-400)} Nothing was changed.`);
      // Writable by this user alone whatever the umask npm ran under: the sandbox won't run a helper others can change.
      protectTree(join(runtime, "node_modules"));
      let locked: { integrity?: string; resolved?: string; version?: string } | undefined;
      try { locked = (JSON.parse(readFileSync(join(runtime, "package-lock.json"), "utf8")) as { packages?: Record<string, { integrity?: string; resolved?: string; version?: string }> }).packages?.[`node_modules/${NAME}`]; } catch { locked = undefined; }
      if (locked?.version !== release.version || locked.integrity !== release.integrity || !String(locked.resolved ?? "").startsWith(`${REGISTRY}/`)) throw new Refusal(`npm installed different bytes than the verified Toolroll ${release.version}. Nothing was changed.`);
      const signatures = sh("npm", ["audit", "signatures", "--no-color", registry], { cwd: runtime });
      const output = `${signatures.stdout}\n${signatures.stderr}`;
      if (signatures.status !== 0) throw new Refusal(`npm could not verify the package signatures: ${output.trim().slice(-400)} Nothing was changed.`);
      if (!/\b[1-9]\d* packages? ha(?:s|ve) (?:a )?verified attestations?\b/.test(output)) throw new Refusal(`npm did not verify Toolroll ${release.version}'s provenance attestation. Nothing was changed.`);
      return join(runtime, "node_modules", NAME, "dist");
    },
    rehearse: async (dist, copy, node) => {
      const script = `import(${JSON.stringify(pathToFileURL(join(dist, "store.js")).href)}).then(m => { m.openStore(${JSON.stringify(copy)}).close(); })`;
      const done = sh(node ?? process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { timeout: 600_000 });
      if (done.status !== 0) throw new Refusal(`The new version could not open a copy of the database: ${(done.stderr || "").trim().slice(-400)} Nothing was changed.`);
    },
    commands: () => {
      const found = new Set<string>();
      for (const dir of (env["PATH"] ?? "").split(":").filter(Boolean)) {
        for (const name of [NAME, "standing-orders"]) {
          const path = join(dir, name);
          try { lstatSync(path); found.add(path); } catch { /* not here */ }
        }
      }
      return [...found];
    },
    sigstore: async (bundle, identity) => {
      const verifier = findSigstoreVerifier({
        path: env["PATH"] ?? "", execPath: seams.execPath ?? process.execPath,
        npmRoot: () => { const root = sh("npm", ["root", "--global", "--no-color"], { timeout: 30_000 }); return root.status === 0 ? root.stdout.trim() : null; },
      });
      if (!verifier) throw new Refusal("Toolroll could not find the Sigstore verifier that npm ships (npm 10 or newer), so its provenance cannot be checked. Nothing was changed.");
      const checked = sh(process.execPath, ["--no-warnings", "-e", SIGSTORE_SCRIPT], { input: JSON.stringify({ verifier, bundle, ...identity }), timeout: 120_000 });
      if (checked.status !== 0) throw new Refusal(`Sigstore did not verify Toolroll's provenance for ${identity.identity}: ${(checked.stderr || checked.stdout).trim().slice(-400)} Nothing was changed.`);
    },
    serviceUnit: (from, databaseFile) => ownServiceUnit(home, from, databaseFile),
    nodeRuntime: path => readNodeRuntime(path),
    nodeCandidates: () => nodeCandidates(home),
    watchUnits: from => {
      const dir = join(home, "Library", "LaunchAgents");
      let names: string[] = [];
      try { names = readdirSync(dir); } catch { return []; }
      return names.filter(name => /^com\.(?:toolroll|standing-orders)\.watch\..+\.plist$/.test(name)).map(name => join(dir, name))
        .filter(unit => { try { return textNamesRuntime(readFileSync(unit, "utf8"), from.dist); } catch { return false; } });
    },
    serviceLoaded: async unit => (await supervise("launchctl", ["print", `${domain}/${labelOf(unit)}`])).code === 0,
    servicePids: async (unit, keep) => {
      const printed = await supervise("launchctl", ["print", `${domain}/${labelOf(unit)}`]);
      const pid = Number(printed.stdout.match(/\n\s*pid = (\d+)/)?.[1]);
      if (printed.code !== 0 || !(pid > 1)) return [];
      // Every process under it too (controller -> `up` -> console and worker): the console owns the coding catalog, so
      // its exit is proved as well. A live run host handed over, and its agent, are not the service's.
      return serviceTreePids(pid, supervise, keep);
    },
    descendants: pid => descendantsOf(pid, supervise),
    stopService: async unit => {
      // As long as a watch's toolroll up takes to exit.
      const stopped = await stopLaunchdService(definition(unit), supervise, { waitMs: UP_EXIT_MS, ...(seams.sleep ? { sleep: seams.sleep } : {}) });
      if (!stopped.ok) {
        // The stop disabled the label: enabled again before anything kickstarts it, or it could never start.
        await supervise("launchctl", ["enable", `${domain}/${labelOf(unit)}`]);
        throw Error(`${stopped.message}. Nothing was replaced.`);
      }
    },
    restartService: async (unit, options) => {
      const started = await installLaunchdService(definition(unit), supervise, options?.restoring ? { validate: false } : {});
      if (!started.ok) throw Error(`launchctl could not start the service: ${started.message}`);
    },
    processAlive: seams.alive ?? processAlive,
    lastHealthFailure: j => healthReason.get(j) ?? null,
    healthy: async j => {
      const version = sh(process.execPath, [join(j.to.dist, "bin.js"), "--version"], { timeout: 30_000 });
      if (version.status !== 0 || version.stdout.trim() !== j.to.version) return failHealth(j, `CLI version check did not report ${j.to.version}`);
      for (const link of j.switched?.links ?? []) { try { if (realpathSync(link.path) !== realpathSync(join(j.to.dist, "bin.js"))) return failHealth(j, `command link ${link.path} does not point to ${j.to.version}`); } catch { return failHealth(j, `command link ${link.path} could not be resolved`); } }
      const unit = j.switched?.unit?.path;
      if (!unit) { healthReason.delete(j); return true; }
      const printed = await supervise("launchctl", ["print", `${domain}/${labelOf(unit)}`]);
      const pid = Number(printed.stdout.match(/\n\s*pid = (\d+)/)?.[1]);
      if (!(pid > 1) || !printed.stdout.includes("state = running")) return failHealth(j, `launchd service ${labelOf(unit)} is not running`);
      if (!sh("/bin/ps", ["-p", String(pid), "-o", "command="]).stdout.includes(j.to.dist)) return failHealth(j, `service process ${pid} is not running ${j.to.version}`);
      const port = readFileSync(unit, "utf8").match(/<string>--port<\/string>\s*<string>(\d+)<\/string>/)?.[1];
      if (port) {
        const answered = await fetch(`http://127.0.0.1:${port}/login`, { redirect: "manual", signal: AbortSignal.timeout(5000) }).catch(() => null);
        if (answered === null || answered.status >= 500) return failHealth(j, `console did not answer http://127.0.0.1:${port}/login`);
      }
      const adoption = workerAdoptionCheck(j);
      if (!adoption.ok) return failHealth(j, adoption.why);
      healthReason.delete(j);
      return true;
    },
  };
}

/** npm's own Sigstore verifier. Found from npm itself (the `npm` on PATH, then the one beside node), never only from
 * `npm root --global`: with a custom global prefix (npm's advice for permission errors) that folder holds the global
 * packages, not npm. */
export function findSigstoreVerifier(o: { path: string; execPath: string; npmRoot: () => string | null }): string | null {
  const npmPackage = (start: string): string | null => {
    for (let dir = dirname(start); dir !== dirname(dir); dir = dirname(dir)) {
      try { if ((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name === "npm") return dir; } catch { /* not the package folder yet */ }
    }
    return null;
  };
  const candidates: (() => string | null)[] = [
    ...o.path.split(":").filter(dir => isAbsolute(dir)).map(dir => () => { try { return npmPackage(realpathSync(join(dir, "npm"))); } catch { return null; } }),
    () => join(dirname(o.execPath), "..", "lib", "node_modules", "npm"),
    () => { const root = o.npmRoot(); return root && isAbsolute(root) ? join(root, "npm") : null; },
  ];
  for (const candidate of candidates) {
    const npm = candidate();
    const verifier = npm ? join(npm, "node_modules", "sigstore") : null;
    if (verifier && existsSync(join(verifier, "package.json"))) return resolve(verifier);
  }
  return null;
}

const jobUnit = (home: string) => join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`);

/** The console starts the updater for one prepared journal as its own one-off
 * launchd job, so the service it restarts is not its parent. The job resumes
 * that id only; it does not run at login (no RunAtLoad: launchd starts it
 * with a kickstart) and removes its definition when it finishes. Elsewhere it
 * is a detached process. */
/** Where npm puts global commands (`npm prefix --global`/bin), or null when npm does not say. Asked without blocking:
 * the console's request handler starts the job. */
async function npmPrefixBin(run: SupervisorRunner): Promise<string | null> {
  const answered = await run("npm", ["prefix", "--global", "--no-color"], { timeoutMs: 30_000 }).catch(() => null);
  const prefix = answered?.code === 0 ? answered.stdout.trim() : "";
  return isAbsolute(prefix) ? join(prefix, "bin") : null;
}

export async function launchRuntimeUpdate(args: { databaseFile: string; id: string; dist?: string }, seams: { home?: string; run?: SupervisorRunner; platform?: NodeJS.Platform; npmBin?: () => Promise<string | null>; now?: () => Date } = {}): Promise<void> {
  const dist = args.dist ?? dirname(fileURLToPath(import.meta.url));
  const command = [process.execPath, join(dist, "bin.js"), "update", "--resume", "--id", args.id, "--db", args.databaseFile];
  const stateDir = dirname(args.databaseFile);
  // Pending until launchd starts the job and it holds the lock: nothing releases the update meanwhile.
  const saved = readRuntimeUpdate(stateDir);
  if (saved?.id === args.id && !runtimeUpdateTerminal(saved.phase)) markStarting(saved, "launched", (seams.now ?? (() => new Date()))());
  const log = join(stateDir, "toolroll-update.log");
  if ((seams.platform ?? process.platform) === "darwin") {
    const home = seams.home ?? homedir();
    const run = seams.run ?? (await import("./exec.js")).run;
    // Everywhere a toolroll command is usually linked: the job switches every one it finds on this PATH.
    const npmBin = await (seams.npmBin ?? (() => npmPrefixBin(run)))();
    const pathEnv = [...new Set([dirname(process.execPath), ...(npmBin ? [npmBin] : []), join(home, ".local", "bin"), join(home, "bin"), join(home, "Library", "pnpm"), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
    const unit = launchdPlist({ label: UPDATE_JOB_LABEL, command, workingDirectory: stateDir, logPath: log, pathEnv, keepAlive: false, runAtLoad: false });
    const started = await installLaunchdService({ platform: "darwin", label: UPDATE_JOB_LABEL, bin: process.execPath, entry: join(dist, "bin.js"), logPath: log, unitPath: jobUnit(home), unitContent: unit }, run);
    if (!started.ok) throw Error(started.message);
    return;
  }
  const { spawn } = await import("node:child_process");
  const out = openSync(log, "a", 0o600);
  spawn(command[0]!, command.slice(1), { detached: true, stdio: ["ignore", out, out], cwd: stateDir, env: withoutLeadTokenEnv(process.env) }).unref();
}

/** The job's last act: its definition goes, so nothing can start it again. Only the definition for this id. */
export function retireUpdateJob(id: string, home = homedir()): void {
  const unit = jobUnit(home);
  try { if (readFileSync(unit, "utf8").includes(`<string>${id}</string>`)) rmSync(unit, { force: true }); } catch { /* none */ }
}

type SeenRunHost = { runId: number; pid: number; started: string };
const hostIdentityKey = (rec: SeenRunHost): string => `${rec.runId}:${rec.pid}:${rec.started}`;

/** Whether `inspected` names the exact same host PID and start identity as `rec`. */
/** Persist every seen run-host identity into the update journal so a vanishing or replaced pointer cannot bypass death proof across refusals or `update --resume`. */
function rememberSwitchRunHosts(j: RuntimeUpdateJournal, hosts: Iterable<SeenRunHost>, now: Date): SeenRunHost[] {
  const map = new Map<string, SeenRunHost>();
  for (const existing of j.switchRunHosts ?? []) {
    map.set(hostIdentityKey(existing), { runId: existing.runId, pid: existing.pid, started: existing.started });
  }
  const before = map.size;
  for (const host of hosts) {
    const key = hostIdentityKey(host);
    if (!map.has(key)) {
      map.set(key, { runId: host.runId, pid: host.pid, started: host.started });
    }
  }
  const list = [...map.values()];
  if (list.length > before) {
    j.switchRunHosts = list;
    save(j, null, j.detail, now);
  }
  return list;
}

/** Resolve each recorded launch through verified stop, custody replay, and a single atomic hand-back transaction. */
async function stopLiveRunHostsForSwitch(
  j: RuntimeUpdateJournal,
  system: UpdateSystem,
  reason: string,
  mode: "all" | "engine-only" = "all",
): Promise<void> {
  const probe = system.hostProbe ?? realProcessProbe;
  const hostProcessProvenGone = (rec: SeenRunHost): boolean => processGone({ pid: rec.pid, started: rec.started }, probe);
  const sameHostIdentity = (rec: SeenRunHost, inspected: Exclude<InspectedRunHost, { status: "no-host" | "storage-error" }>): boolean =>
    inspected.record.pid === rec.pid && inspected.record.started === rec.started;

  const resolveCensusDb = (): string => {
    if (existsSync(j.databaseFile)) {
      try {
        const probeDb = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
        try {
          probeDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
          return j.databaseFile;
        } finally { probeDb.close(); }
      } catch {
        // Fall through to verified pre-switch rollback backup only when eligible (behind activation gate before restore).
      }
    }
    if (j.phase === "rolling-back") {
      const verifiedBackup = verifyCorruptDbSafeForRollback(j);
      if (verifiedBackup !== null && j.backupPath) return j.backupPath;
    }
    return j.databaseFile;
  };
  const censusDb = resolveCensusDb();

  const filterForMode = (records: readonly RunHostRecord[]): RunHostRecord[] => {
    if (mode === "all" || records.length === 0) return [...records];
    if (!existsSync(censusDb)) {
      throw new Refusal("Database is missing while checking engine-supervised agents before switch.");
    }
    const db = new (sqlite().DatabaseSync)(censusDb, { readOnly: true });
    try {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => String(r["name"])));
      const hasHousekeeping = tables.has("housekeeping_cursor");
      const hasServiceCursor = tables.has("service_cursor");
      return records.filter(rec => {
        const bound = hasHousekeeping && db.prepare("SELECT 1 FROM housekeeping_cursor WHERE key=?").get(`run_launch:${rec.runId}`) !== undefined;
        const reserved = hasServiceCursor && Number(db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`host-reserved:${rec.runId}`)?.value ?? 0) !== 0;
        return bound || reserved;
      });
    } finally { db.close(); }
  };

  const census = scanRunHosts(j.stateDir, { databaseFile: censusDb });
  if (census.status !== "ok") {
    throw new Refusal(`Could not check live running agents before switch (${census.reason}). Nothing was stopped or changed.`);
  }
  const initialRecords = filterForMode(census.records);
  const persisted = rememberSwitchRunHosts(j, initialRecords, system.now());
  if (initialRecords.length === 0 && persisted.length === 0) return;

  const liveByKey = new Map<string, RunHostRecord>();
  const waitExitByKey = new Map<string, RunHostRecord>();
  const verifiedRecordsByRun = new Map<number, RunHostRecord>();
  for (const rec of persisted) {
    const inspected = inspectRunHost(j.stateDir, rec.runId, probe, j.databaseFile);
    if (inspected.status === "storage-error") {
      throw new Refusal(`Could not inspect running agent #${rec.runId} before switch (${inspected.reason}). Nothing was stopped or changed.`);
    }
    if (inspected.status !== "no-host") {
      rememberSwitchRunHosts(j, [inspected.record], system.now());
    }
    if (inspected.status === "unsupported-version") {
      if (inspected.hostGone !== true) {
        throw new Refusal(`Running agent #${rec.runId} uses an unsupported host protocol and is still active (${inspected.message}). Wait for it to exit before switching.`);
      }
      if (!sameHostIdentity(rec, inspected) && !hostProcessProvenGone(rec)) {
        throw new Refusal(`Running agent #${rec.runId} pointer changed while original host pid ${rec.pid} is not proven stopped. Nothing was stopped or changed.`);
      }
    } else if (inspected.status === "crashed") {
      throw new Refusal(`Running agent #${rec.runId} crashed without an exit record (${inspected.reason}); let the adopting worker replay and retire it before switching.`);
    } else if (inspected.status === "no-host") {
      if (!hostProcessProvenGone(rec)) {
        throw new Refusal(`Running agent #${rec.runId} pointer disappeared while host pid ${rec.pid} is not proven stopped. Nothing was stopped or changed.`);
      }
    } else if (inspected.status === "exited") {
      if (!sameHostIdentity(rec, inspected) && !hostProcessProvenGone(rec)) {
        throw new Refusal(`Running agent #${rec.runId} pointer changed while original host pid ${rec.pid} is not proven stopped. Nothing was stopped or changed.`);
      }
      if (!hostProcessProvenGone(inspected.record)) {
        waitExitByKey.set(hostIdentityKey(inspected.record), inspected.record);
      }
      verifiedRecordsByRun.set(rec.runId, inspected.record);
    } else if (inspected.status === "alive") {
      if (!sameHostIdentity(rec, inspected) && !hostProcessProvenGone(rec)) {
        throw new Refusal(`Running agent #${rec.runId} pointer changed while original host pid ${rec.pid} is not proven stopped. Nothing was stopped or changed.`);
      }
      liveByKey.set(hostIdentityKey(inspected.record), inspected.record);
      waitExitByKey.set(hostIdentityKey(inspected.record), inspected.record);
      verifiedRecordsByRun.set(rec.runId, inspected.record);
    }
  }

  const live = [...liveByKey.values()];
  const toWait = [...waitExitByKey.values()];
  const stopWritten = new Set<string>();
  for (const rec of live) {
    if (writeRunHostStopBound(j.stateDir, rec, reason, "safe-point")) {
      stopWritten.add(hostIdentityKey(rec));
    }
  }
  const deadline = system.now().getTime() + (system.hostStopTimeoutMs ?? 15_000);
  while (toWait.length > 0 && system.now().getTime() < deadline) {
    const remaining = toWait.filter(rec => {
      const inspected = inspectRunHost(j.stateDir, rec.runId, probe, j.databaseFile);
      if (inspected.status !== "no-host" && inspected.status !== "storage-error") {
        rememberSwitchRunHosts(j, [inspected.record], system.now());
      }
      if (inspected.status === "no-host") return !hostProcessProvenGone(rec);
      if (inspected.status === "storage-error") return true;
      if (inspected.status === "alive") {
        const inspectedKey = hostIdentityKey(inspected.record);
        if (!stopWritten.has(inspectedKey) && writeRunHostStopBound(j.stateDir, inspected.record, reason, "safe-point")) {
          stopWritten.add(inspectedKey);
        }
        return true;
      }
      if (inspected.status === "unsupported-version" && inspected.hostGone !== true) return true;
      if (inspected.status === "exited") {
        if (!hostProcessProvenGone(inspected.record)) return true;
        if (!sameHostIdentity(rec, inspected)) return !hostProcessProvenGone(rec);
        return false;
      }
      if (!sameHostIdentity(rec, inspected)) return !hostProcessProvenGone(rec);
      return false;
    });
    if (remaining.length === 0) break;
    await system.sleep(100);
  }

  const finalCensus = scanRunHosts(j.stateDir, { databaseFile: censusDb });
  if (finalCensus.status !== "ok") {
    throw new Refusal(`Could not confirm stopped running agents before switch (${finalCensus.reason}). Preserving claims and pointers; retry once they exit.`);
  }
  const finalPersisted = rememberSwitchRunHosts(j, filterForMode(finalCensus.records), system.now());
  const blockers: string[] = [];
  const allRunIds = new Set<number>();
  const exitedToReplay: RunHostRecord[] = [];
  for (const rec of finalPersisted) {
    allRunIds.add(rec.runId);
    const finalInspected = inspectRunHost(j.stateDir, rec.runId, probe, j.databaseFile);
    if (finalInspected.status !== "no-host" && finalInspected.status !== "storage-error") {
      // Journal any replacement host identity observed during the final inspection before any refusal.
      rememberSwitchRunHosts(j, [finalInspected.record], system.now());
    }
    if (finalInspected.status === "alive") {
      blockers.push(`run #${rec.runId} (pid ${finalInspected.record.pid} still running)`);
      if (!sameHostIdentity(rec, finalInspected) && !hostProcessProvenGone(rec)) {
        blockers.push(`run #${rec.runId} (original host pid ${rec.pid} is not proven stopped)`);
      }
    } else if (finalInspected.status === "storage-error") {
      blockers.push(`run #${rec.runId} (storage error: ${finalInspected.reason})`);
    } else if (finalInspected.status === "crashed") {
      blockers.push(`run #${rec.runId} (crashed without exit.json: ${finalInspected.reason})`);
    } else if (finalInspected.status === "unsupported-version") {
      if (finalInspected.hostGone !== true) {
        blockers.push(`run #${rec.runId} (unsupported protocol still active: ${finalInspected.message})`);
      }
      if (!sameHostIdentity(rec, finalInspected) && !hostProcessProvenGone(rec)) {
        blockers.push(`run #${rec.runId} (original host pid ${rec.pid} is not proven stopped)`);
      }
    } else if (finalInspected.status === "no-host") {
      if (!hostProcessProvenGone(rec)) {
        blockers.push(`run #${rec.runId} (pointer disappeared while host pid ${rec.pid} is not proven stopped)`);
      }
    } else if (finalInspected.status === "exited") {
      if (!sameHostIdentity(rec, finalInspected) && !hostProcessProvenGone(rec)) {
        blockers.push(`run #${rec.runId} (original host pid ${rec.pid} is not proven stopped)`);
      } else if (!hostProcessProvenGone(finalInspected.record)) {
        blockers.push(`run #${rec.runId} (exited host pid ${finalInspected.record.pid} is not proven stopped)`);
      } else {
        verifiedRecordsByRun.set(rec.runId, finalInspected.record);
        exitedToReplay.push(finalInspected.record);
      }
    }
  }
  if (blockers.length > 0) {
    throw new Refusal(`Live running agent(s) did not stop before switching: ${blockers.join("; ")}. Preserving their claims and pointers; retry once they exit.`);
  }
  if (!existsSync(j.databaseFile)) {
    throw new Refusal("Database is missing while live run hosts still require hand-back. Preserving host records; restore the database and retry.");
  }

  const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: false });
  try {
    db.exec("PRAGMA busy_timeout=500");
    const store = new Store(db);
    // Replay and seal any Slice 2 bound exited hosts through the normal custody reducer before atomic hand-back.
    for (const record of exitedToReplay) {
      const hasBound = db.prepare("SELECT 1 FROM housekeeping_cursor WHERE key=?").get(`run_launch:${record.runId}`) !== undefined
        || store.serviceCursor(`host-reserved:${record.runId}`) !== 0;
      const digest = custodyIdentityKey(record);
      if (hasBound && !store.serviceCursor(`host-sealed:${record.runId}:${digest}`)) {
        const result = await superviseRunHost(j.stateDir, record, {
          ...runHostCustodyCallbacks(store, record.runId, system.now, record),
          databaseFile: j.databaseFile,
          alreadyRegistered: true,
          deadlineMs: system.hostStopTimeoutMs ?? 15_000,
        });
        if (result.kind !== "exited") throw new Refusal(`Run #${record.runId} has no verified terminal record.`);
      }
    }
    store.transact(() => {
      for (const runId of allRunIds) {
        const run = store.getRun(runId);
        if (run === null || run.outcome !== null) continue;
        if (hostedLeaseHeld(store, run.leaseId, system.now())) {
          throw new Refusal(`Run #${runId} remains held: unresolved host custody`);
        }
        const problem = runOccupancyProblem(store, runId, system.now());
        if (problem) throw new Refusal(`Run #${runId} remains held: ${problem}`);
        handBackRunForSwitch(store, runId, reason, system.now());
      }
    });
    for (const [runId, record] of verifiedRecordsByRun) {
      if (store.getRun(runId)?.outcome !== null && hostProcessProvenGone(record)) {
        removeVerifiedRunHostRecord(j.stateDir, record);
      }
    }
    if (j.custody && j.custody.length > 0) {
      const settledIds = new Set<number>();
      for (const runId of allRunIds) {
        const run = store.getRun(runId);
        if (run !== null && run.outcome !== null && !hostedLeaseHeld(store, run.leaseId, system.now())
            && runOccupancyProblem(store, runId, system.now()) === null) {
          settledIds.add(runId);
        }
      }
      if (settledIds.size > 0) {
        j.custody = j.custody.filter(o => !settledIds.has(o.runId));
      }
    }
  } finally { db.close(); }
  if (j.switchRunHosts !== undefined || j.custody !== undefined) {
    delete j.switchRunHosts;
    save(j, null, j.detail, system.now());
  }
}

/** Strictly parse `runner-deferred-repos:<name>` for update health: absent or valid older-incarnation records return
 * `[]`, while malformed JSON or invalid shapes fail closed instead of hiding open deferred runs. */
function readRunnerDeferredReposStrict(
  db: DatabaseSync,
  name: string,
  registeredAt: string,
): { ok: true; repos: string[] } | { ok: false } {
  const row = db.prepare("SELECT value FROM installation_fact WHERE key = ?").get(`runner-deferred-repos:${name}`) as { value?: unknown } | undefined;
  if (row === undefined) return { ok: true, repos: [] };
  if (typeof row.value !== "string") return { ok: false };
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
    const obj = parsed as Record<string, unknown>;
    if (typeof obj["registeredAt"] !== "string" || obj["registeredAt"] === "") return { ok: false };
    if (!Array.isArray(obj["repos"]) || obj["repos"].some(one => typeof one !== "string" || one === "")) return { ok: false };
    if (obj["registeredAt"] !== registeredAt) return { ok: true, repos: [] };
    return { ok: true, repos: [...(obj["repos"] as string[])] };
  } catch {
    return { ok: false };
  }
}

/** Verify the new worker wrote a recent heartbeat and completed startup adoption (when the target supports adoption and
 * a worker runner is registered), with marker, heartbeat, registration, boot, custody receipts, claims, and managed
 * repos all bound to the same worker incarnation. Console-only installs with no runner return ok immediately. */
function workerAdoptionCheck(j: RuntimeUpdateJournal, currentIncarnation = false): { ok: true; adoptionSinceMs?: number } | { ok: false; why: string } {
  const adopts = distSupportsAdopt(j.to.dist);
  const checksReceipts = distSupportsCustodyReceipts(j.to.dist);
  if (!currentIncarnation && !adopts && !j.custody?.length) return { ok: true };
  // Counted only after stopServices returned: the old worker's last heartbeat (or adoption record) never passes.
  const since = j.timing?.stoppedAt ?? j.timing?.stopStartedAt ?? j.startedAt;
  const sinceMs = Date.parse(since);
  let hasRunner = false;
  const marker = readWorkerAdoptionMarker(j.stateDir);
  let repos: string[] = [];
  let adoptionSinceMs = sinceMs;
  try {
    const db = new (sqlite().DatabaseSync)(j.databaseFile, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1000");
      const rows = db.prepare("SELECT name, heartbeat_at, repos, registered_at FROM runner WHERE retired_at IS NULL").all() as { name: string; heartbeat_at: string; repos: string; registered_at: string }[];
      hasRunner = rows.length > 0;
      const own = marker === null ? undefined : rows.find(r => r.name === marker.runner);
      let ownRegisteredMs = Number.NaN;
      if (hasRunner && (currentIncarnation || adopts)) {
        if (Number.isFinite(sinceMs) && !rows.some(r => Date.parse(String(r.heartbeat_at)) > sinceMs)) {
          return { ok: false, why: currentIncarnation ? "worker heartbeat is stale" : "worker has not recorded a fresh heartbeat yet" };
        }
        if (marker === null || marker.version !== j.to.version || marker.boot === "") {
          return { ok: false, why: `worker has not written startup adoption marker for ${j.to.version} yet` };
        }
        ownRegisteredMs = own === undefined ? Number.NaN : Date.parse(String(own.registered_at));
        if (own === undefined || !Number.isFinite(ownRegisteredMs)) {
          return { ok: false, why: "worker adoption marker does not match the current registration" };
        }
        if (marker.registeredAt !== undefined && marker.registeredAt !== own.registered_at) {
          return { ok: false, why: "worker adoption marker does not match the current registration" };
        }
        const ownHeartbeatMs = Date.parse(String(own.heartbeat_at));
        if (!Number.isFinite(ownHeartbeatMs)
            || (Number.isFinite(sinceMs) && !(ownHeartbeatMs > sinceMs))
            || ownHeartbeatMs < ownRegisteredMs) {
          return { ok: false, why: currentIncarnation ? "worker heartbeat is stale" : "worker has not recorded a fresh heartbeat yet" };
        }
        // Bind marker, custody receipts, and repo adoption entries to this exact registration incarnation:
        // a stale marker from an earlier incarnation can never combine with a newer registration's heartbeat.
        adoptionSinceMs = currentIncarnation
          ? ownRegisteredMs - 1
          : (Number.isFinite(sinceMs) ? Math.max(sinceMs, ownRegisteredMs - 1) : ownRegisteredMs - 1);
        const markerAtMs = Date.parse(marker.at);
        if (!Number.isFinite(markerAtMs) || (Number.isFinite(adoptionSinceMs) && !(markerAtMs > adoptionSinceMs))) {
          return { ok: false, why: `worker has not written a fresh startup adoption marker for ${j.to.version} yet` };
        }
      }
      if (j.custody?.length) verifyCustodyDatabase(j, j.databaseFile);
      const verifyLiveClaimOwner = (runId: number, lease: string, runnerName: string): string | null => {
        const claim = db.prepare(`SELECT runner, released_at, heartbeat_at, task_ref, lease_generation
          FROM claim WHERE lease_id = ?`).get(lease) as {
            runner: string; released_at: string | null; heartbeat_at: string; task_ref: number; lease_generation: number;
          } | undefined;
        if (claim !== undefined) {
          if (claim.released_at !== null) return `claim for carried run #${runId} was released`;
          const newer = db.prepare("SELECT 1 FROM claim WHERE task_ref = ? AND lease_generation > ? LIMIT 1")
            .get(claim.task_ref, claim.lease_generation);
          if (newer !== undefined) return `claim for carried run #${runId} was superseded`;
          if (claim.runner !== runnerName) return `worker ${runnerName} does not own claim for carried run #${runId}`;
          const claimHeartbeatMs = Date.parse(String(claim.heartbeat_at));
          if (!Number.isFinite(claimHeartbeatMs)
              || (Number.isFinite(sinceMs) && !(claimHeartbeatMs > sinceMs))
              || (Number.isFinite(ownRegisteredMs) && !(claimHeartbeatMs >= ownRegisteredMs))) {
            return `worker has not rebound claim heartbeat for carried run #${runId} yet`;
          }
          return null;
        }
        const runRow = db.prepare("SELECT runner FROM run WHERE id = ? AND outcome IS NULL").get(runId) as { runner: string } | undefined;
        if (!runRow || runRow.runner !== runnerName) {
          return `worker ${runnerName} does not own carried run #${runId}`;
        }
        return null;
      };
      for (const o of j.custody ?? []) {
        const run = db.prepare("SELECT r.outcome, r.runner, tr.repo FROM run r LEFT JOIN task_ref tr ON tr.id = r.task_ref WHERE r.id=? AND r.lease_id=?")
          .get(o.runId, o.lease) as { outcome: string | null; runner: string; repo: string | null } | undefined;
        if (o.legacy === true) {
          if (run && run.outcome !== null) continue;
        } else {
          const sealed = db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`host-sealed:${o.runId}:${o.launch}`);
          const released = db.prepare("SELECT value FROM service_cursor WHERE key=?").get(`host-quiescent:${o.runId}`);
          if (run && run.outcome !== null && Number(sealed?.value) > 0 && released?.value === 1) continue;
        }
        if (!adopts) return { ok: false, why: `run #${o.runId} has not settled for a non-adopting runtime` };
        if (!run) return { ok: false, why: `carried run #${o.runId} is missing from the restored database` };
        if (!marker || marker.version !== j.to.version || marker.boot === "" || own === undefined) {
          return { ok: false, why: `worker has not written a fresh startup adoption marker for ${j.to.version} yet` };
        }
        if (!checksReceipts) {
          if (o.legacy !== true) {
            return { ok: false, why: `engine-supervised run #${o.runId} cannot transfer to a runtime without engine supervision` };
          }
          if (Number.isFinite(adoptionSinceMs) && !(Date.parse(marker.at) > adoptionSinceMs)) {
            return { ok: false, why: `worker has not written a fresh startup adoption marker for ${j.to.version} yet` };
          }
          if (run.runner !== marker.runner) {
            return { ok: false, why: `worker ${marker.runner} does not own carried run #${o.runId}` };
          }
          if (run.repo !== null) {
            const repoEntry = marker.repos[run.repo];
            if (!repoEntry || (Number.isFinite(adoptionSinceMs) && !(Date.parse(repoEntry.at) > adoptionSinceMs))) {
              return { ok: false, why: `worker has not finished startup adoption for repository ${run.repo}` };
            }
          }
          const claimProblem = verifyLiveClaimOwner(o.runId, o.lease, marker.runner);
          if (claimProblem !== null) return { ok: false, why: claimProblem };
          continue;
        }
        const receipt = db.prepare("SELECT value,updated_at FROM housekeeping_cursor WHERE key=?").get(`host-accepted:${j.id}:${o.launch}`);
        if (!receipt || !(Date.parse(String(receipt.updated_at)) > adoptionSinceMs)) {
          return { ok: false, why: `worker has not accepted carried run #${o.runId} yet` };
        }
        let accepted: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(String(receipt.value));
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) accepted = parsed as Record<string, unknown>;
        } catch {
          accepted = null;
        }
        if (accepted === null || accepted["version"] !== j.to.version || accepted["lease"] !== o.lease || accepted["boot"] !== marker.boot
            || accepted["runner"] !== marker.runner) {
          return { ok: false, why: `worker acceptance receipt for run #${o.runId} does not match the restored runtime` };
        }
        if (accepted["claimed"] !== true) {
          return { ok: false, why: `worker has not acquired the claim for carried run #${o.runId} yet` };
        }
        if (o.legacy === true && accepted["supervised"] !== true) {
          return { ok: false, why: `worker has not started active supervision for carried legacy run #${o.runId} yet` };
        }
        const claimProblem = verifyLiveClaimOwner(o.runId, o.lease, marker.runner);
        if (claimProblem !== null) return { ok: false, why: claimProblem };
      }
      if (!currentIncarnation && !adopts) return { ok: true };
      // Every repo the adopting worker manages (verified or deferred for adoption) that has open runs to carry over
      // must have finished its adoption, not just the first one done. A repo with nothing open has nothing to adopt,
      // and need not have started yet.
      let bound: string[] = [];
      let deferred: string[] = [];
      if (hasRunner) {
        if (!own) return { ok: false, why: "adopting worker runner is not registered" };
        try {
          const list: unknown = JSON.parse(String(own.repos ?? "[]"));
          if (!Array.isArray(list) || list.some(one => typeof one !== "string" || one === "")) {
            return { ok: false, why: "worker repository list could not be read" };
          }
          bound = list;
        } catch {
          return { ok: false, why: "worker repository list could not be read" };
        }
        const deferredResult = readRunnerDeferredReposStrict(db, own.name, own.registered_at);
        if (!deferredResult.ok) {
          return { ok: false, why: "worker deferred repository list could not be read" };
        }
        deferred = deferredResult.repos;
      }
      const managed = [...new Set([...bound, ...deferred])];
      const open = new Set(db.prepare("SELECT DISTINCT tr.repo repo FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.outcome IS NULL AND tr.repo IS NOT NULL").all().map(row => String(row["repo"])));
      repos = managed.filter(repo => open.has(repo));
    } finally { db.close(); }
  } catch { return { ok: false, why: "database could not be read while checking worker heartbeat" }; }
  if (!hasRunner) return { ok: true };
  if (marker === null || marker.version !== j.to.version || marker.boot === "") {
    return { ok: false, why: `worker has not written startup adoption marker for ${j.to.version} yet` };
  }
  return adoptionCoversRepos(marker, repos, adoptionSinceMs)
    ? { ok: true, adoptionSinceMs }
    : { ok: false, why: `worker startup adoption has not finished for all repositories with open runs` };
}

export function workerAdoptedIfApplicable(j: RuntimeUpdateJournal): boolean {
  return workerAdoptionCheck(j).ok;
}

// ---- the laptop service under systemd (easy-start D) --------------------------------------------------------------

/**
 * The parts of the update's machine that differ for toolroll-up.service, the laptop service on Linux: finding the
 * unit, which processes it runs, stopping it and proving its controller exited through the controller's own signed
 * process record (by start identity, never a pid alone), starting it again, and the health check (the unit active,
 * running the new runtime, and its console proved live at the new version). Every outside effect is `supervise`
 * (systemctl), `sh` (ps) or a seam, so a test scripts all of it.
 */
function systemdLaptopService(home: string, sh: Exec, supervise: SupervisorRunner, seams: MachineSeams): Partial<UpdateSystem> {
  const unitPath = join(home, ".config", "systemd", "user", `${LAPTOP_LABEL_LINUX}.service`);
  const name = `${LAPTOP_LABEL_LINUX}.service`;
  const probe = seams.probe ?? realProcessProbe;
  const host = seams.host ?? hostname();
  const mainPid = async (): Promise<number | null> => {
    const shown = await supervise("systemctl", ["--user", "show", "--property=MainPID", name]);
    const pid = Number(/MainPID=(\d+)/.exec(shown.stdout)?.[1] ?? 0);
    return shown.code === 0 && pid > 1 ? pid : null;
  };
  const active = async (): Promise<boolean> => (await supervise("systemctl", ["--user", "is-active", name])).stdout.trim() === "active";
  /** The processes the controller's signed record names, when that record is authentic for its registration and its
   * `up` is the unit's main process by start identity. Null: no such proof (the stop then waits on the pid alone). */
  const recorded = (unit: string, pid: number): RunnerProcess[] | null => {
    const db = unitFlag(readFileSync(unit, "utf8"), "linux", "--db");
    if (db === null || !isAbsolute(db)) return null;
    let names: string[];
    const folder = join(dirname(db), RUNNER_PROCESS_DIR);
    try { names = readdirSync(folder).filter(one => one.endsWith(".json")); } catch { return null; }
    for (const file of names) {
      const record = readRunnerProcessRecord(join(folder, file));
      const up = record?.processes.find(one => one.role === "up" && one.pid === pid);
      if (record === null || up === undefined) continue;
      const verified = verifyRunnerRecord(db, record.runner, host);
      if (!verified.stands || probe.start(pid) !== up.started) continue;
      return verified.record.processes;
    }
    return null;
  };
  return {
    serviceUnit: from => { try { return readFileSync(unitPath, "utf8").includes(from.dist) ? unitPath : null; } catch { return null; } },
    // `daemon install` watches keep launchd's road; on Linux the update switches only the laptop service.
    watchUnits: () => [],
    serviceLoaded: async () => active(),
    servicePids: async (_unit, keep) => {
      const pid = await mainPid();
      if (pid === null) return [];
      return serviceTreePids(pid, supervise, keep);
    },
    stopService: async unit => {
      const pid = await mainPid();
      const processes = pid === null ? null : recorded(unit, pid);
      // A unit installed before quick update has no KillMode=process, so systemd would kill every process in the
      // service's cgroup, the detached run hosts being handed over included. Add it as a drop-in and reload first.
      try {
        if (!readFileSync(unitPath, "utf8").includes("KillMode=process")) {
          const dropIn = `${unitPath}.d`;
          mkdirSync(dropIn, { recursive: true, mode: 0o700 });
          writeFileSync(join(dropIn, "toolroll-kill-mode.conf"), "[Service]\nKillMode=process\n", { mode: 0o600 });
          const reload = await supervise("systemctl", ["--user", "daemon-reload"]);
          if (reload.code !== 0) throw Error(`systemctl daemon-reload failed: ${(reload.stderr || `exit ${reload.code}`).trim()}`);
        }
      } catch (error) { throw Error(`Toolroll couldn't keep running agents through the update (KillMode): ${error instanceof Error ? error.message : String(error)}. Nothing was replaced.`); }
      const stopped = await supervise("systemctl", ["--user", "stop", name]);
      if (stopped.code !== 0) throw Error(`systemctl could not stop ${LAPTOP_LABEL_LINUX}: ${(stopped.stderr || `exit ${stopped.code}`).trim().split("\n")[0]}. Nothing was replaced.`);
      if (processes === null) return;
      // The controller drains and exits; every process its record names must be proved gone before anything is replaced.
      for (let waited = 0; ; waited += 250) {
        const left = processes.filter(one => !processGone(one, probe));
        if (left.length === 0) return;
        if (waited >= UP_EXIT_MS) throw Error(`Toolroll's background service is still running (process ${left.map(one => one.pid).join(", ")}) after it was stopped. Nothing was replaced.`);
        await (seams.sleep ?? sleep)(250);
      }
    },
    restartService: async () => {
      // The switch rewrote the unit on disk: systemd reads it again before starting it.
      const reload = await supervise("systemctl", ["--user", "daemon-reload"]);
      if (reload.code !== 0) throw Error(`systemctl daemon-reload failed: ${(reload.stderr || `exit ${reload.code}`).trim()}`);
      const started = await supervise("systemctl", ["--user", "start", name]);
      if (started.code !== 0) throw Error(`systemctl could not start ${LAPTOP_LABEL_LINUX}: ${(started.stderr || `exit ${started.code}`).trim()}`);
    },
    healthy: async j => {
      const version = sh(process.execPath, [join(j.to.dist, "bin.js"), "--version"], { timeout: 30_000 });
      if (version.status !== 0 || version.stdout.trim() !== j.to.version) return false;
      for (const link of j.switched?.links ?? []) { try { if (realpathSync(link.path) !== realpathSync(join(j.to.dist, "bin.js"))) return false; } catch { return false; } }
      if (!j.switched?.unit?.path) return true;
      if (!(await active())) return false;
      const pid = await mainPid();
      if (pid === null || !sh("/bin/ps", ["-p", String(pid), "-o", "command="]).stdout.includes(j.to.dist)) return false;
      if (!(await (seams.consoleProof ?? liveConsoleAt)(j.databaseFile, j.to.version))) return false;
      return workerAdoptedIfApplicable(j);
    },
  };
}

/** The database's console is proved live (socket and HTTP) and says it is `version`. */
async function liveConsoleAt(databaseFile: string, version: string): Promise<boolean> {
  const { proveLiveConsole } = await import("./console-instance.js");
  const handle = new (sqlite().DatabaseSync)(databaseFile, { readOnly: true });
  try { return (await proveLiveConsole(databaseFile, { handle } as unknown as Parameters<typeof proveLiveConsole>[1], version)).ok; }
  catch { return false; }
  finally { handle.close(); }
}

export function newerThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map(v => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
}

// ---- appended helpers (keep top-level ordinals above stable for password-freshness.test.ts) ----------------

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Median stop-to-healthy restart time in seconds across recent completed updates, or DEFAULT_RESTART_SECONDS (60 s). */
export function estimateRestartSeconds(stateDir: string): number {
  const samples: number[] = [];
  const collect = (file: string) => {
    try {
      const read = readRuntimeUpdateJournal(JSON.parse(readFileSync(file, "utf8")));
      if (!read.ok || read.value.phase !== "complete") return;
      const ms = read.value.timing?.restartMs;
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms < 3600_000) {
        samples.push(Math.max(1, Math.round(ms / 1000)));
      }
    } catch { /* ignore */ }
  };
  const stagedRoot = join(stateDir, "staged-upgrades");
  if (existsSync(stagedRoot)) {
    try {
      for (const entry of readdirSync(stagedRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith("release-")) {
          collect(join(stagedRoot, entry.name, "update.json"));
        }
      }
    } catch { /* ignore */ }
  }
  collect(lastUpdateFile(stateDir));
  return samples.length > 0 ? Math.max(1, Math.round(medianOf(samples))) : DEFAULT_RESTART_SECONDS;
}

/** Count currently running open agents in `databaseFile` (for status display of how many agents will carry over). */
export function countOpenAgents(databaseFile: string): number {
  if (!existsSync(databaseFile)) return 0;
  try {
    const db = new (sqlite().DatabaseSync)(databaseFile, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1000");
      return Number(db.prepare("SELECT count(*) n FROM run WHERE outcome IS NULL").get()?.["n"] ?? 0);
    } finally { db.close(); }
  } catch { return 0; }
}

/** Live run hosts this update hands over (liveRunHostPids: proved by recorded identity) and every process under each:
 * what stopServices leaves running and never waits on. */
async function keptRunHostTrees(j: RuntimeUpdateJournal, system: UpdateSystem): Promise<Set<number>> {
  let census = scanRunHosts(j.stateDir, { databaseFile: j.databaseFile });
  if (census.status !== "ok" && j.phase === "rolling-back" && isCorruptDatabaseFile(j.databaseFile)) {
    const safe = verifyCorruptDbSafeForRollback(j);
    if (safe !== null) census = safe;
  }
  if (census.status !== "ok") {
    throw new Refusal(`Could not check live running agents before handoff (${census.reason}). Nothing was stopped or changed.`);
  }
  const kept = new Set<number>();
  for (const pid of census.livePids) {
    kept.add(pid);
    for (const one of await system.descendants?.(pid) ?? []) kept.add(one);
  }
  return kept;
}

/** After a restore: the previous runtime, started again, passes the same health check the update would have (its
 * version, its commands, its service, its console, and its worker adopting every live run after the failed worker
 * stopped). With no service here, the commands alone are checked. */
async function restoredRuntimeHealthy(j: RuntimeUpdateJournal, system: UpdateSystem, restarted: boolean): Promise<{ ok: true } | { ok: false; why: string | null }> {
  // Links put back to another runtime than `from` (the command's own, when the service ran another build) are checked
  // by their own restore, not against `from`.
  const backTo = realOr(join(j.from.dist, "bin.js"));
  const view: RuntimeUpdateJournal = {
    ...j, from: j.to, to: j.from,
    ...j.switched ? { switched: { ...j.switched, links: j.switched.links.filter(link => realOr(resolve(dirname(link.path), link.previous)) === backTo) } } : {},
    timing: { ...j.timing, stoppedAt: j.timing?.restoreStoppedAt ?? j.timing?.stoppedAt ?? null },
  };
  if (!restarted) return !j.custody?.length ? { ok: true } : workerAdoptionCheck(view);
  const deadline = system.now().getTime() + (system.healthTimeoutMs ?? 90_000);
  for (;;) {
    if (await system.healthy(view)) return { ok: true };
    if (system.now().getTime() >= deadline) return { ok: false, why: system.lastHealthFailure?.(view) ?? null };
    await system.sleep(1000);
  }
}

/** On commit: the run-host records of runs now closed (kept behind the activation gate) are removed. */
function pruneGatedRunHostRecords(j: RuntimeUpdateJournal): number {
  const db = new (sqlite().DatabaseSync)(j.databaseFile);
  try {
    db.exec("PRAGMA busy_timeout=1000");
    return pruneClosedRunHostRecords(j.stateDir, new Store(db), new Date());
  } finally { db.close(); }
}

/** Matches DEFAULT_LIVENESS_MS in runner.ts (four 15s heartbeats). */
const LIVE_WORKER_HEARTBEAT_MS = 60_000;

/** State-directory-wide lock serializing journal identity transitions (prepare, supersede, cancel, and drive claim).
 * Lock ordering invariant: always acquire `updateStateLock(stateDir)` BEFORE any stage `worker.sqlite` lock. */
function updateStateLock(stateDir: string): string {
  return join(resolve(stateDir), "toolroll-update.lock.sqlite");
}

function prepareRuntimeUpdateLocked(o: StartOptions, now: Date): RuntimeUpdateJournal | { refused: string; stale?: boolean } {
  let previous: RuntimeUpdateJournal | null;
  try {
    previous = readRuntimeUpdate(o.stateDir);
    if (o.expectedPriorId !== undefined && (previous?.id ?? null) !== o.expectedPriorId) {
      return { refused: "Update state changed since you confirmed. Nothing was started.", stale: true };
    }
    assertNoneActive(o.stateDir);
    keepCompletedUpdate(o.stateDir);
  } catch (error) {
    return { refused: (error as Error).message, ...(o.expectedPriorId !== undefined ? { stale: true } : {}) };
  }
  const at = o.when === "at" ? nextAt(o.at ?? "03:00", now).toISOString() : null;
  // `from` is what the service runs, never merely the command that asked: the command may already be the new release.
  const from = o.service ?? o.current;
  const j = newJournal("update", { stateDir: o.stateDir, databaseFile: o.databaseFile, from, to: { version: o.version, dist: "" }, when: o.when, at, actor: o.actor }, now);
  if (previous !== null && ["refused", "cancelled", "restored"].includes(previous.phase) && previous.switchRunHosts && previous.switchRunHosts.length > 0) {
    j.switchRunHosts = previous.switchRunHosts.map(h => ({ runId: h.runId, pid: h.pid, started: h.started }));
  }
  if (realOr(from.dist) !== realOr(o.current.dist)) j.command = o.current;
  if (o.node !== undefined) j.node = o.node;
  save(j, "scheduled", at ? `Scheduled for ${at}.` : o.when === "when-idle" ? "Waiting for running work to finish before starting. New work stays open." : "Starting update. Running agents will carry over.", now);
  if (at) ledger(j.databaseFile, now, j.actor, "toolroll update scheduled", "scheduled", `${j.from.version} → ${j.to.version} at ${at}`);
  return j;
}

/** Claim the stage lock for `j` while verifying under `updateStateLock` that `j.id` is still the active global journal.
 * Refuses stale resumes immediately so an older updater can never overwrite or restore over a replacement journal. */
function acquireDriveStageLock(j: RuntimeUpdateJournal): { ok: true; lock: DatabaseSync } | { ok: false; outcome: UpdateOutcome } {
  const stateLock = sqliteLock(updateStateLock(j.stateDir), 1000);
  if (!stateLock) {
    return { ok: false, outcome: { ok: false, phase: j.phase, message: "Another update operation is in progress. Try again.", journal: j } };
  }
  try {
    let saved: RuntimeUpdateJournal | null = null;
    try { saved = readRuntimeUpdate(j.stateDir); } catch { saved = null; }
    if (saved === null || saved.id !== j.id) {
      return { ok: false, outcome: { ok: false, phase: saved?.phase ?? j.phase, message: "A different update is now recorded. Nothing was changed.", journal: saved } };
    }
    if (runtimeUpdateTerminal(saved.phase)) {
      return { ok: false, outcome: { ok: saved.phase === "complete" || saved.phase === "cancelled", phase: saved.phase, message: saved.detail, journal: saved } };
    }
    const lock = sqliteLock(join(saved.stageDir, "worker.sqlite"), 1000);
    if (!lock) {
      return { ok: false, outcome: { ok: false, phase: saved.phase, message: `An updater is already working on the update to ${saved.to.version}.`, journal: saved } };
    }
    Object.assign(j, saved);
    return { ok: true, lock };
  } finally {
    stateLock.close();
  }
}

function sameExpectedJournal(
  held: RuntimeUpdateJournal | null,
  expected: { id: string; from: RuntimeRef; to: RuntimeRef },
): held is RuntimeUpdateJournal {
  return held !== null
    && held.id === expected.id
    && held.phase === "needs-attention"
    && held.from.version === expected.from.version
    && held.to.version === expected.to.version;
}

/** Backup/kept-aside path note appended to supersede and refusal messages. */
function savedBackupNote(j: RuntimeUpdateJournal): string {
  const paths = [...new Set([j.backupPath, j.keptAside].filter((one): one is string => Boolean(one)))];
  if (paths.length === 0) return "";
  return paths.length === 1 ? ` Backup kept at ${paths[0]}.` : ` Backups kept at ${paths.join(" and ")}.`;
}

/** Close a locked `needs-attention` journal using the existing 0.9.155-compatible terminal phase `"cancelled"`,
 * updating `from` to the proven running runtime, preserving `needs-attention` in `steps` (so both pruners keep its
 * backups until a person removes them), and lifting activation/handoff gates. */
function supersedeHeldJournal(
  held: RuntimeUpdateJournal,
  running: RuntimeRef,
  now: Date,
  options: { actor: string; supersededBy?: string },
): string {
  if (!held.steps.some(step => step.phase === "needs-attention")) {
    held.steps.push({ phase: "needs-attention", at: held.updatedAt });
  }
  held.from = running;
  delete held.activation;
  delete held.handoff;
  const noun = held.kind === "rollback" ? "rollback" : "update";
  const backups = savedBackupNote(held);
  const detail = options.supersededBy !== undefined
    ? `Cleared stuck ${noun} to ${held.to.version} before updating to ${options.supersededBy} (running ${running.version}).${backups}`
    : `Cleared the stuck ${noun} to ${held.to.version} (still on ${running.version}).${backups}`;
  save(held, "cancelled", detail, now);
  const ledgerDetail = options.supersededBy !== undefined
    ? `${running.version} → ${held.to.version}: superseded by ${options.supersededBy}`
    : `${running.version} → ${held.to.version}: cleared by cancel`;
  try { ledger(held.databaseFile, now, options.actor, `toolroll ${noun} cancelled`, "cancelled", ledgerDetail); } catch { /* the journal still says what happened */ }
  return options.supersededBy !== undefined
    ? `Cleared the stuck ${noun} to ${held.to.version} (superseded by ${options.supersededBy}).${backups}`
    : `Cleared the stuck ${noun} to ${held.to.version}.${backups} Nothing was switched.`;
}

/** Prove that the live database is readable, a real service unit exists and runs an identified Toolroll version
 * (strictly older than `supersededBy` when superseding for a new update), the worker's heartbeat and startup adoption
 * marker are fresh (when a worker runner is registered), and the full update health check passes with no shortcuts. */
async function verifyLiveServiceForSupersede(
  held: RuntimeUpdateJournal,
  system: UpdateSystem,
  options: { current?: RuntimeRef; supersededBy?: string } = {},
): Promise<{ ok: true; running: RuntimeRef } | { ok: false; message: string }> {
  const noun = held.kind === "rollback" ? "rollback" : "update";
  const started = system.now();
  if (!existsSync(held.databaseFile) || lstatSync(held.databaseFile).isSymbolicLink()) {
    return {
      ok: false,
      message: `The live database at ${held.databaseFile} is missing, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to restore it.${savedBackupNote(held)}`,
    };
  }
  try {
    const db = new (sqlite().DatabaseSync)(held.databaseFile, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=1000");
      const schema = readSchemaVersion(db);
      if (!schema.ok || schema.version === null) {
        return {
          ok: false,
          message: `The live database at ${held.databaseFile} could not be verified, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to restore it.${savedBackupNote(held)}`,
        };
      }
    } finally { db.close(); }
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `The live database at ${held.databaseFile} could not be read (${why}), so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to restore it.${savedBackupNote(held)}`,
    };
  }

  const base = options.current ?? held.from;
  let matched: RuntimeRef = base;
  let unit: string | null = null;
  try { unit = system.serviceUnit(base, held.databaseFile); } catch { unit = null; }
  if (unit === null && realOr(held.from.dist) !== realOr(base.dist)) {
    try { unit = system.serviceUnit(held.from, held.databaseFile); } catch { unit = null; }
    if (unit !== null) matched = held.from;
  }
  if (unit === null) {
    return {
      ok: false,
      message: `No Toolroll background service was found for this installation, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
    };
  }
  let unitText: string;
  try { unitText = readFileSync(unit, "utf8"); } catch {
    return {
      ok: false,
      message: `The background service definition at ${unit} could not be read, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
    };
  }
  const drift = serviceDrift(unit, matched);
  let running: RuntimeRef;
  if (drift !== null) {
    if (drift.service.version === null) {
      return {
        ok: false,
        message: `The background service at ${unit} runs an unidentified Toolroll build (${drift.service.dist}), so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
      };
    }
    running = { version: drift.service.version, dist: drift.service.dist };
  } else {
    if (!textNamesRuntime(unitText, matched.dist)) {
      return {
        ok: false,
        message: `The background service at ${unit} does not match ${matched.version}, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
      };
    }
    running = { version: runtimeVersionAt(matched.dist) ?? matched.version, dist: matched.dist };
  }

  if (options.supersededBy !== undefined) {
    if (!isNewer(options.supersededBy, running.version)) {
      return {
        ok: false,
        message: `The running Toolroll service (${running.version}) is not older than ${options.supersededBy}, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume or toolroll update --cancel.${savedBackupNote(held)}`,
      };
    }
    if (!isNewer(options.supersededBy, held.to.version) || (held.kind === "rollback" && !isNewer(options.supersededBy, held.from.version))) {
      return {
        ok: false,
        message: `An earlier ${noun} to ${held.to.version} needs attention (${held.detail}). Run toolroll update --resume to retry it, toolroll update --cancel to clear it, or update to a release newer than ${held.to.version}.`,
      };
    }
  }

  const backTo = realOr(join(running.dist, "bin.js"));
  const links = held.switched !== undefined
    ? held.switched.links.filter(link => realOr(resolve(dirname(link.path), link.previous)) === backTo)
    : system.commands(running).filter(path => realOr(path) === backTo).map(path => ({ path, previous: join(running.dist, "bin.js") }));
  const view: RuntimeUpdateJournal = {
    ...held,
    from: held.to,
    to: running,
    startedAt: held.startedAt,
    timing: { ...held.timing, stoppedAt: started.toISOString() },
    switched: {
      links,
      unit: { path: unit, saved: held.switched?.unit?.saved ?? "" },
      watches: held.switched?.watches ?? [],
      databaseRestored: held.switched?.databaseRestored ?? false,
    },
  };

  const deadline = started.getTime() + (system.healthTimeoutMs ?? 90_000);
  for (;;) {
    view.timing = { ...view.timing, stoppedAt: new Date(Math.max(started.getTime(), system.now().getTime() - LIVE_WORKER_HEARTBEAT_MS)).toISOString() };
    const adoption = workerAdoptionCheck(view, true);
    if (adoption.ok) {
      // The full platform check also verifies startup adoption. Give it the current registration's
      // boundary; the separate heartbeat proof above is strictly newer than this check's start.
      view.timing = { ...view.timing, stoppedAt: new Date(adoption.adoptionSinceMs ?? started.getTime()).toISOString() };
      break;
    }
    if (system.now().getTime() >= deadline) {
      return {
        ok: false,
        message: `The running Toolroll service (${running.version}) is not healthy (${adoption.why}), so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
      };
    }
    await system.sleep(1000);
  }

  let serviceOk = false;
  let checkError: string | null = null;
  try {
    serviceOk = await system.healthy(view);
    if (serviceOk) {
      const latest = workerAdoptionCheck({ ...view, timing: { ...view.timing, stoppedAt: new Date(Math.max(started.getTime(), system.now().getTime() - LIVE_WORKER_HEARTBEAT_MS)).toISOString() } }, true);
      if (!latest.ok) { serviceOk = false; checkError = latest.why; }
    }
    if (!serviceOk && checkError === null) checkError = system.lastHealthFailure?.(view) ?? null;
  } catch (error) {
    serviceOk = false;
    checkError = error instanceof Error ? error.message : String(error);
  }
  if (!serviceOk) {
    const why = checkError ? ` (${checkError})` : "";
    return {
      ok: false,
      message: `The running Toolroll service (${running.version}) is not healthy${why}, so the stuck ${noun} to ${held.to.version} was left open. Run toolroll update --resume to repair it.${savedBackupNote(held)}`,
    };
  }
  return { ok: true, running };
}

/** Atomically supersede `expected` (`needs-attention`) and save the replacement update journal under both
 * `updateStateLock(stateDir)` and the old stage's `worker.sqlite` lock so no stale resume or concurrent update can race. */
async function supersedeAndPrepareUpdate(
  o: StartOptions,
  system: UpdateSystem,
  expected: RuntimeUpdateJournal,
): Promise<{ ok: true; journal: RuntimeUpdateJournal } | { ok: false; outcome: UpdateOutcome }> {
  if (!/^\d+\.\d+\.\d+$/.test(o.version)) {
    return { ok: false, outcome: { ok: false, phase: "refused", message: `${o.version} is not a release version (x.y.z).`, journal: null } };
  }
  if (!o.allowDowngrade && !isNewer(o.version, o.current.version) && !(o.realign === true && o.version === o.current.version)) {
    return { ok: false, outcome: { ok: false, phase: "refused", message: `Toolroll ${o.version} is not newer than ${o.current.version}. To go back to an older release, run toolroll update --version ${o.version} --allow-downgrade.`, journal: null } };
  }
  if (!existsSync(o.databaseFile)) {
    return { ok: false, outcome: { ok: false, phase: "refused", message: `Toolroll isn't set up on this computer yet (there's no database at ${o.databaseFile}), so there's nothing to update. Nothing was changed. To get the newest command, run npm install -g toolroll@latest.`, journal: null } };
  }
  const stateLock = sqliteLock(updateStateLock(o.stateDir), 1000);
  if (!stateLock) {
    return { ok: false, outcome: { ok: false, phase: "refused", message: "Another update operation is in progress. Try again.", journal: expected } };
  }
  let stageLock: DatabaseSync | null = null;
  try {
    const held = readRuntimeUpdate(o.stateDir);
    if (!sameExpectedJournal(held, expected)) {
      return { ok: false, outcome: { ok: false, phase: "refused", message: "The saved update changed before it could be superseded. Nothing was changed.", journal: held } };
    }
    stageLock = sqliteLock(join(held.stageDir, "worker.sqlite"));
    if (!stageLock) {
      return { ok: false, outcome: { ok: false, phase: "refused", message: `An updater is currently working on ${held.to.version}. Wait for it to finish, then try again.`, journal: held } };
    }
    const verified = await verifyLiveServiceForSupersede(held, system, {
      current: o.service ?? o.current,
      supersededBy: o.version,
    });
    if (!verified.ok) {
      return { ok: false, outcome: { ok: false, phase: "refused", message: verified.message, journal: held } };
    }
    const rechecked = readRuntimeUpdate(o.stateDir);
    if (!sameExpectedJournal(rechecked, expected)) {
      return { ok: false, outcome: { ok: false, phase: "refused", message: "The saved update changed while checking service health. Nothing was changed.", journal: rechecked } };
    }
    const now = system.now();
    supersedeHeldJournal(rechecked, verified.running, now, { actor: o.actor, supersededBy: o.version });
    const next = prepareRuntimeUpdateLocked({ ...o, service: o.service ?? verified.running }, now);
    if ("refused" in next) {
      return { ok: false, outcome: { ok: false, phase: "refused", message: next.refused, journal: null } };
    }
    return { ok: true, journal: next };
  } finally {
    stageLock?.close();
    stateLock.close();
  }
}

/** Close a `needs-attention` journal via CLI `--cancel` under `updateStateLock` + stage lock after proving full health. */
async function closeNeedsAttentionJournal(
  stateDir: string,
  system: UpdateSystem,
  expected: RuntimeUpdateJournal,
  options: { actor?: string; current?: RuntimeRef } = {},
): Promise<{ ok: boolean; message: string }> {
  const stateLock = sqliteLock(updateStateLock(stateDir), 1000);
  if (!stateLock) {
    return { ok: false, message: "Another update operation is in progress. Try again." };
  }
  let stageLock: DatabaseSync | null = null;
  try {
    const held = readRuntimeUpdate(stateDir);
    if (!held || runtimeUpdateTerminal(held.phase)) return { ok: true, message: "No update is in progress." };
    if (!sameExpectedJournal(held, expected)) {
      return { ok: false, message: "The saved update changed while checking. Nothing was changed." };
    }
    stageLock = sqliteLock(join(held.stageDir, "worker.sqlite"));
    if (!stageLock) {
      return { ok: false, message: `An updater is currently working on ${held.to.version}. Wait for it to finish, then try again.` };
    }
    const verified = await verifyLiveServiceForSupersede(held, system, {
      ...(options.current === undefined ? {} : { current: options.current }),
    });
    if (!verified.ok) return { ok: false, message: verified.message };
    const rechecked = readRuntimeUpdate(stateDir);
    if (!sameExpectedJournal(rechecked, expected)) {
      return { ok: false, message: "The saved update changed while checking service health. Nothing was changed." };
    }
    const message = supersedeHeldJournal(rechecked, verified.running, system.now(), {
      actor: options.actor ?? rechecked.actor,
    });
    return { ok: true, message };
  } finally {
    stageLock?.close();
    stateLock.close();
  }
}

/** CLI `--cancel`: clears a `needs-attention` journal as `cancelled` once the running service is proved healthy,
 * or delegates to `requestRuntimeUpdateCancel` for pre-switch phases. */
export async function cancelRuntimeUpdate(
  stateDir: string,
  system: UpdateSystem,
  options: { current?: RuntimeRef; actor?: string } = {},
): Promise<{ ok: boolean; message: string }> {
  const j = readRuntimeUpdate(stateDir);
  if (j !== null && j.phase === "needs-attention") {
    return closeNeedsAttentionJournal(stateDir, system, j, options);
  }
  return { ok: true, message: requestRuntimeUpdateCancel(stateDir, system.now()) };
}
