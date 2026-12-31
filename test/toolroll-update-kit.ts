/** Shared fixtures for the Toolroll update tests (src/toolroll-update*.test.ts): signed provenance, a scripted machine,
 * scripted launchctl and npm, and a failing health check. */
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { fenceFor, runFolders } from "../src/agent-fence.js";
import { openStore } from "../src/store.js";
import { updateAdmissionPaused } from "../src/update-gate.js";
import { startRuntimeUpdate, PROVENANCE_ISSUER, PROVENANCE_REPOSITORY, PROVENANCE_WORKFLOW, type RuntimePhase, type UpdateSystem } from "../src/toolroll-update.js";
import { processGone, realProcessProbe, type ProcessProbe } from "../src/runner-process.js";
import { REGISTRY } from "../src/releases.js";
import { fakePid } from "./fake-pid.js";
/** Host fixtures use the same database and checkout boundaries as a supervised build. */
export function hostGuard(stateDir: string, worktree = join(stateDir, "checkout")) {
  mkdirSync(worktree, { recursive: true });
  if (process.platform === "win32") return { cwd: worktree };
  const { fence, fenceGrants, confinement } = fenceFor("build", {
    databaseFile: join(stateDir, "orders.db"), worktree, boundary: null, binding: null,
    poolRoots: [], runFolders: runFolders(null),
  });
  return { cwd: worktree, fence, fenceGrants, confinement };
}

const gateMark = (specPath: string) => `${specPath}.at-gate`;
/** Runs before the host: notes the moment it listens at its start gate, with everything loaded. */
const markGate = (specPath: string) => "data:text/javascript," + encodeURIComponent(`import { writeFileSync } from "node:fs";
process.stdin.on("newListener", name => { if (name === "data") writeFileSync(${JSON.stringify(gateMark(specPath))}, ""); });`);
/** Waits until a gated `builtHost` is loaded and listening. A cold start on a busy Mac can take over ten seconds, and
 * none of it belongs in the time a test gives supervision. */
export async function atStartGate(host: { pid: number; started: string; specPath: string }, probe: ProcessProbe): Promise<void> {
  const deadline = performance.now() + 60_000;
  while (!existsSync(gateMark(host.specPath))) {
    if (processGone({ pid: host.pid, role: "worker", started: host.started }, probe)) throw Error("The run host ended before its start gate");
    if (performance.now() > deadline) throw Error("The run host didn't reach its start gate");
    await new Promise<void>(r => setTimeout(r, 25));
  }
}

/** The run host as it ships, from the built files. Started from source, the first one translates every TypeScript file it
 * loads, which on a busy Mac takes longer than the test's whole time limit. */
export const builtHost = (specPath: string, gated: boolean) => ({
  file: process.execPath,
  args: [...(gated ? ["--import", markGate(specPath)] : []), fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "internal", "run-host", "--spec", specPath, ...(gated ? ["--gate"] : [])],
});

/** A run host whose agent can outlive it. On Linux a guarded agent always ends with its host, so there it is one an
 * older Toolroll started without the guard, which an update still has to adopt. */
export function outlivingHost(stateDir: string, worktree: string): { spec: ReturnType<typeof hostGuard>; command?: (specPath: string) => { file: string; args: string[] } } {
  const spec = hostGuard(stateDir, worktree);
  if (process.platform !== "linux") return { spec };
  const entry = new URL("../dist/run-host.js", import.meta.url).href;
  return { spec: { cwd: worktree }, command: specPath => ({ file: process.execPath, args: ["--input-type=module", "-e",
    `for await (const _ of process.stdin);
     const { runHostProcess } = await import(${JSON.stringify(entry)});
     process.exit(await runHostProcess(${JSON.stringify(specPath)}, {}));`] }) };
}

export const TARBALL = new TextEncoder().encode("the toolroll 0.7.0 package bytes");
export const sha512 = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest();

// ---- a Sigstore bundle, as npm serves one: a DSSE envelope signed by a short-lived certificate ----
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), n = body.length;
  return Buffer.concat([Buffer.from([tag]), Buffer.from(n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]), body]);
};
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [a! * 40 + b!];
  for (const n of rest) { const chunk = [n & 0x7f]; for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80); bytes.push(...chunk); }
  return der(0x06, Buffer.from(bytes));
};
const utf8 = (text: string) => der(0x0c, Buffer.from(text));
const extension = (id: string, value: Buffer) => seq(oid(id), der(0x04, value));
const SIGNING = generateKeyPairSync("ec", { namedCurve: "P-256" });
export const OTHER_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" });
/** The service's process, and the one a scripted launchctl starts in its place. */
export const SERVICE_PID = fakePid(1), RESTARTED_SERVICE_PID = fakePid(2);
export type Identity = { repository?: string | undefined; workflow?: string | undefined; issuer?: string | undefined };
/** A Fulcio-shaped signing certificate: the identity is in its extensions and subjectAltName. */
function signingCertificate(identity: Identity = {}, key: { publicKey: KeyObject; privateKey: KeyObject } = SIGNING): Buffer {
  const repository = identity.repository ?? PROVENANCE_REPOSITORY, workflow = `${repository}/${identity.workflow ?? PROVENANCE_WORKFLOW}@refs/tags/v0.7.0`, issuer = identity.issuer ?? PROVENANCE_ISSUER;
  const ecdsa = seq(oid("1.2.840.10045.4.3.2"));
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsa,
    seq(der(0x31, seq(oid("2.5.4.3"), utf8("sigstore-intermediate")))), seq(der(0x17, Buffer.from("260101000000Z")), der(0x17, Buffer.from("360101000000Z"))), seq(),
    key.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(
      extension("2.5.29.17", seq(der(0x86, Buffer.from(workflow)))),
      extension("1.3.6.1.4.1.57264.1.1", Buffer.from(issuer)),
      extension("1.3.6.1.4.1.57264.1.8", utf8(issuer)),
      extension("1.3.6.1.4.1.57264.1.9", utf8(workflow)),
      extension("1.3.6.1.4.1.57264.1.12", utf8(repository)),
    )));
  return seq(tbs, ecdsa, der(0x03, Buffer.concat([Buffer.from([0]), sign("sha256", tbs, key.privateKey)])));
}

/** npm's attestations for a release. The statement always CLAIMS ap9000/toolroll's workflow; `certificate` is who
 * actually signed it, and `signer` the key that signed the envelope. */
export function provenance(options: { version?: string; bytes?: Uint8Array; certificate?: Identity; signer?: KeyObject; chain?: boolean } & Identity = {}) {
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: `pkg:npm/toolroll@${options.version ?? "0.7.0"}`, digest: { sha512: sha512(options.bytes ?? TARBALL).toString("hex") } }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: { buildDefinition: { externalParameters: { workflow: { ref: "refs/tags/v0.7.0", repository: PROVENANCE_REPOSITORY, path: PROVENANCE_WORKFLOW } } } },
  };
  const payload = Buffer.from(JSON.stringify(statement)), payloadType = "application/vnd.in-toto+json";
  const sig = sign("sha256", Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]), options.signer ?? SIGNING.privateKey).toString("base64");
  const rawBytes = signingCertificate({ repository: options.repository, workflow: options.workflow, issuer: options.issuer, ...options.certificate }).toString("base64");
  return { attestations: [
    { predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1", bundle: { dsseEnvelope: { payload: "" } } },
    { predicateType: "https://slsa.dev/provenance/v1", bundle: {
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial: options.chain ? { x509CertificateChain: { certificates: [{ rawBytes }] }, tlogEntries: [] } : { certificate: { rawBytes }, tlogEntries: [] },
      dsseEnvelope: { payloadType, payload: payload.toString("base64"), signatures: [{ keyid: "", sig }] },
    } },
  ] };
}
export function fixture(options: { coding?: boolean; oldAdopt?: boolean; newAdopt?: boolean; newReceipts?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-update-"))), stateDir = join(root, "state");
  mkdirSync(stateDir);
  const databaseFile = join(stateDir, "orders.db");
  const store = openStore(databaseFile);
  const at = new Date().toISOString();
  store.raw().prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-1','Keep my work','queued',?,?)").run(at, at);
  store.close();
  const codingFile = `${databaseFile}.coding.sqlite`;
  if (options.coding) {
    const d = new DatabaseSync(codingFile);
    d.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE coding_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, pid INTEGER NOT NULL, native_pid INTEGER, clean INTEGER NOT NULL);
      CREATE TABLE coding_session (id TEXT PRIMARY KEY, owner TEXT NOT NULL, generation INTEGER NOT NULL, repo TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE coding_item (session TEXT NOT NULL, id TEXT NOT NULL, position INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, UNIQUE(session,id));
      CREATE TABLE coding_request (token TEXT PRIMARY KEY, session TEXT NOT NULL, rpc_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE coding_submission (session TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, error TEXT, PRIMARY KEY(session,key));
      INSERT INTO coding_owner VALUES(1,'',0,NULL,1);
      INSERT INTO coding_session(id,owner,generation,repo,document) VALUES('coding-before','fixture',1,'/repo','{"status":"ready"}');
      INSERT INTO coding_item(session,id,payload) VALUES('coding-before','item-before','{}');`);
    d.close();
  }
  const oldDist = join(root, "global", "lib", "node_modules", "toolroll", "dist");
  mkdirSync(oldDist, { recursive: true }); writeFileSync(join(oldDist, "bin.js"), "// 0.6.0");
  if (options.oldAdopt !== false) writeFileSync(join(oldDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, runHostProtocol: [1] }));
  const bin = join(root, "bin"); mkdirSync(bin);
  const links = ["toolroll", "standing-orders"].map(name => { const path = join(bin, name); symlinkSync(join(oldDist, "bin.js"), path); return path; });
  const unit = join(root, "com.toolroll.browser.plist");
  const unitText = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${oldDist}/controller-service.js</string><string>${oldDist}/cli.js</string></array><key>ProcessType</key><string>Interactive</string></dict></plist>`;
  writeFileSync(unit, unitText);
  const calls: string[] = [], phases: (RuntimePhase | "kept-aside")[] = [], sigstoreChecked: { issuer: string; identity: string }[] = [];
  let clock = Date.parse("2026-09-29T20:00:00Z");
  // The service: running until stopped, with one process that exits when it stops.
  let serviceRunning = true;
  const system: UpdateSystem = {
    now: () => new Date(clock),
    sleep: async ms => { clock += ms; },
    release: async version => ({ version, tarball: `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`, integrity: `sha512-${sha512(TARBALL).toString("base64")}`, attestations: `https://registry.npmjs.org/-/npm/v1/attestations/toolroll@${version}` }),
    download: async () => TARBALL,
    attestations: async () => provenance(),
    install: async (runtime: string) => {
      const dist = join(runtime, "node_modules", "toolroll", "dist");
      mkdirSync(dist, { recursive: true }); writeFileSync(join(dist, "bin.js"), "// 0.7.0");
      if (options.newAdopt !== false) {
        writeFileSync(join(dist, "capabilities.json"), JSON.stringify({
          v: 1, adoptRunHost: true, ...(options.newReceipts === false ? {} : { custodyReceipts: true }), runHostProtocol: [1],
        }));
      }
      writeFileSync(join(runtime, "node_modules", "toolroll", "CHANGELOG.md"), "# Changelog\n\n## 0.7.0 — 2026-10-01\n\n- **Updates from the console.** Details.\n\n- **Faster chat.** More.\n\n## 0.6.0\n\n- **Old.**\n");
      calls.push("install"); return dist;
    },
    rehearse: async (_dist, copy) => { calls.push("rehearse"); const db = new DatabaseSync(copy); try { db.exec("CREATE TABLE IF NOT EXISTS added_by_new_version(x)"); } finally { db.close(); } },
    sigstore: async (_bundle, identity) => { sigstoreChecked.push(identity); },
    commands: () => links,
    serviceUnit: from => readFileSync(unit, "utf8").includes(from.dist) ? unit : null,
    watchUnits: () => [],
    servicePids: async () => serviceRunning ? [SERVICE_PID] : [],
    serviceLoaded: async () => true,
    restartService: async () => { calls.push("restart"); serviceRunning = true; },
    stopService: async () => { calls.push("stop"); serviceRunning = false; },
    processAlive: () => serviceRunning,
    healthy: async () => { calls.push("health"); return true; },
    healthTimeoutMs: 3000,
    checkpoint: phase => { phases.push(phase); },
  };
  const db = () => new DatabaseSync(databaseFile);
  const ledger = () => { const d = db(); try { return d.prepare("SELECT action, outcome, detail, actor FROM action_ledger WHERE action LIKE 'toolroll %' ORDER BY id").all() as { action: string; outcome: string; detail: string; actor: string }[]; } finally { d.close(); } };
  const tasks = (file = databaseFile) => { const d = new DatabaseSync(file); try { return d.prepare("SELECT id FROM task ORDER BY id").all().map(r => String(r["id"])); } finally { d.close(); } };
  const coding = (sql: string) => { const d = new DatabaseSync(codingFile); try { return d.prepare(sql).all().map(r => Object.values(r).join(",")); } finally { d.close(); } };
  const gates = () => [...coding("SELECT name FROM sqlite_master WHERE type='trigger'"), ...(() => { const d = db(); try { return d.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_*update_*'").all().map(r => String(r["name"])); } finally { d.close(); } })()];
  const paused = () => { const d = db(); try { return updateAdmissionPaused(d as never); } finally { d.close(); } };
  const current = { version: "0.6.0", dist: oldDist };
  const start = (overrides: Partial<UpdateSystem> = {}, when: "now" | "when-idle" | "at" = "now", at: string | null = null, actor = "ada") =>
    startRuntimeUpdate({ stateDir, databaseFile, current, actor, version: "0.7.0", when, at }, { ...system, ...overrides });
  const startRun = () => {
    const d = db();
    try {
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref = d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"];
      return Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,started_at) VALUES(?,'lease','fixture','reviewer',?)").run(ref as number, at).lastInsertRowid);
    } finally { d.close(); }
  };
  const finishRun = (id: number) => { const d = db(); try { d.prepare("UPDATE run SET outcome='interrupted', finished_at=? WHERE id=?").run(new Date().toISOString(), id); } finally { d.close(); } };
  const write = (id: string, file = databaseFile) => { const d = new DatabaseSync(file); try { d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,'queued','x','x')").run(id, id); } finally { d.close(); } };
  return { root, stateDir, databaseFile, codingFile, oldDist, links, unit, unitText, calls, phases, sigstoreChecked, system, db, ledger, tasks, coding, gates, write, paused, current, start, startRun, finishRun, close: () => rmSync(root, { recursive: true, force: true }) };
}


export function scriptedLaunchctl() {
  const state = { loaded: true, pid: SERVICE_PID, pendingPrints: 0, log: [] as string[] };
  const run = async (file: string, args: readonly string[]) => {
    const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
    // The service's children: none in this script (pgrep exits 1 when it finds none).
    if (file === "pgrep") return { ...ok, code: 1 };
    state.log.push(args[0]!);
    if (args[0] === "print") {
      if (state.pendingPrints > 0 && --state.pendingPrints === 0) state.loaded = false;
      return state.loaded ? { ...ok, stdout: `com.toolroll.browser = {\n\tstate = running\n\tpid = ${state.pid}\n}` } : { ...ok, code: 113 };
    }
    if (args[0] === "bootout") state.pendingPrints = 2;
    if (args[0] === "bootstrap") { state.loaded = true; state.pid = RESTARTED_SERVICE_PID; state.pendingPrints = 0; }
    return ok;
  };
  return { state, run };
}


export function scriptedNpm(options: { integrity?: string; audit?: { status: number; stdout: string } } = {}) {
  const calls: { args: string[]; spec: unknown }[] = [];
  const exec = (_command: string, args: string[], opts: { cwd?: string } = {}) => {
    const cwd = opts.cwd!;
    calls.push({ args, spec: (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies });
    if (args[0] === "install") {
      const dist = join(cwd, "node_modules", "toolroll", "dist"); mkdirSync(dist, { recursive: true }); writeFileSync(join(dist, "bin.js"), "// 0.7.0");
      writeFileSync(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, runHostProtocol: [1] }));
      writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages: { "node_modules/toolroll": { version: "0.7.0", resolved: `${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`, integrity: options.integrity ?? `sha512-${sha512(TARBALL).toString("base64")}` } } }));
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "audited 1 package in 1s\n\n1 package has a verified registry signature\n\n1 package has a verified attestation\n", stderr: "", ...options.audit };
  };
  return { exec, calls };
}


export const failingHealth = (f: ReturnType<typeof fixture>, unreadable = false) => {
  let restarts = 0;
  return {
    restartService: async () => {
      f.calls.push("restart");
      if (++restarts > 1) return;
      f.write("T-new");
      if (!unreadable) return;
      for (const suffix of ["-wal", "-shm"]) rmSync(f.databaseFile + suffix, { force: true });
      writeFileSync(f.databaseFile, "this is not a database any more");
    },
    healthy: async (j: { phase: string }) => j.phase === "rolling-back",
  };
};

/** Real OS process probe, falling back to a unique per-observation synthetic start ONLY when the build sandbox blocks `/bin/ps`.
 * Synthetic identities must NEVER be used to authorize sending signals (`process.kill`). */
export function sandboxAwareProbe(): ProcessProbe {
  if (realProcessProbe.start(process.pid) !== null) return realProcessProbe;
  const starts = new Map<number, string>();
  let seq = 0;
  return {
    exists: realProcessProbe.exists,
    start: pid => {
      if (realProcessProbe.exists(pid) === "absent") {
        starts.delete(pid);
        return null;
      }
      const real = realProcessProbe.start(pid);
      if (real !== null) return real;
      let cached = starts.get(pid);
      if (cached === undefined) {
        seq += 1;
        cached = `synthetic:${pid}:${seq}`;
        starts.set(pid, cached);
      }
      return cached;
    },
  };
}

/** Fact-based poll with a hard deadline so tests never sleep blindly or wait forever. A label given as a function is
 * read when the wait runs out, so it can say what was there then. */
export async function pollUntil<T>(
  check: () => T | null | undefined | false,
  options: { timeoutMs?: number; intervalMs?: number; label?: string | (() => string) } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = Math.max(10, options.intervalMs ?? 25);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) {
      const label = typeof options.label === "function" ? options.label() : options.label;
      throw Error(`Timed out after ${timeoutMs}ms waiting for ${label ?? "condition"}.`);
    }
    await new Promise<void>(r => setTimeout(r, intervalMs));
  }
}

/** Wait until a run-host process exits (proved gone by `probe`), bounded by `timeoutMs`. */
export async function waitForHostExit(
  entry: { pid: number; started: string },
  probe: ProcessProbe,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (processGone({ pid: entry.pid, role: "worker", started: entry.started }, probe)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise<void>(r => setTimeout(r, 25));
  }
}

export type TrackedHost = { pid: number; started: string; hostDir?: string };

/**
 * Tracks detached run-host processes spawned during a test and guarantees cleanup in `afterEach`/`finally`.
 * Signals are sent ONLY when the recorded `{ pid, started }` identity still matches the live process.
 */
export function createRunHostTracker(defaultProbe: ProcessProbe = sandboxAwareProbe()) {
  const tracked: { pid: number; started: string; hostDir?: string; probe: ProcessProbe }[] = [];

  const matchesIdentity = (entry: { pid: number; started: string; probe: ProcessProbe }): boolean => {
    if (entry.pid <= 1) return false;
    if (realProcessProbe.exists(entry.pid) === "absent") return false;
    // Only a genuine OS start identity may authorize signaling a process group (never a synthetic fallback).
    const current = realProcessProbe.start(entry.pid);
    return current !== null && current === entry.started;
  };

  const signalGroup = (pid: number, sig: NodeJS.Signals): void => {
    try { process.kill(-pid, sig); } catch {
      try { process.kill(pid, sig); } catch { /* already gone */ }
    }
  };

  const snapshotVerifiedDescendants = (
    entry: { pid: number; started: string; probe: ProcessProbe },
  ): { pid: number; started: string }[] => {
    if (!matchesIdentity(entry)) return [];
    const ran = spawnSync("/bin/ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 2_000 });
    if (ran.status !== 0 || typeof ran.stdout !== "string") return [];
    // Re-verify parent host identity after the snapshot so a recycled parent pid never claims foreign children.
    if (!matchesIdentity(entry)) return [];
    const childrenByParent = new Map<number, number[]>();
    for (const line of ran.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]), ppid = Number(m[2]);
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1 || ppid <= 1) continue;
      const list = childrenByParent.get(ppid);
      if (list) list.push(pid);
      else childrenByParent.set(ppid, [pid]);
    }
    const found: { pid: number; started: string }[] = [];
    const seen = new Set<number>([entry.pid]);
    const queue = [...(childrenByParent.get(entry.pid) ?? [])];
    while (queue.length > 0 && found.length < 64) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const started = realProcessProbe.start(pid);
      if (started !== null && matchesIdentity(entry)) {
        found.push({ pid, started });
        for (const child of childrenByParent.get(pid) ?? []) {
          if (!seen.has(child)) queue.push(child);
        }
      }
    }
    return found;
  };

  return {
    track(entry: TrackedHost | null | undefined, probe: ProcessProbe = defaultProbe): void {
      if (!entry || entry.pid <= 1) return;
      if (tracked.some(t => t.pid === entry.pid && t.started === entry.started)) return;
      tracked.push({ pid: entry.pid, started: entry.started, ...(entry.hostDir ? { hostDir: entry.hostDir } : {}), probe });
    },
    async cleanup(graceMs = 400): Promise<void> {
      const batch = tracked.splice(0);
      if (batch.length === 0) return;

      // Capture exact OS start identities of live descendants BEFORE signaling each verified host.
      const verifiedDescendants = new Map<typeof batch[number], { pid: number; started: string }[]>();
      for (const entry of batch) {
        if (matchesIdentity(entry)) {
          verifiedDescendants.set(entry, snapshotVerifiedDescendants(entry));
          signalGroup(entry.pid, "SIGTERM");
        }
      }

      const graceDeadline = Date.now() + graceMs;
      while (Date.now() < graceDeadline) {
        if (batch.every(entry => !matchesIdentity(entry))) break;
        await new Promise<void>(r => setTimeout(r, 20));
      }

      const forceKilled = new Set<typeof batch[number]>();
      for (const entry of batch) {
        if (matchesIdentity(entry)) {
          forceKilled.add(entry);
          signalGroup(entry.pid, "SIGKILL");
        }
      }

      const killDeadline = Date.now() + 500;
      while (Date.now() < killDeadline) {
        if (batch.every(entry => !matchesIdentity(entry))) break;
        await new Promise<void>(r => setTimeout(r, 20));
      }

      // Sweep ONLY previously verified descendants whose live OS start identity still matches the exact recorded token.
      for (const entry of batch) {
        if (!forceKilled.has(entry) && (!entry.hostDir || existsSync(join(entry.hostDir, "exit.json")))) continue;
        for (const desc of verifiedDescendants.get(entry) ?? []) {
          if (realProcessProbe.exists(desc.pid) === "absent") continue;
          if (realProcessProbe.start(desc.pid) !== desc.started) continue;
          signalGroup(desc.pid, "SIGKILL");
        }
      }
    },
  };
}
