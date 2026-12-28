/** Toolroll update: provenance, restore and rollback recovery, watch daemons and the cancel lock. Fixtures: test/toolroll-update-kit.ts. */
import { listenLocal } from "../test/test-world.js";
import { afterEach, expect, test, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "./store.js";
import { createRunHostDir, inspectRunHost, RUN_HOST_PROTOCOL_VERSION, runHostEventsPath, runHostPointerPath, spawnRunHost, writeRunHostRecord } from "./run-host.js";
import { realProcessProbe, type ProcessProbe } from "./runner-process.js";
import { checkProvenance, findSigstoreVerifier, lastCompletedUpdate, launchRuntimeUpdate, machineSystem, pruneRuntimes, readRuntimeUpdate, requestRuntimeUpdateCancel, resumeRuntimeUpdate, runtimeUpdateStatus, releaseStalledUpdate, startRuntimeRollback, startRuntimeUpdate, waitingUpdate, PROVENANCE_ISSUER, PROVENANCE_REPOSITORY, PROVENANCE_WORKFLOW, UPDATE_JOB_LABEL, UPDATER_START_MS } from "./toolroll-update.js";
import { REGISTRY } from "./releases.js";
import { updateActivationGated } from "./update-primitives.js";
import { oldReleaseProblem, runUpdateCommand } from "./toolroll-update-cli.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { runOperate } from "./operate.js";
import { TARBALL, builtHost, sha512, OTHER_KEY, provenance, fixture, scriptedNpm, failingHealth, SERVICE_PID, createRunHostTracker, hostGuard, pollUntil, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";

const hosts = createRunHostTracker();
afterEach(async () => { await hosts.cleanup(); });

test("r1: provenance is accepted only from a certificate naming ap9000/toolroll, its publish workflow and GitHub Actions, whatever the statement claims", async () => {
  const hex = sha512(TARBALL).toString("hex");
  expect(checkProvenance(provenance(), "0.7.0", hex)).toMatchObject({ repository: PROVENANCE_REPOSITORY, workflow: PROVENANCE_WORKFLOW, issuer: PROVENANCE_ISSUER, identity: `${PROVENANCE_REPOSITORY}/${PROVENANCE_WORKFLOW}@refs/tags/v0.7.0` });
  // The older bundle shape carries the certificate as a one-element chain.
  expect(() => checkProvenance(provenance({ chain: true }), "0.7.0", hex)).not.toThrow();
  // Every statement below claims ap9000/toolroll's publish workflow; only the certificate counts.
  for (const [certificate, message] of [
    [{ repository: "https://github.com/someone/toolroll" }, /built by https:\/\/github\.com\/someone\/toolroll\/\.github\/workflows\/publish\.yml/],
    [{ workflow: ".github/workflows/other.yml" }, /built by .*other\.yml.*not ap9000\/toolroll/],
    [{ issuer: "https://gitlab.com" }, /signed in by https:\/\/gitlab\.com/],
  ] as const) expect(() => checkProvenance(provenance({ certificate }), "0.7.0", hex)).toThrow(message);
  // A certificate that did not sign the statement vouches for nothing.
  expect(() => checkProvenance(provenance({ signer: OTHER_KEY.privateKey }), "0.7.0", hex)).toThrow(/not signed by the certificate it carries/);
  // Only Toolroll itself: a statement for another package (a dependency) is not Toolroll's.
  expect(() => checkProvenance(provenance({ version: "0.6.9" }), "0.7.0", hex)).toThrow(/different bytes/);

  const f = fixture();
  try {
    // The update hands the certificate's own identity to npm's Sigstore verifier.
    expect((await f.start()).phase).toBe("complete");
    expect(f.sigstoreChecked).toEqual([{ issuer: PROVENANCE_ISSUER, identity: `${PROVENANCE_REPOSITORY}/${PROVENANCE_WORKFLOW}@refs/tags/v0.7.0` }]);
  } finally { f.close(); }
  const refused = fixture();
  try {
    const outcome = await refused.start({ sigstore: async () => { throw new (class Refusal extends Error {})("Sigstore did not verify Toolroll's provenance: certificate chain. Nothing was changed."); } });
    expect(outcome.phase).toBe("refused");
    expect(refused.calls).toEqual([]);
  } finally { refused.close(); }
});

test("r1: the attestations must come from the npm registry's own host", async () => {
  for (const url of ["https://registry.npmjs.org.evil.example/-/npm/v1/attestations/toolroll@0.7.0", "http://registry.npmjs.org/-/npm/v1/attestations/toolroll@0.7.0", "https://evil.example/-/npm/v1/attestations/toolroll@0.7.0"]) {
    const f = fixture();
    try {
      let fetched = 0;
      const outcome = await f.start({
        release: async version => ({ version, tarball: `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`, integrity: `sha512-${sha512(TARBALL).toString("base64")}`, attestations: url }),
        attestations: async () => { fetched++; return provenance(); },
      });
      expect(outcome.phase, url).toBe("refused");
      expect(outcome.message).toMatch(/not served by the npm registry/);
      expect(fetched).toBe(0);
    } finally { f.close(); }
  }
});

test("r1: the machine checks the bundle with the Sigstore verifier npm ships, for the certificate's identity, and adds no dependency", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-sigstore-")));
  try {
    // A stand-in for npm's own sigstore package, run by the real node as the machine runs it.
    const verifier = join(root, "npm", "node_modules", "sigstore"); mkdirSync(verifier, { recursive: true });
    writeFileSync(join(verifier, "package.json"), JSON.stringify({ name: "sigstore", main: "index.js" }));
    writeFileSync(join(verifier, "index.js"), `exports.verify = async (bundle, options) => { if (!bundle.dsseEnvelope || options.certificateIssuer !== ${JSON.stringify(PROVENANCE_ISSUER)} || options.certificateIdentityURI !== ${JSON.stringify(`${PROVENANCE_REPOSITORY}/${PROVENANCE_WORKFLOW}@refs/tags/v0.7.0`)}) throw new Error("certificate identity mismatch"); };`);
    const ran: string[][] = [];
    const exec = (command: string, args: string[], options: { input?: string; timeout?: number } = {}) => {
      ran.push([command, ...args.slice(0, 3)]);
      if (command === "npm") return { status: 0, stdout: `${root}\n`, stderr: "" };
      const done = spawnSync(command, args, { encoding: "utf8", input: options.input ?? "" });
      return { status: done.status, stdout: done.stdout, stderr: done.stderr };
    };
    // No npm on PATH and none beside this node: the global root is the last place looked.
    const machine = machineSystem(join(root, "home"), {}, { exec, execPath: join(root, "no-node", "bin", "node") });
    const bundle = checkProvenance(provenance(), "0.7.0", sha512(TARBALL).toString("hex"));
    // Only where no build can change it: it runs outside the guard.
    if (process.platform !== "win32") await expect(machine.sigstore(bundle.bundle, { issuer: bundle.issuer, identity: bundle.identity })).rejects.toThrow(/could not find the Sigstore verifier/);
    for (const name of ["bin", "lib/node_modules"]) mkdirSync(join(root, name), { recursive: true });
    vi.stubEnv("PATH", join(root, "bin"));
    await expect(machine.sigstore(bundle.bundle, { issuer: bundle.issuer, identity: bundle.identity })).resolves.toBeUndefined();
    expect(ran[0]).toEqual(["npm", "root", "--global", "--no-color"]);
    await expect(machine.sigstore(bundle.bundle, { issuer: bundle.issuer, identity: "https://github.com/someone/toolroll/.github/workflows/publish.yml@refs/tags/v0.7.0" })).rejects.toThrow(/Sigstore did not verify.*certificate identity mismatch/);
    // No verifier where npm keeps its own: refused, never skipped.
    rmSync(verifier, { recursive: true });
    await expect(machine.sigstore(bundle.bundle, { issuer: bundle.issuer, identity: bundle.identity })).rejects.toThrow(/could not find the Sigstore verifier/);
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

test("h1: npm's verifier is found from npm itself when the global prefix is custom (npm's fix for permission errors)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-npm-prefix-")));
  try {
    // node and npm as the nodejs.org installer or nvm lays them out; global packages under ~/.npm-global.
    const npm = join(root, "node", "lib", "node_modules", "npm");
    mkdirSync(join(npm, "bin"), { recursive: true }); mkdirSync(join(npm, "node_modules", "sigstore"), { recursive: true });
    writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "npm" }));
    writeFileSync(join(npm, "bin", "npm-cli.js"), "");
    writeFileSync(join(npm, "node_modules", "sigstore", "package.json"), JSON.stringify({ name: "sigstore" }));
    mkdirSync(join(root, "node", "bin")); symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(root, "node", "bin", "npm"));
    const custom = join(root, ".npm-global"); mkdirSync(join(custom, "bin"), { recursive: true }); mkdirSync(join(custom, "lib", "node_modules"), { recursive: true });
    const npmRoot = () => join(custom, "lib", "node_modules");
    const verifier = join(npm, "node_modules", "sigstore");
    // The global root alone would miss it: npm does not live under the custom prefix.
    expect(existsSync(join(npmRoot(), "npm", "node_modules", "sigstore"))).toBe(false);
    expect(findSigstoreVerifier({ path: `${join(custom, "bin")}:${join(root, "node", "bin")}`, execPath: "/nowhere/bin/node", npmRoot })).toBe(verifier);
    // No npm on PATH: the npm beside node.
    expect(findSigstoreVerifier({ path: "", execPath: join(root, "node", "bin", "node"), npmRoot })).toBe(verifier);
    // Nowhere at all: none, so the update is refused rather than unchecked.
    expect(findSigstoreVerifier({ path: join(custom, "bin"), execPath: "/nowhere/bin/node", npmRoot })).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("m1: an update completed by 0.8.0 (no .last.json) survives a refused attempt: --rollback still returns from it", async () => {
  const f = fixture();
  try {
    const update = await f.start();
    expect(update.phase).toBe("complete");
    // As 0.8.0 left it: the completed update is only in the journal.
    rmSync(join(f.stateDir, "toolroll-update.last.json"), { force: true });
    const refused = await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", version: "0.8.0", when: "now" }, f.system);
    expect(refused.phase).toBe("refused");
    expect(lastCompletedUpdate(f.stateDir)).toMatchObject({ id: update.journal!.id, phase: "complete" });
    const rollback = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(rollback.phase).toBe("complete");
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
  } finally { f.close(); }
});

test("r2: a failed restore stop never leaves the commands on the failed version", async () => {
  const f = fixture();
  try {
    let stops = 0;
    const outcome = await f.start({
      stopService: async () => { f.calls.push("stop"); if (++stops === 2) throw new Error("launchctl did not stop com.toolroll.browser; the service is still loaded. Nothing was replaced."); },
      processAlive: () => false,
      healthy: async j => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("needs-attention");
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
  } finally { f.close(); }
});

test("r3: a command folder that cannot be written refuses the update before anything changes", async () => {
  const f = fixture();
  const bin = dirname(f.links[0]!);
  try {
    fs.chmodSync(bin, 0o555);
    const outcome = await f.start();
    expect(outcome.phase).toBe("refused");
    expect(outcome.message).toMatch(new RegExp(`${bin} cannot be written.*Nothing was changed`));
    expect(f.calls).toEqual(["install"]);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(f.paused()).toBe(false);
  } finally { fs.chmodSync(bin, 0o755); f.close(); }
});

test("r3: a link the restore cannot write is skipped and named; the database is restored and the service restarted", async () => {
  const f = fixture();
  const bin = dirname(f.links[0]!);
  try {
    let restarts = 0;
    const outcome = await f.start({
      restartService: async () => { f.calls.push("restart"); if (++restarts === 1) f.write("T-new"); },
      healthy: async j => { if (j.phase === "rolling-back") return true; fs.chmodSync(bin, 0o555); return false; },
    });
    expect(outcome.phase).toBe("needs-attention");
    expect(outcome.message).toMatch(/and its database were restored/);
    expect(outcome.message).toContain(`${f.links[0]} (`);
    expect(outcome.message).toMatch(/could not be pointed back at 0\.6\.0.*toolroll update --resume/);
    expect(f.tasks()).toEqual(["T-1"]);
    expect(f.calls.slice(-2)).toEqual(["stop", "restart"]);
    expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
    // Once the folder can be written, --resume finishes pointing the commands back, without restoring again.
    fs.chmodSync(bin, 0o755); f.write("T-after");
    const resumed = await resumeRuntimeUpdate(f.stateDir, { ...f.system, healthy: async j => j.phase === "rolling-back" });
    expect(resumed.phase).toBe("restored");
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(f.tasks()).toEqual(["T-1", "T-after"]);
  } finally { fs.chmodSync(bin, 0o755); f.close(); }
});

test("r4: a live database that cannot be read is left aside whole, and the backup restored anyway", async () => {
  const f = fixture();
  try {
    let restarts = 0;
    const outcome = await f.start({
      restartService: async () => {
        f.calls.push("restart");
        if (++restarts > 1) return;
        for (const suffix of ["-wal", "-shm"]) rmSync(f.databaseFile + suffix, { force: true });
        writeFileSync(f.databaseFile, "this is not a database any more");
      },
      healthy: async j => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("restored");
    const j = outcome.journal!;
    expect(j.keptAsideUnreadable).toBe(true);
    expect(outcome.message).toContain(`The live database could not be read, so it was left as it was at ${j.keptAside}.`);
    expect(readFileSync(j.keptAside!, "utf8")).toBe("this is not a database any more");
    expect(f.tasks()).toEqual(["T-1"]);
    expect(f.paused()).toBe(false);
  } finally { f.close(); }
});

/** The new version writes T-new, and then (optionally) leaves the live database unreadable, and is never healthy. */
test("f1: a live database that is only busy is never moved aside: the restore stops with it in place, and a resume finishes", async () => {
  const f = fixture();
  let holder: DatabaseSync | null = null;
  try {
    const failing = failingHealth(f);
    const outcome = await f.start({
      ...failing,
      processAlive: () => false,
      stopService: async () => {
        f.calls.push("stop");
        if (f.calls.filter(c => c === "stop").length !== 2) return;
        // Something outside the service holds the database exclusively while the restore runs.
        holder = new DatabaseSync(f.databaseFile);
        holder.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-held','held','queued','x','x'); COMMIT;");
      },
    });
    expect(outcome.phase).toBe("needs-attention");
    expect(outcome.message).toContain("could not be copied aside before the restore");
    expect(outcome.journal!.kept ?? []).toEqual([]);
    expect(outcome.journal!.restoredDatabase).toBeUndefined();
    (holder as DatabaseSync | null)?.close(); holder = null;
    expect(f.tasks()).toEqual(["T-1", "T-held", "T-new"]);
    const resumed = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...failing });
    expect(resumed.phase).toBe("restored");
    expect(f.tasks()).toEqual(["T-1"]);
    expect(f.tasks(resumed.journal!.keptAside!)).toEqual(["T-1", "T-held", "T-new"]);
  } finally { (holder as DatabaseSync | null)?.close(); f.close(); }
});

test("f1: a changed backup or too little room stops the restore before the unreadable live database moves", async () => {
  for (const problem of ["backup changed", "no room"] as const) {
    const f = fixture();
    try {
      const outcome = await f.start({
        ...failingHealth(f, true),
        ...(problem === "no room" ? { freeBytes: () => 1024 } : {}),
        checkpoint: phase => { if (phase === "rolling-back" && problem === "backup changed") writeFileSync(readRuntimeUpdate(f.stateDir)!.backupPath!, "tampered"); },
      });
      expect(outcome.phase).toBe("needs-attention");
      expect(outcome.message).toMatch(problem === "backup changed" ? /backup changed\. Nothing was put back; the live database is as it was/ : /free and the restore needs .* Nothing was put back/);
      expect(readFileSync(f.databaseFile, "utf8")).toBe("this is not a database any more");
      expect(outcome.journal!.kept ?? []).toEqual([]);
    } finally { f.close(); }
  }
});

test("f1: a backup that cannot be put back after the live database moved aside puts the live database back", async () => {
  const f = fixture();
  try {
    let blocked = true;
    const failing = failingHealth(f, true);
    const outcome = await f.start({
      ...failing,
      checkpoint: phase => { if (phase === "kept-aside" && blocked) fs.chmodSync(readRuntimeUpdate(f.stateDir)!.backupPath!, 0o000); },
    });
    expect(outcome.phase).toBe("needs-attention");
    // Never empty and never a fresh database: the live path holds what it held.
    expect(readFileSync(f.databaseFile, "utf8")).toBe("this is not a database any more");
    expect(outcome.journal!.kept ?? []).toEqual([]);
    blocked = false; fs.chmodSync(outcome.journal!.backupPath!, 0o600);
    const resumed = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...failing, checkpoint: () => {} });
    expect(resumed.phase).toBe("restored");
    expect(f.tasks()).toEqual(["T-1"]);
    expect(resumed.journal!.kept).toEqual([{ path: resumed.journal!.keptAside, unreadable: true }]);
    expect(readFileSync(resumed.journal!.keptAside!, "utf8")).toBe("this is not a database any more");
  } finally { f.close(); }
});

test("f1: every copy kept aside stays named: a resumed restore adds one and keeps the pointer to the first", async () => {
  const f = fixture();
  try {
    const failing = failingHealth(f);
    let attempts = 0;
    const first = await f.start({ ...failing, checkpoint: phase => { if (phase === "kept-aside" && ++attempts === 1) throw Error("The disk went away."); } });
    expect(first.phase).toBe("needs-attention");
    const [earlier] = first.journal!.kept!;
    expect(f.tasks(earlier!.path)).toEqual(["T-1", "T-new"]);
    // A 0.8.1 journal names only its newest copy: it is carried into the list.
    const saved = JSON.parse(readFileSync(join(f.stateDir, "toolroll-update.json"), "utf8"));
    delete saved.kept; writeFileSync(join(f.stateDir, "toolroll-update.json"), JSON.stringify(saved));
    const resumed = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...failing });
    expect(resumed.phase).toBe("restored");
    expect(resumed.journal!.kept!.map(one => one.path)).toEqual([earlier!.path, resumed.journal!.keptAside]);
    expect(resumed.message).toContain(`kept in ${earlier!.path} and ${resumed.journal!.keptAside}`);
  } finally { f.close(); }
});

test("r5: the stop waits as long as toolroll up takes to exit, and a stop that times out leaves the label enabled", async () => {
  const f = fixture();
  try {
    const launch = (printsUntilGone: number) => {
      const log: string[] = []; let pending = -1;
      const run = async (_file: string, args: readonly string[]) => {
        log.push(args[0]!);
        if (args[0] === "bootout") pending = printsUntilGone;
        if (args[0] === "print") return pending === 0 ? { code: 113, stdout: "", stderr: "", timedOut: false } : (pending > 0 && pending--, { code: 0, stdout: `state = running\n\tpid = ${SERVICE_PID}\n`, stderr: "", timedOut: false });
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      };
      return { log, run };
    };
    // A watch daemon's up takes 30 s to exit: longer than the 5 s launchd default, within 45 s.
    const slow = launch(300);
    await expect(machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: slow.run as never, sleep: async () => {} }).stopService(f.unit)).resolves.toBeUndefined();
    const never = launch(Number.MAX_SAFE_INTEGER);
    await expect(machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: never.run as never, sleep: async () => {} }).stopService(f.unit)).rejects.toThrow(/did not stop/);
    expect(never.log.filter(verb => verb !== "print")).toEqual(["disable", "bootout", "enable"]);
    expect(never.log.filter(verb => verb === "print").length).toBe(450);
  } finally { f.close(); }
});

test("r6: each repo's watch daemon is stopped, switched and restarted with the service, and put back on a failure", async () => {
  for (const healthy of [true, false]) {
    const f = fixture();
    try {
      const watch = join(f.root, "com.toolroll.watch.app-1234.plist"), watchText = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${f.oldDist}/controller-service.js</string><string>${f.oldDist}/bin.js</string><string>watch</string></array><key>ProcessType</key><string>Interactive</string></dict></plist>`;
      writeFileSync(watch, watchText);
      const units: string[] = [];
      const outcome = await f.start({
        watchUnits: from => readFileSync(watch, "utf8").includes(from.dist) ? [watch] : [],
        stopService: async unit => { units.push(`stop ${basename(unit)}`); },
        restartService: async unit => { units.push(`restart ${basename(unit)}`); },
        processAlive: () => false,
        healthy: async j => healthy || j.phase === "rolling-back",
      });
      const j = outcome.journal!;
      expect(outcome.phase).toBe(healthy ? "complete" : "restored");
      expect(units.slice(0, 4)).toEqual(["stop com.toolroll.browser.plist", "stop com.toolroll.watch.app-1234.plist", "restart com.toolroll.browser.plist", "restart com.toolroll.watch.app-1234.plist"]);
      expect(readFileSync(watch, "utf8")).toBe(healthy ? watchText.replaceAll(f.oldDist, j.to.dist) : watchText);
      if (!healthy) expect(units.slice(4)).toEqual(units.slice(0, 4));
    } finally { f.close(); }
  }
});

test("f9: a watch daemon the person had unloaded is switched but never stopped or started by the update", async () => {
  for (const healthy of [true, false]) {
    const f = fixture();
    try {
      const watches = ["app-1", "app-2"].map(name => join(f.root, `com.toolroll.watch.${name}.plist`));
      for (const watch of watches) writeFileSync(watch, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${f.oldDist}/bin.js</string><string>watch</string></array><key>ProcessType</key><string>Interactive</string></dict></plist>`);
      const units: string[] = [];
      const outcome = await f.start({
        watchUnits: from => watches.filter(watch => readFileSync(watch, "utf8").includes(from.dist)),
        serviceLoaded: async unit => !unit.includes("app-2"),
        stopService: async unit => { units.push(`stop ${basename(unit)}`); },
        restartService: async unit => { units.push(`restart ${basename(unit)}`); },
        processAlive: () => false,
        healthy: async j => healthy || j.phase === "rolling-back",
      });
      expect(outcome.phase).toBe(healthy ? "complete" : "restored");
      expect(units.filter(one => one.includes("app-2"))).toEqual([]);
      expect(units).toContain("restart com.toolroll.watch.app-1.plist");
      expect(outcome.journal!.watches!.map(w => [w.unit, w.loaded])).toEqual([[watches[0], true], [watches[1], false]]);
      if (healthy) expect(readFileSync(watches[1]!, "utf8")).toContain(outcome.journal!.to.dist);
    } finally { f.close(); }
  }
});

test("r6: a toolroll up started while the new version ran keeps the restore from putting the database back under it", async () => {
  const f = fixture();
  try {
    let restarts = 0;
    const outcome = await f.start({
      restartService: async () => {
        f.calls.push("restart");
        if (++restarts > 1) return;
        f.write("T-new");
        const d = f.db(); try { d.prepare("INSERT INTO watch_lease(runner,repo,owner,generation,started_at,expires_at,heartbeat_at) VALUES('laptop','/code/app','fg',1,'x','2999-01-01T00:00:00Z','x')").run(); } finally { d.close(); }
      },
      healthy: async j => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("needs-attention");
    expect(outcome.message).toMatch(/toolroll up is running for \/code\/app \(laptop\)\. The database was not put back under it/);
    expect(f.tasks()).toEqual(["T-1", "T-new"]);
    expect(outcome.journal!.restoredDatabase).toBeUndefined();
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
  } finally { f.close(); }
});

test("r7: a refused attempt after a completed update leaves --rollback working", async () => {
  const f = fixture();
  try {
    const update = await f.start();
    expect(update.phase).toBe("complete");
    // A later attempt is refused (its provenance is for 0.7.0, not 0.8.0) and becomes the saved journal.
    const refused = await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", version: "0.8.0", when: "now" }, f.system);
    expect(refused.phase).toBe("refused");
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ phase: "refused", to: { version: "0.8.0" } });
    const lines: string[] = [];
    expect(await runUpdateCommand(["--rollback"], line => lines.push(line), { system: f.system, current: update.journal!.to, databaseFile: f.databaseFile, method: { kind: "managed", updateCommand: "toolroll update" }, sqlite: "3.50.4" })).toBe(0);
    expect(lines[0]).toMatch(/^Roll back 0\.7\.0 → 0\.6\.0/);
    // On a Node whose SQLite is 3.54 or newer, 0.6.0 (like every release up to 0.9.105) couldn't start: refused, with why.
    const refusedOld: string[] = [];
    expect(await runUpdateCommand(["--rollback", "--yes"], line => refusedOld.push(line), { system: f.system, current: update.journal!.to, databaseFile: f.databaseFile, method: { kind: "managed", updateCommand: "toolroll update" }, sqlite: "3.54.1" })).toBe(1);
    expect(refusedOld).toEqual([oldReleaseProblem("0.6.0", "3.54.1")]);
    expect(refusedOld[0]).toContain("Toolroll 0.6.0 can't start on this Node: its SQLite (3.54.1)");
    const rollback = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(rollback.phase).toBe("complete");
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    // Rolled back: there is nothing left to roll back.
    expect((await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", when: "when-idle" }, f.system)).message).toBe("There is no completed update to roll back.");
  } finally { f.close(); }
});

test("f8: Settings → Updates offers --rollback from the last completed update, even after a refused attempt", async () => {
  const f = fixture();
  try {
    const update = await f.start();
    await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", version: "0.8.0", when: "now" }, f.system);
    const status = runtimeUpdateStatus(f.stateDir);
    expect(status.journal!.phase).toBe("refused");
    expect(status.lastUpdate).toEqual({ from: "0.6.0", to: "0.7.0" });
    // Rolled back: nothing is offered.
    await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(runtimeUpdateStatus(f.stateDir).lastUpdate).toBeNull();
  } finally { f.close(); }
});

test("r8: the console's update job looks for toolroll where it is usually linked", async () => {
  const f = fixture();
  try {
    const run = async (_file: string, args: readonly string[]) => ({ code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false });
    const home = join(f.root, "home");
    await launchRuntimeUpdate({ databaseFile: f.databaseFile, id: randomUUID(), dist: f.oldDist }, { home, run: run as never, platform: "darwin", npmBin: async () => "/Users/a/.npm-global/bin" });
    const plist = readFileSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`), "utf8");
    const path = /<key>PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)![1]!.split(":");
    expect(path).toEqual(expect.arrayContaining([dirname(process.execPath), "/Users/a/.npm-global/bin", join(home, ".local", "bin"), join(home, "bin"), join(home, "Library", "pnpm"), "/usr/local/bin", "/opt/homebrew/bin"]));
  } finally { f.close(); }
});

test("r9: the job asks npm for its global folder without blocking the console", async () => {
  const f = fixture();
  try {
    const asked: string[][] = [];
    const run = async (file: string, args: readonly string[]) => {
      asked.push([file, ...args]);
      return { code: args[0] === "print" ? 113 : 0, stdout: file === "npm" ? "/Users/b/.npm-prefix\n" : "", stderr: "", timedOut: false };
    };
    const home = join(f.root, "home");
    await launchRuntimeUpdate({ databaseFile: f.databaseFile, id: randomUUID(), dist: f.oldDist }, { home, run: run as never, platform: "darwin" });
    expect(asked[0]).toEqual(["npm", "prefix", "--global", "--no-color"]);
    const plist = readFileSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`), "utf8");
    expect(/<key>PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)![1]!.split(":")).toContain("/Users/b/.npm-prefix/bin");
  } finally { f.close(); }
});

test("--cancel with no updater running cancels cleanly (nothing was paused)", async () => {
  const f = fixture();
  try {
    f.startRun();
    // The updater dies while it waits for running work; admission was never paused.
    await expect(f.start({ sleep: async () => { throw Object.assign(Error("crash"), { simulatedCrash: true }); } }, "when-idle")).rejects.toThrow("crash");
    expect(f.paused()).toBe(false);
    expect(requestRuntimeUpdateCancel(f.stateDir)).toBe("Cancelled the update to 0.7.0. Nothing was switched.");
    expect(f.paused()).toBe(false);
    expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("cancelled");
    expect(f.ledger().map(e => e.action)).toEqual(["toolroll update cancelled"]);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
  } finally { f.close(); }
});

test("f3: --cancel reads the update again under the lock, and leaves one that moved on or was replaced alone", async () => {
  for (const change of ["moved on", "replaced", "finished"] as const) {
    const f = fixture();
    try {
      f.startRun();
      await expect(f.start({ sleep: async () => { throw Object.assign(Error("crash"), { simulatedCrash: true }); } }, "when-idle")).rejects.toThrow("crash");
      const file = join(f.stateDir, "toolroll-update.json");
      const staged = readRuntimeUpdate(f.stateDir)!;
      mkdirSync(join(staged.stageDir, "runtime"), { recursive: true });
      const words = requestRuntimeUpdateCancel(f.stateDir, new Date(), {
        // Between the first read and the lock, an updater carried on (or another update replaced this one).
        locked: () => writeFileSync(file, JSON.stringify(change === "replaced" ? { ...staged, id: randomUUID() } : { ...staged, phase: change === "moved on" ? "switching" : "complete" })),
      });
      expect(words).toBe(change === "moved on" ? "The update to 0.7.0 is past the point it can be cancelled (switching); it will finish or restore on its own."
        : change === "replaced" ? "A different update was saved while cancelling. Nothing was cancelled." : "No update is in progress.");
      expect(readRuntimeUpdate(f.stateDir)!.phase).toBe(change === "moved on" ? "switching" : change === "replaced" ? "waiting-for-idle" : "complete");
      expect(existsSync(join(staged.stageDir, "runtime"))).toBe(true);
      expect(existsSync(join(staged.stageDir, "cancel-request.json"))).toBe(false);
      expect(f.paused()).toBe(false);
      expect(f.ledger()).toEqual([]);
    } finally { f.close(); }
  }
});

test("pruning never deletes a folder holding a kept-aside database", () => {
  const f = fixture();
  try {
    const staged = join(f.stateDir, "staged-upgrades");
    for (const [name, startedAt] of [["release-0.6.7-aaaaaaaa", "2026-01-01T00:00:00Z"], ["release-0.6.8-bbbbbbbb", "2026-02-01T00:00:00Z"], ["release-0.6.9-cccccccc", "2026-03-01T00:00:00Z"]] as const) {
      mkdirSync(join(staged, name), { recursive: true }); writeFileSync(join(staged, name, "update.json"), JSON.stringify({ startedAt }));
    }
    writeFileSync(join(staged, "release-0.6.7-aaaaaaaa", "orders.kept.1a2b3c4d.db"), "what 0.6.7 wrote");
    expect(pruneRuntimes(f.stateDir, [])).toEqual([]);
    expect(existsSync(join(staged, "release-0.6.7-aaaaaaaa", "orders.kept.1a2b3c4d.db"))).toBe(true);
  } finally { f.close(); }
});

test("npm's output is read without colour, so a verified attestation is recognised", async () => {
  const f = fixture();
  try {
    const npm = scriptedNpm();
    // npm colours "verified" unless told not to.
    const exec = (command: string, args: string[], options: { cwd?: string } = {}) => {
      const answer = npm.exec(command, args, options);
      return args[0] === "audit" && !args.includes("--no-color") ? { ...answer, stdout: answer.stdout.replaceAll("verified", "\u001b[1mverified\u001b[22m") } : answer;
    };
    const outcome = await f.start({ install: machineSystem(join(f.root, "home"), {}, { exec }).install });
    expect(outcome.phase).toBe("complete");
    for (const call of npm.calls) expect(call.args).toContain("--no-color");
  } finally { f.close(); }
});

test("the Toolroll app is never offered an npm update", async () => {
  const f = fixture();
  try {
    const lines: string[] = [];
    expect(await runUpdateCommand(["--yes"], line => lines.push(line), { system: f.system, current: f.current, databaseFile: f.databaseFile, latest: async () => ({ version: "0.7.0" }), method: { kind: "desktop", updateCommand: "Update from the Toolroll app" } })).toBe(1);
    expect(lines).toEqual(["This Toolroll is the Toolroll app, which updates as a whole app. Update it from the Toolroll app."]);
    expect(f.calls).toEqual([]);
    expect(readRuntimeUpdate(f.stateDir)).toBeNull();
  } finally { f.close(); }
});

// ---- a finished run's leftover process record never strands an update ----

/** A finished run with a process record that has no pid (a spawn refused, say, out of memory). `withExitedGroup`: the
 * run's other process started, ran and exited, so the reconcile can prove nothing of it is alive. */
function leftoverRecord(f: ReturnType<typeof fixture>, withExitedGroup: boolean): number {
  const d = f.db();
  try {
    const at = new Date().toISOString();
    d.exec("INSERT OR IGNORE INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
    const ref = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
    const run = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,started_at,outcome,finished_at) VALUES(?,'lease-c','fixture','reviewer',?,'failed',?)").run(ref, at, at).lastInsertRowid);
    if (withExitedGroup) {
      const gone = spawnSync("true").pid!;
      d.prepare("INSERT INTO run_process(run,pid,host,process_group,observed_at,exited_at) VALUES(?,?,?,1,?,?)").run(run, gone, hostname(), at, at);
    }
    d.prepare("INSERT INTO run_process(run,pid,host,process_group,observed_at) VALUES(?,NULL,?,1,?)").run(run, hostname(), at);
    return run;
  } finally { d.close(); }
}
const openRecords = (f: ReturnType<typeof fixture>) => { const d = f.db(); try { return Number(d.prepare("SELECT count(*) n FROM run_process WHERE exited_at IS NULL").get()!["n"]); } finally { d.close(); } };

test("u1: the update settles a finished run's leftover record itself, then updates", async () => {
  const f = fixture();
  try {
    leftoverRecord(f, true);
    const outcome = await f.start();
    expect(outcome.phase).toBe("complete");
    expect(openRecords(f)).toBe(0);
    const d = f.db();
    try { expect(d.prepare("SELECT outcome FROM action_ledger WHERE action='process witness settled'").all().map(r => r["outcome"])).toEqual(["never started"]); } finally { d.close(); }
    expect(readRuntimeUpdate(f.stateDir)!.waiting).toBeUndefined();
  } finally { f.close(); }
});

test("u1: an updater that ends while verifying/waiting cleans up via status, worker and console without ever pausing work", async () => {
  for (const by of ["status", "worker", "console"] as const) {
    const f = fixture();
    try {
      f.startRun();
      // While the updater is alive nothing is released under it.
      await expect(f.start({ sleep: async () => {
        expect(releaseStalledUpdate(f.stateDir, new Date())).toBeNull();
        throw Object.assign(Error("crash"), { simulatedCrash: true });
      } }, "when-idle")).rejects.toThrow("crash");
      expect(f.paused()).toBe(false);
      const said = "The update to 0.7.0 stopped: its updater ended while waiting for idle. Nothing was changed. Run toolroll update to try again.";
      if (by === "status") {
        const lines: string[] = [];
        expect(await runOperate("status", [], line => lines.push(line), { databaseFile: f.databaseFile, releaseIo: { fetch: async () => { throw new Error("offline"); } } } as never)).toBe(0);
        expect(lines.join("\n")).not.toMatch(/New work is paused|Update to 0\.7\.0/);
      } else if (by === "worker") {
        const lines: string[] = [];
        await runOperate("reconcile", ["--json"], line => lines.push(line), { databaseFile: f.databaseFile } as never);
      } else expect(waitingUpdate(f.databaseFile, () => true, new Date(), [])).toBeNull();
      expect(f.paused()).toBe(false);
      const j = readRuntimeUpdate(f.stateDir)!;
      expect([j.phase, j.detail]).toEqual(["refused", said]);
      expect(existsSync(join(j.stageDir, "runtime"))).toBe(false);
      expect(f.ledger().map(e => [e.action, e.outcome])).toEqual([["toolroll update stopped", "refused"]]);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      // A later resume finds nothing to continue; a new update starts clean.
      expect((await resumeRuntimeUpdate(f.stateDir, f.system)).message).toBe("No update is in progress.");
    } finally { f.close(); }
  }
}, 30_000);

test("u1: Settings → Updates still opens when a stalled update cannot be released", async () => {
  const f = fixture();
  const store = openStore(f.databaseFile);
  const alex = addApprover(store, "alex", new Date());
  if (!alex.ok) throw new Error("alex");
  const server = createDecisionServer({ store, evidenceRoot: join(f.root, "evidence"), updates: { latest: async () => ({ version: "0.7.0" }), current: "0.6.0", dist: f.oldDist } });
  try {
    f.startRun();
    await expect(f.start({ sleep: async () => { throw Object.assign(Error("crash"), { simulatedCrash: true }); } }, "when-idle")).rejects.toThrow("crash");
    const stage = () => readRuntimeUpdate(f.stateDir)!.stageDir;
    // Its saved copy cannot be replaced: releasing the update fails.
    rmSync(join(stage(), "update.json")); mkdirSync(join(stage(), "update.json", "in-the-way"), { recursive: true });
    expect(() => releaseStalledUpdate(f.stateDir, new Date())).toThrow();
    const base = await listenLocal(server);
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const page = await fetch(`${base}/settings/updates`, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Waiting on 1 running agent (T-1). New work is not paused.");
  } finally {
    server.closeAllConnections?.();
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    store.close(); f.close();
  }
}, 30_000);

test("u1: a job launched or a resume starting on an in-progress update is never released under it", async () => {
  for (const by of ["launched", "resuming"] as const) {
    const f = fixture();
    try {
      f.startRun();
      await expect(f.start({ sleep: async () => { throw Object.assign(Error("crash"), { simulatedCrash: true }); } }, "when-idle")).rejects.toThrow("crash");
      const j = readRuntimeUpdate(f.stateDir)!;
      const at = new Date();
      if (by === "launched") {
        const run = async (_file: string, args: readonly string[]) => ({ code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false });
        await launchRuntimeUpdate({ databaseFile: f.databaseFile, id: j.id, dist: f.oldDist }, { home: join(f.root, "home"), run: run as never, platform: "darwin", now: () => at });
      } else {
        // The resume takes the lock; a poll from status or the console then finds the lock held.
        await expect(resumeRuntimeUpdate(f.stateDir, { ...f.system, now: () => at, sleep: async () => {
          expect(releaseStalledUpdate(f.stateDir, at)).toBeNull();
          throw Object.assign(Error("crash"), { simulatedCrash: true });
        } }, j.id)).rejects.toThrow("crash");
        // Its mark went once it held the lock: an updater that dies after that is released at once.
        expect(releaseStalledUpdate(f.stateDir, at)).not.toBeNull();
        expect(f.paused()).toBe(false);
        continue;
      }
      // Launched, not yet started by launchd: nothing is lifted, however often status or the console polls.
      expect(releaseStalledUpdate(f.stateDir, at)).toBeNull();
      expect(releaseStalledUpdate(f.stateDir, new Date(at.getTime() + UPDATER_START_MS - 1000))).toBeNull();
      expect(readRuntimeUpdate(f.stateDir)!.phase).toBe("waiting-for-idle");
      // A job that never started is not waited on forever.
      expect(releaseStalledUpdate(f.stateDir, new Date(at.getTime() + UPDATER_START_MS))).not.toBeNull();
      expect(f.paused()).toBe(false);
      // And a job that starts after all finds the update stopped and does not drive it.
      const late = await resumeRuntimeUpdate(f.stateDir, f.system, j.id);
      expect(late.message).toBe("No update is in progress.");
      expect(f.paused()).toBe(false);
    } finally { f.close(); }
  }
}, 30_000);

function launchTestRunHost(stateDir: string, runId: number, runtimeDist: string, cwd: string, probe: ProcessProbe, leaseId = "lease-rb") {
  const hostDir = createRunHostDir(stateDir, runId);
  const launched = spawnRunHost({
    ...hostGuard(stateDir, cwd),
    v: RUN_HOST_PROTOCOL_VERSION,
    runId,
    runtimeDist,
    hostDir,
    transport: "plain",
    file: process.execPath,
    args: ["-e", "setTimeout(() => process.exit(0), 20_000)"],
    env: { PATH: process.env["PATH"] ?? "" },
    secretEnv: [],
    owner: "builder",
    timeoutMs: 15_000,
  }, {
    probe,
    command: builtHost,
  });
  hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
  writeRunHostRecord(stateDir, {
    v: RUN_HOST_PROTOCOL_VERSION,
    runId,
    hostDir,
    specPath: launched.specPath,
    specDigest: launched.specDigest,
    runtimeDist,
    pid: launched.pid,
    started: launched.started,
    role: "builder",
    provider: "claude",
    model: null,
    taskRef: 1,
    taskId: "T-1",
    leaseId,
    branch: "toolroll/T-1",
    worktree: cwd,
    phase: "build",
    lastSeq: 0,
    createdAt: "2026-09-29T19:59:00.000Z",
  });
  launched.releaseGate();
  return { ...launched, hostDir };
}

test("c7-rollback: failed health check leaves hosts alive when old dist adopts, stops & hands back safely when old dist lacks capabilities.json, and pruneRuntimes protects live-host dists", async () => {
  const probe = sandboxAwareProbe();

  // 1. Old dist supports adoption (has capabilities.json): failed health check restores snapshot + old runtime and keeps the live host alive for re-adoption.
  {
    const f = fixture({ oldAdopt: true });
    try {
      const wt = join(f.root, "wt-1"); mkdirSync(wt, { recursive: true });
      const runId = f.startRun();
      const launched = launchTestRunHost(f.stateDir, runId, f.oldDist, wt, probe, "lease");
      const outcome = await f.start({ hostProbe: probe, healthy: async j => j.phase === "rolling-back" }, "now");
      expect(outcome.phase, outcome.message).toBe("restored");
      const inspected = inspectRunHost(f.stateDir, runId, probe);
      expect(inspected.status).toBe("alive");
      if (inspected.status === "alive") expect(inspected.record.pid).toBe(launched.pid);
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 2. Old dist does NOT support adoption (no capabilities.json): rollback stops live hosts at a safe point and hands runs back with 0 strikes.
  {
    const f = fixture({ oldAdopt: false });
    try {
      const wt = join(f.root, "wt-2"); mkdirSync(wt, { recursive: true });
      const d = f.db();
      let runId = 0;
      try {
        d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
        d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
        const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
        runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
      } finally { d.close(); }

      const launched = launchTestRunHost(f.stateDir, runId, f.oldDist, wt, probe);
      // Wait for the detached host to write `host-started` before rollback stops it, so
      // `waitForHostExit` verifies the stop rather than racing against its startup.
      await pollUntil(() => existsSync(runHostEventsPath(launched.hostDir)), { timeoutMs: 15_000, label: "run-host startup" });
      const outcome = await f.start({ hostProbe: probe, healthy: async j => j.phase === "rolling-back" }, "now");
      expect(outcome.phase, outcome.message).toBe("restored");
      // The run host was stopped and removed before switching back to the non-adoptable old dist.
      expect(inspectRunHost(f.stateDir, runId, probe).status).toBe("no-host");
      expect(await waitForHostExit(launched, probe, 5_000)).toBe(true);
      expect(f.tasks()).toEqual(["T-1"]);
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 3. pruneRuntimes keeps any runtime dist referenced by a live run host even beyond the 2-runtime keep limit.
  {
    const f = fixture();
    try {
      const staged = join(f.stateDir, "staged-upgrades");
      const oldestDist = join(staged, "release-0.6.1-aaaaaaaa", "runtime", "dist");
      mkdirSync(oldestDist, { recursive: true });
      for (const [name, startedAt] of [
        ["release-0.6.1-aaaaaaaa", "2026-01-01T00:00:00Z"],
        ["release-0.6.2-bbbbbbbb", "2026-02-01T00:00:00Z"],
        ["release-0.6.3-cccccccc", "2026-03-01T00:00:00Z"],
      ] as const) {
        mkdirSync(join(staged, name), { recursive: true });
        writeFileSync(join(staged, name, "update.json"), JSON.stringify({ startedAt }));
      }
      const wt = join(f.root, "wt-prune"); mkdirSync(wt, { recursive: true });
      const runId = f.startRun();
      launchTestRunHost(f.stateDir, runId, oldestDist, wt, probe);
      // Even when caller passes keep=[], pruneRuntimes reads liveRunHostRuntimes and preserves release-0.6.1-aaaaaaaa!
      const removed = pruneRuntimes(f.stateDir, [], probe);
      expect(removed).not.toContain("release-0.6.1-aaaaaaaa");
      expect(existsSync(join(staged, "release-0.6.1-aaaaaaaa"))).toBe(true);
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }
}, 30_000);

/** Two open builds with real detached hosts and both agents running; build A's agent exits once `sentinel` exists, build
 * B's keeps running. An update started before build A's agent ran would time the host's startup, not its exit, and a
 * restart that throws for that is, rightly, rolled back. */
async function twoGatedBuilds(f: ReturnType<typeof fixture>, probe: ProcessProbe) {
  const d = f.db();
  const ids: { runId: number; ref: number; label: string }[] = [];
  try {
    for (const label of ["A", "B"]) {
      d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,'running','x','x')").run(`T-${label}`, label);
      d.prepare("INSERT INTO task_ref(backend,external_id) VALUES('built-in',?)").run(`T-${label}`);
      const ref = Number(d.prepare("SELECT id FROM task_ref WHERE external_id=?").get(`T-${label}`)!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES(?,?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(`lease-${label}`, ref);
      const runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,?,'worker','builder','claude',?,?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref, `lease-${label}`, `toolroll/T-${label}`, join(f.root, `wt-${label}`)).lastInsertRowid);
      ids.push({ runId, ref, label });
    }
  } finally { d.close(); }
  const sentinel = join(f.root, "a.go");
  const spawnOne = (one: { runId: number; ref: number; label: string }, code: string) => {
    const hostDir = createRunHostDir(f.stateDir, one.runId);
    const launched = spawnRunHost({ ...hostGuard(f.stateDir, join(f.root, `wt-${one.label}`)), v: RUN_HOST_PROTOCOL_VERSION, runId: one.runId, runtimeDist: f.oldDist, hostDir, transport: "plain", file: process.execPath, args: ["-e", code], env: { PATH: process.env["PATH"] ?? "" }, secretEnv: [], owner: "builder", timeoutMs: 15_000 }, { probe, command: builtHost });
    hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
    writeRunHostRecord(f.stateDir, { v: RUN_HOST_PROTOCOL_VERSION, runId: one.runId, hostDir, specPath: launched.specPath, specDigest: launched.specDigest, runtimeDist: f.oldDist, pid: launched.pid, started: launched.started, role: "builder", provider: "claude", model: null, taskRef: one.ref, taskId: `T-${one.label}`, leaseId: `lease-${one.label}`, branch: null, worktree: null, phase: "build", lastSeq: 0, createdAt: "2026-09-29T19:59:00.000Z" });
    launched.releaseGate();
    return launched;
  };
  const a = spawnOne(ids[0]!, `const fs=require("fs");fs.writeFileSync("running","");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(sentinel)})){clearInterval(t);process.stdout.write("A finished\\n");process.exit(0);}},25);setTimeout(()=>process.exit(124),20000);`);
  const b = spawnOne(ids[1]!, 'require("fs").writeFileSync("running","");setTimeout(() => process.exit(0), 20_000)');
  for (const one of ids) await pollUntil(() => existsSync(join(f.root, `wt-${one.label}`, "running")), { timeoutMs: 15_000, label: () => `build ${one.label}'s agent to run (its host: ${JSON.stringify(inspectRunHost(f.stateDir, one.runId, probe))})` });
  return { runA: ids[0]!.runId, runB: ids[1]!.runId, a, b, sentinel };
}

test("c7-rollback: a run that finished behind the activation gate keeps its record, so the restored version closes it out from its exit record", async () => {
  const probe = sandboxAwareProbe();
  const f = fixture({ oldAdopt: true });
  try {
    const w = await twoGatedBuilds(f, probe);
    let gatedDuringRestart = false;
    let gatedDuringRollbackStop = false;
    let activationDuringRollbackStop: boolean | undefined;
    let gatedDuringRestoredRestart = true;
    const outcome = await f.start({
      hostProbe: probe,
      stopService: async unit => {
        if (f.calls.filter(c => c === "stop").length >= 1) {
          // Stopping the failed version during rollback: the activation gate MUST stay up until it exits and the
          // database backup is back, or the dying worker wakes up, settles exited runs, and deletes run-host records.
          gatedDuringRollbackStop = updateActivationGated(f.stateDir);
          activationDuringRollbackStop = readRuntimeUpdate(f.stateDir)?.activation;
        }
        await f.system.stopService(unit);
      },
      restartService: async unit => {
        await f.system.restartService(unit);
        if (f.calls.filter(c => c === "restart").length > 1) {
          gatedDuringRestoredRestart = updateActivationGated(f.stateDir);
          return;
        }
        // The new worker, behind the gate, sees build A finish and closes it out in the new database.
        gatedDuringRestart = updateActivationGated(f.stateDir);
        writeFileSync(w.sentinel, "go");
        expect(await waitForHostExit(w.a, probe, 8_000), `build A's host is still ${inspectRunHost(f.stateDir, w.runA, probe).status}`).toBe(true);
        const d = f.db(); try { d.prepare("UPDATE run SET outcome='built', finished_at='x' WHERE id=?").run(w.runA); } finally { d.close(); }
      },
      healthy: async j => j.phase === "rolling-back",
    }, "now");
    expect(gatedDuringRestart).toBe(true);
    expect(gatedDuringRollbackStop).toBe(true);
    expect(activationDuringRollbackStop).toBe(true);
    expect(gatedDuringRestoredRestart).toBe(false);
    expect(outcome.phase, outcome.message).toBe("restored");
    // The snapshot came back: build A is open again, and its record still points at its exit record.
    const d = f.db(); try { expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(w.runA)!["outcome"]).toBeNull(); } finally { d.close(); }
    const a = inspectRunHost(f.stateDir, w.runA, probe);
    expect(a.status).toBe("exited");
    if (a.status === "exited") { expect(a.exit.code).toBe(0); expect(a.exit.stdout).toContain("A finished"); }
    expect(inspectRunHost(f.stateDir, w.runB, probe).status).toBe("alive");
    // Kept aside: what the new worker wrote is not lost.
    expect(outcome.journal?.keptAside).toBeTruthy();
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 40_000);

test("c7-rollback: on commit, records kept behind the gate go once their runs are closed; live runs keep theirs", async () => {
  const probe = sandboxAwareProbe();
  const f = fixture({ oldAdopt: true });
  try {
    const w = await twoGatedBuilds(f, probe);
    const outcome = await f.start({
      hostProbe: probe,
      restartService: async () => {
        f.calls.push("restart");
        writeFileSync(w.sentinel, "go");
        expect(await waitForHostExit(w.a, probe, 8_000), `build A's host is still ${inspectRunHost(f.stateDir, w.runA, probe).status}`).toBe(true);
        const d = f.db(); try { d.prepare("UPDATE run SET outcome='built', finished_at='x' WHERE id=?").run(w.runA); } finally { d.close(); }
      },
    }, "now");
    expect(outcome.phase, outcome.message).toBe("complete");
    expect(inspectRunHost(f.stateDir, w.runA, probe).status).toBe("no-host");
    expect(inspectRunHost(f.stateDir, w.runB, probe).status).toBe("alive");
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 40_000);

/** Spawn a live detached process that ignores stop.json (never exits on its own) and bind a valid v1 run-host record to it. */
function launchStubbornLiveHost(stateDir: string, runId: number, runtimeDist: string, cwd: string, probe: ProcessProbe, leaseId = "lease-rb-live") {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000);"], { detached: true, stdio: "ignore" });
  expect(child.pid).toBeDefined();
  const pid = child.pid!;
  const started = probe.start(pid)!;
  expect(started).not.toBeNull();
  const hostDir = createRunHostDir(stateDir, runId);
  hosts.track({ pid, started, hostDir }, probe);
  const specPath = join(hostDir, "spec.json");
  const specRaw = JSON.stringify({
    v: RUN_HOST_PROTOCOL_VERSION,
    runId,
    runtimeDist,
    hostDir,
    transport: "plain",
    file: process.execPath,
    args: ["-e", "setTimeout(() => {}, 30_000);"],
    cwd,
    env: {},
    secretEnv: [],
    owner: `stubborn-${runId}`,
  });
  writeFileSync(specPath, specRaw, { mode: 0o600 });
  const specDigest = createHash("sha256").update(specRaw).digest("hex");
  writeRunHostRecord(stateDir, {
    v: RUN_HOST_PROTOCOL_VERSION,
    runId,
    hostDir,
    specPath,
    specDigest,
    runtimeDist,
    pid,
    started,
    role: "builder",
    provider: "claude",
    model: null,
    taskRef: 1,
    taskId: "T-1",
    leaseId,
    branch: "toolroll/T-1",
    worktree: cwd,
    phase: "build",
    lastSeq: 0,
    createdAt: "2026-09-29T19:59:00.000Z",
  });
  return { pid, started, hostDir, specPath, specDigest };
}

test("Round-3 Blocker 3: switch/rollback to non-adopting runtime aborts and preserves claim & pointer when live or storage-error host outlives stop deadline", async () => {
  const probe = sandboxAwareProbe();

  const seedOpenRun = (f: ReturnType<typeof fixture>, wt: string): number => {
    const d = f.db();
    try {
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb-live',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
      return Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb-live','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
    } finally { d.close(); }
  };

  // 1. Pre-switch target without adoption (`newAdopt: false`): stubborn live host outlives stop deadline -> refused, claim & pointer preserved.
  {
    const f = fixture({ oldAdopt: true, newAdopt: false });
    try {
      const wt = join(f.root, "wt-b3-pre"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => { clock += 2_000; },
      }, "now");
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("refused");
      const inspected = inspectRunHost(f.stateDir, runId, probe, f.databaseFile);
      expect(inspected.status).toBe("alive");
      if (inspected.status === "alive") expect(inspected.record.pid).toBe(stubborn.pid);
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
        expect(d.prepare("SELECT state FROM task WHERE id='T-1'").get()!["state"]).toBe("running");
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 2. Auto-rollback (`restore()` with `oldAdopt: false`): live host outlives stop deadline -> needs-attention, claim & pointer preserved.
  {
    const f = fixture({ oldAdopt: false, newAdopt: true });
    try {
      const wt = join(f.root, "wt-b3-restore-alive"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => { clock += 2_000; },
        healthy: async j => j.phase === "rolling-back",
      }, "now");
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("needs-attention");
      const inspected = inspectRunHost(f.stateDir, runId, probe, f.databaseFile);
      expect(inspected.status).toBe("alive");
      if (inspected.status === "alive") expect(inspected.record.pid).toBe(stubborn.pid);
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 3. Auto-rollback (`restore()` with `oldAdopt: false`): host turns `storage-error` during stop wait -> needs-attention, claim & pointer preserved.
  {
    const f = fixture({ oldAdopt: false, newAdopt: true });
    try {
      const wt = join(f.root, "wt-b3-restore-err"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      let corrupted = false;
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => {
          clock += 2_000;
          if (!corrupted && existsSync(join(stubborn.hostDir, "stop.json"))) {
            corrupted = true;
            writeFileSync(stubborn.specPath, "{corrupt", { mode: 0o600 });
          }
        },
        healthy: async j => j.phase === "rolling-back",
      }, "now");
      expect(corrupted).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("needs-attention");
      expect(inspectRunHost(f.stateDir, runId, probe, f.databaseFile).status).toBe("storage-error");
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 4. Auto-rollback (`restore()` with `oldAdopt: false`): host crashes without exit.json during stop wait -> needs-attention, claim & pointer preserved.
  {
    const f = fixture({ oldAdopt: false, newAdopt: true });
    try {
      const wt = join(f.root, "wt-b3-restore-crash"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      let killed = false;
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => {
          clock += 2_000;
          if (!killed && existsSync(join(stubborn.hostDir, "stop.json"))) {
            killed = true;
            try { process.kill(-stubborn.pid, "SIGKILL"); } catch { /* ignore */ }
            await waitForHostExit({ pid: stubborn.pid, started: stubborn.started }, probe, 5_000);
          }
        },
        healthy: async j => j.phase === "rolling-back",
      }, "now");
      expect(killed).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("needs-attention");
      expect(inspectRunHost(f.stateDir, runId, probe, f.databaseFile).status).toBe("crashed");
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }
}, 30_000);

test("Round-4 Blocker 3: disappearing pointer during switch/rollback wait blocks hand-back until original host PID death is proven", async () => {
  const probe = sandboxAwareProbe();

  const seedOpenRun = (f: ReturnType<typeof fixture>, wt: string): number => {
    const d = f.db();
    try {
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb-live',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
      return Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb-live','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
    } finally { d.close(); }
  };

  // 1. Auto-rollback (`restore()` with `oldAdopt: false`): pointer vanishes while live host PID survives -> must stay blocked (zero hand-back).
  {
    const f = fixture({ oldAdopt: false, newAdopt: true });
    try {
      const wt = join(f.root, "wt-r4-b3-restore"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      let unlinked = false;
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => {
          clock += 2_000;
          if (!unlinked && existsSync(join(stubborn.hostDir, "stop.json"))) {
            unlinked = true;
            rmSync(runHostPointerPath(f.stateDir, runId), { force: true });
          }
        },
        healthy: async j => j.phase === "rolling-back",
      }, "now");
      expect(unlinked).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("needs-attention");
      expect(inspectRunHost(f.stateDir, runId, probe, f.databaseFile).status).toBe("no-host");
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
        expect(d.prepare("SELECT state FROM task WHERE id='T-1'").get()!["state"]).toBe("running");
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 2. Pre-switch (`newAdopt: false`): pointer vanishes while live host PID survives -> refused, claim preserved.
  {
    const f = fixture({ oldAdopt: true, newAdopt: false });
    try {
      const wt = join(f.root, "wt-r4-b3-pre"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      let unlinked = false;
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => {
          clock += 2_000;
          if (!unlinked && existsSync(join(stubborn.hostDir, "stop.json"))) {
            unlinked = true;
            rmSync(runHostPointerPath(f.stateDir, runId), { force: true });
          }
        },
      }, "now");
      expect(unlinked).toBe(true);
      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("refused");
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
        expect(d.prepare("SELECT state FROM task WHERE id='T-1'").get()!["state"]).toBe("running");
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }

  // 3. Pre-switch (`newAdopt: false`): pointer vanishes while live host survives on tick 1, wait stays blocked,
  //    then host PID dies on tick 2 -> switch proceeds and hands back only after death is proven.
  {
    const f = fixture({ oldAdopt: true, newAdopt: false });
    try {
      const wt = join(f.root, "wt-r4-b3-proven-dead"); mkdirSync(wt, { recursive: true });
      const runId = seedOpenRun(f, wt);
      const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
      let clock = Date.parse("2026-09-29T20:00:00Z");
      let ticksAfterStop = 0;
      let killedAfterUnlink = false;
      const outcome = await f.start({
        hostProbe: probe,
        now: () => new Date(clock),
        sleep: async () => {
          clock += 2_000;
          if (existsSync(join(stubborn.hostDir, "stop.json"))) {
            ticksAfterStop += 1;
            if (ticksAfterStop === 1) {
              rmSync(runHostPointerPath(f.stateDir, runId), { force: true });
            } else if (ticksAfterStop === 2 && !killedAfterUnlink) {
              killedAfterUnlink = true;
              try { process.kill(-stubborn.pid, "SIGKILL"); } catch { /* ignore */ }
              await waitForHostExit({ pid: stubborn.pid, started: stubborn.started }, probe, 5_000);
            }
          }
        },
      }, "now");
      expect(ticksAfterStop).toBeGreaterThanOrEqual(2);
      expect(killedAfterUnlink).toBe(true);
      expect(outcome.ok).toBe(true);
      expect(outcome.phase).toBe("complete");
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome, reason FROM run WHERE id=?").get(runId)).toEqual({ outcome: "failed", reason: "interrupted" });
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).not.toBeNull();
      } finally { d.close(); }
    } finally {
      await hosts.cleanup();
      f.close();
    }
  }
}, 30_000);

test("Round-5 Blocker 2: vanishing pointer during rollback persists host identity in update journal and stays blocked across update --resume until death is proven", async () => {
  const probe = sandboxAwareProbe();

  const seedOpenRun = (f: ReturnType<typeof fixture>, wt: string): number => {
    const d = f.db();
    try {
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb-live',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
      return Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb-live','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
    } finally { d.close(); }
  };

  const f = fixture({ oldAdopt: false, newAdopt: true });
  try {
    const wt = join(f.root, "wt-r5-b2-resume"); mkdirSync(wt, { recursive: true });
    const runId = seedOpenRun(f, wt);
    const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);
    let clock = Date.parse("2026-09-29T20:00:00Z");
    let unlinked = false;
    const overrides = {
      hostProbe: probe,
      now: () => new Date(clock),
      sleep: async () => {
        clock += 2_000;
        if (!unlinked && existsSync(join(stubborn.hostDir, "stop.json"))) {
          unlinked = true;
          rmSync(runHostPointerPath(f.stateDir, runId), { force: true });
        }
      },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    };

    // Attempt 1: pointer vanishes while live host survives -> blocked in needs-attention, host identity persisted in journal.
    const first = await f.start(overrides, "now");
    expect(unlinked).toBe(true);
    expect(first.ok).toBe(false);
    expect(first.phase).toBe("needs-attention");
    expect(inspectRunHost(f.stateDir, runId, probe, f.databaseFile).status).toBe("no-host");
    expect(readRuntimeUpdate(f.stateDir)?.switchRunHosts).toContainEqual({ runId, pid: stubborn.pid, started: stubborn.started });

    // Attempt 2 (`update --resume`): pointer is STILL missing and stubborn host PID is STILL alive -> MUST STAY BLOCKED!
    const resumedWhileAlive = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...overrides });
    expect(resumedWhileAlive.ok).toBe(false);
    expect(resumedWhileAlive.phase).toBe("needs-attention");
    expect(resumedWhileAlive.message).toMatch(new RegExp(`pid ${stubborn.pid}`));
    expect(readRuntimeUpdate(f.stateDir)?.switchRunHosts).toContainEqual({ runId, pid: stubborn.pid, started: stubborn.started });
    expect(readlinkSync(f.links[0]!)).toContain("0.7.0");
    {
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
        expect(d.prepare("SELECT state FROM task WHERE id='T-1'").get()!["state"]).toBe("running");
      } finally { d.close(); }
    }

    // Attempt 3: kill the original host PID, confirm exit, then `update --resume` succeeds even with pointer still absent.
    try { process.kill(-stubborn.pid, "SIGKILL"); } catch { /* ignore */ }
    expect(await waitForHostExit({ pid: stubborn.pid, started: stubborn.started }, probe, 5_000)).toBe(true);
    const resumedAfterDeath = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...overrides });
    expect(resumedAfterDeath.phase).toBe("restored");
    expect(readRuntimeUpdate(f.stateDir)?.switchRunHosts).toBeUndefined();
    expect(readlinkSync(f.links[0]!)).toBe(join(f.oldDist, "bin.js"));
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 30_000);

test("Round-5 Additional Rollback Blocker: dead unsupported-version pointer replacement never accepts replacement death for original live host", async () => {
  const probe = sandboxAwareProbe();
  const f = fixture({ oldAdopt: false, newAdopt: true });
  try {
    const wt = join(f.root, "wt-r5-b2-swap"); mkdirSync(wt, { recursive: true });
    let runId: number;
    {
      const d = f.db();
      try {
        d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
        d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
        const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb-live',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
        runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb-live','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
      } finally { d.close(); }
    }
    const stubborn = launchStubbornLiveHost(f.stateDir, runId, f.oldDist, wt, probe);

    // Spawn and kill a separate dummy process so we have a real already-dead (pid, started) identity.
    const dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000);"], { detached: true, stdio: "ignore" });
    expect(dummy.pid).toBeDefined();
    const deadPid = dummy.pid!;
    const deadStarted = probe.start(deadPid)!;
    expect(deadStarted).not.toBeNull();
    try { process.kill(-deadPid, "SIGKILL"); } catch { /* ignore */ }
    expect(await waitForHostExit({ pid: deadPid, started: deadStarted }, probe, 5_000)).toBe(true);

    let clock = Date.parse("2026-09-29T20:00:00Z");
    let swapped = false;
    const overrides = {
      hostProbe: probe,
      now: () => new Date(clock),
      sleep: async () => {
        clock += 2_000;
        if (!swapped && existsSync(join(stubborn.hostDir, "stop.json"))) {
          swapped = true;
          const replacementDir = createRunHostDir(f.stateDir, runId);
          const replacementSpecPath = join(replacementDir, "spec.json");
          const replacementSpecRaw = JSON.stringify({ v: RUN_HOST_PROTOCOL_VERSION + 99 });
          writeFileSync(replacementSpecPath, replacementSpecRaw, { mode: 0o600 });
          const replacementSpecDigest = createHash("sha256").update(replacementSpecRaw).digest("hex");
          writeRunHostRecord(f.stateDir, {
            v: RUN_HOST_PROTOCOL_VERSION,
            runId,
            hostDir: replacementDir,
            specPath: replacementSpecPath,
            specDigest: replacementSpecDigest,
            runtimeDist: f.oldDist,
            pid: deadPid,
            started: deadStarted,
            role: "builder",
            provider: "claude",
            model: null,
            taskRef: 1,
            taskId: "T-1",
            leaseId: "lease-rb-live",
            branch: "toolroll/T-1",
            worktree: wt,
            phase: "build",
            lastSeq: 0,
            createdAt: "2026-09-29T19:59:00.000Z",
          });
        }
      },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    };

    const first = await f.start(overrides, "now");
    expect(swapped).toBe(true);
    const inspectedNow = inspectRunHost(f.stateDir, runId, probe, f.databaseFile);
    expect(inspectedNow.status).toBe("unsupported-version");
    if (inspectedNow.status === "unsupported-version") {
      expect(inspectedNow.hostGone).toBe(true);
      expect(inspectedNow.record.pid).toBe(deadPid);
    }

    // Original live host MUST still block rollback (zero hand-back, runtime not switched).
    expect(first.ok).toBe(false);
    expect(first.phase).toBe("needs-attention");
    expect(readlinkSync(f.links[0]!)).toContain("0.7.0");
    {
      const d = f.db();
      try {
        expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(runId)!["outcome"]).toBeNull();
        expect(d.prepare("SELECT released_at FROM claim WHERE lease_id='lease-rb-live'").get()!["released_at"]).toBeNull();
        expect(d.prepare("SELECT state FROM task WHERE id='T-1'").get()!["state"]).toBe("running");
      } finally { d.close(); }
    }

    // `update --resume` while original host is STILL alive MUST also stay blocked!
    const resumedWhileAlive = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...overrides });
    expect(resumedWhileAlive.ok).toBe(false);
    expect(resumedWhileAlive.phase).toBe("needs-attention");
    expect(readlinkSync(f.links[0]!)).toContain("0.7.0");

    // Only once original host PID death is proven may `update --resume` complete rollback.
    try { process.kill(-stubborn.pid, "SIGKILL"); } catch { /* ignore */ }
    expect(await waitForHostExit({ pid: stubborn.pid, started: stubborn.started }, probe, 5_000)).toBe(true);
    const resumedAfterDeath = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...overrides });
    expect(resumedAfterDeath.phase).toBe("restored");
    expect(readlinkSync(f.links[0]!)).toBe(join(f.oldDist, "bin.js"));
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 30_000);

test("Blockers 6B & 16B + Simplification: engine-only rollback stops engine hosts while preserving legacy hosts, refuses exited host with live PID, and journals final-inspection replacement host", async () => {
  const probe = sandboxAwareProbe();
  // 1) Rollback to a 0.9.155-like target (`oldAdopt: true`, no `custodyReceipts`) stops engine-owned hosts while leaving legacy hosts untouched.
  const f = fixture({ oldAdopt: true, newAdopt: true });
  try {
    const wtEng = join(f.root, "wt-eng"); mkdirSync(wtEng, { recursive: true });
    const wtLeg = join(f.root, "wt-leg"); mkdirSync(wtLeg, { recursive: true });
    let engRunId: number;
    let legRunId: number;
    {
      const d = f.db();
      try {
        d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
        d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-2','Legacy run','running','2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run();
        d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
        d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-2')");
        const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
        const ref2 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-2'").get()!["id"]);
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-eng',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-leg',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref2);
        engRunId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-eng','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wtEng).lastInsertRowid);
        legRunId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-leg','worker','builder','claude','toolroll/T-2',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref2, wtLeg).lastInsertRowid);
      } finally { d.close(); }
    }
    const engHost = launchStubbornLiveHost(f.stateDir, engRunId, f.oldDist, wtEng, probe, "lease-eng");
    const legHost = launchStubbornLiveHost(f.stateDir, legRunId, f.oldDist, wtLeg, probe, "lease-leg");
    // Mark engRunId as engine-owned via run_launch:<id> (legRunId stays legacy/unbound).
    {
      const d = f.db();
      try {
        d.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)").run(
          `run_launch:${engRunId}`,
          JSON.stringify({ phase: "host-launch-started", hostDirName: basename(engHost.hostDir), specDigest: engHost.specDigest, pid: engHost.pid, started: engHost.started }),
          "2026-09-29T19:59:00Z",
        );
      } finally { d.close(); }
    }
    // Blocker 16B: even if exit.json is already written while engHost's PID is STILL ALIVE, rollback MUST NOT accept or unlink it!
    writeFileSync(join(engHost.hostDir, "exit.json"), JSON.stringify({
      v: 1, runId: engRunId, hostPid: engHost.pid, hostStarted: engHost.started, specDigest: engHost.specDigest,
      code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
      stdout: "", stderr: "", sessionId: null, lastSeq: 1, egressCounts: null, finishedAt: "2026-09-29T20:00:00Z", error: null,
    }) + "\n", { mode: 0o600 });

    let clock = Date.parse("2026-09-29T20:00:00Z");
    const origInstall = f.system.install;
    const overrides = {
      hostProbe: probe,
      now: () => new Date(clock),
      sleep: async () => { clock += 5_000; },
      install: async (...args: Parameters<typeof origInstall>) => {
        const dist = await origInstall(...args);
        writeFileSync(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, runHostProtocol: [1] }));
        return dist;
      },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    };
    const blocked = await f.start(overrides, "now");
    expect(blocked.ok).toBe(false);
    expect(blocked.phase).toBe("needs-attention");
    // Engine host pointer MUST still exist (not unlinked while PID alive!) and legacy host MUST NOT have received stop.json.
    expect(existsSync(runHostPointerPath(f.stateDir, engRunId))).toBe(true);
    expect(existsSync(join(legHost.hostDir, "stop.json"))).toBe(false);
    expect(readRuntimeUpdate(f.stateDir)?.switchRunHosts).toContainEqual({ runId: engRunId, pid: engHost.pid, started: engHost.started });
  } finally {
    await hosts.cleanup();
    f.close();
  }

  // 2) Blocker 6B: a replacement host first observed during the final inspection in stopLiveRunHostsForSwitch
  //    is journaled into j.switchRunHosts BEFORE refusal.
  const f2 = fixture({ oldAdopt: false, newAdopt: true });
  try {
    const wt = join(f2.root, "wt-b6b"); mkdirSync(wt, { recursive: true });
    let runId: number;
    {
      const d = f2.db();
      try {
        d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
        d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
        const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-rb-live',?,1,'worker','2026-09-29T19:59:00Z','2026-09-29T21:00:00Z','2026-09-29T19:59:00Z')").run(ref1);
        runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-rb-live','worker','builder','claude','toolroll/T-1',?,'2026-09-29T19:59:00Z','2026-09-29T19:59:00Z')").run(ref1, wt).lastInsertRowid);
      } finally { d.close(); }
    }
    const orig = launchStubbornLiveHost(f2.stateDir, runId, f2.oldDist, wt, probe, "lease-rb-live");
    let replacement: ReturnType<typeof launchStubbornLiveHost> | null = null;
    let swapped = false;
    let clock = Date.parse("2026-09-29T20:00:00Z");
    const outcome = await f2.start({
      hostProbe: probe,
      now: () => new Date(clock),
      sleep: async () => {
        clock += 5_000;
        if (!swapped && existsSync(join(orig.hostDir, "stop.json"))) {
          swapped = true;
          // Kill orig, wait until gone, then immediately swap a brand-new live replacement right before final inspection.
          const realOrig = realProcessProbe.start(orig.pid);
          if (realOrig !== null && realOrig === orig.started) {
            try { process.kill(-orig.pid, "SIGKILL"); } catch { /* ignore */ }
          }
          await waitForHostExit({ pid: orig.pid, started: orig.started }, probe, 5_000);
          // Advance clock past the wait deadline so the loop exits immediately into final inspection with replacement on disk!
          clock += 30_000;
          replacement = launchStubbornLiveHost(f2.stateDir, runId, f2.oldDist, wt, probe, "lease-rb-live");
        }
      },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    }, "now");
    expect(swapped).toBe(true);
    expect(replacement).not.toBeNull();
    expect(outcome.ok, outcome.message).toBe(false);
    expect(outcome.phase, outcome.message).toBe("needs-attention");
    expect(readRuntimeUpdate(f2.stateDir)?.switchRunHosts, outcome.message).toContainEqual({
      runId,
      pid: replacement!.pid,
      started: replacement!.started,
    });
  } finally {
    await hosts.cleanup();
    f2.close();
  }
}, 30_000);
