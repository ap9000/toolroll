/** Consolidated Coding Handoff receipt/seal & browser-deployment coding catalog/recovery tests. */
import { test, expect, describe } from "vitest";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, statSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { spawn, spawnSync as realSpawnSync, type ChildProcess } from "node:child_process";
import { openStore, type Database } from "../store.js";
import { CodingWorkspace, parseReceipt, sealPayload } from "./coding-compat.js";
import { learningSha } from "../project-learning.js";
import { installUpdateGate, freezeUpdateGate, removeUpdateGate, updateGateOwned } from "../update-gate.js";
import { loadCodingDeploymentRuntime, observeCodingDeployment, backupCodingDeployment, verifyCodingDeploymentBackup, assertCodingDeploymentStopped, releaseStaleCodingDeployment } from "../../scripts/deploy-coding.mjs";
import { browserDeployment, openDeploymentDatabase, snapshotBackup } from "../../scripts/deploy-phases.mjs";
import { listProcesses, serviceStopper } from "../../scripts/deploy-stop.mjs";
import { deploymentChild } from "../../test/deploy-process.js";
import { fakePid } from "../../test/fake-pid.js";
import { deployment, killedAtStarting, migratedRows, quietly, tamper } from "../../test/deploy-phases-fixture.js";

describe("coding handoff receipt & seal", () => {
  const row = {
    id: "16fa380ba1c5fb2d15237633f2adad71",
    payload: '{"sessionId":"4f42cd3876f6f7dcaff2a1f00a8f5161","repo":"/private/tmp/toolroll-coding-fixture/project","base":"ea32c62c8583c0c4d78934a9c281339a6cc3e62f","candidate":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","title":"Shorten the mobile labels","originalPrompt":"Make the mobile labels shorter.","changedPaths":["mobile.md","src/labels.ts"],"version":1,"identity":"0c4675e1e620edb42cad6c204898605b137491c375a6e6d98f74e6fc61b2419a","actor":"operator","generation":1,"goal":"Mobile labels are short enough for phones.","acceptance":[{"id":"c1","statement":"Mobile labels fit on one line","how":null,"evidence":["check"]},{"id":"c2","statement":"The welcome screen shows the short label","how":"Open it at phone width","evidence":["check","screenshot"]}],"outOfScope":"Verify the saved candidate only. Further code changes need a new review task.","id":"16fa380ba1c5fb2d15237633f2adad71","taskId":"coding-review-16fa380ba1c5fb2d15237633f2adad71","branch":"toolroll/coding-review-16fa380ba1c5fb2d15237633f2adad71"}',
    sha: "7ae1d57d93be544dc03f7d36569446702f39919a420f1250a4f3cabfd9d8c057",
    created_at: "2026-10-04T18:20:00.000Z",
  };
  const scopeDigest = "dddddddddddddddddddddddddddddddd", scopeSha = "72807271a719af8760040f78916ac13dcb3be33c498cedf5f9f30dc57b1a60d9";
  const scopePayload = `{"version":1,"id":"16fa380ba1c5fb2d15237633f2adad71","receiptSha256":"7ae1d57d93be544dc03f7d36569446702f39919a420f1250a4f3cabfd9d8c057","scopeDigest":"${scopeDigest}"}`;
  const resealed = (payload: string) => ({ ...row, payload, sha: learningSha(payload) });

  test("reads as saved, seal matches byte for byte, verifies sha/identity/schema", () => {
    const receipt = parseReceipt(row);
    expect(JSON.stringify(receipt)).toBe(row.payload); expect(receipt.taskId).toBe(`coding-review-${row.id}`);
    const seal = sealPayload(receipt, scopeDigest);
    expect(seal).toBe(scopePayload); expect(learningSha(seal)).toBe(scopeSha);
    expect(() => parseReceipt({ ...row, sha: "0".repeat(64) })).toThrow("The coding handoff receipt could not be verified.");
    const terms = JSON.parse(row.payload) as Record<string, unknown>;
    expect(() => parseReceipt(resealed(JSON.stringify({ ...terms, goal: "A different goal." })))).toThrow("The coding handoff receipt identity could not be verified.");
    expect(() => parseReceipt({ ...resealed(row.payload), id: "f".repeat(32) })).toThrow("The coding handoff receipt identity could not be verified.");
    expect(() => parseReceipt(resealed(JSON.stringify({ ...terms, version: 2 })))).toThrow("The coding handoff receipt could not be read: version: made by a newer Toolroll");
    expect(() => parseReceipt(resealed(JSON.stringify({ ...terms, changedPaths: "mobile.md" })))).toThrow("changedPaths: must be an array");
  });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "so-browser-coding-update-")), database = join(root, "orders.db"), stage = join(root, "stage");
  mkdirSync(stage); const store = openStore(database);
  const record: { id: string; codingBackupPath?: string; codingBackupHash?: string; codingCatalogExpected?: boolean } = { id: randomUUID() };
  return { root, database, stage, store, record, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}
const browserDb = (snapshot: (db: DatabaseSync) => unknown = () => [], copy: typeof backup = backup) => ({
  openDeploymentDatabase: openDeploymentDatabase as (file: string, options?: { readOnly?: boolean }, waitMs?: number) => DatabaseSync,
  snapshotBackup: (db: DatabaseSync, target: string, validate?: (db: DatabaseSync) => void) => snapshotBackup(db, target, validate, { snapshot, backup: copy }) as Promise<unknown>,
});

test("legacy runtime, WAL backup, shutdown check, late backup, and broken module check", async () => {
  const f0 = fixture();
  try {
    expect(await loadCodingDeploymentRuntime(f0.root)).toBeNull();
    await backupCodingDeployment(null, f0.database, f0.stage, f0.record); verifyCodingDeploymentBackup(null, f0.database, f0.stage, f0.record);
    assertCodingDeploymentStopped(null, f0.database, f0.store.raw()); expect(f0.record.codingCatalogExpected).toBe(false);
    writeFileSync(`${f0.database}.coding.sqlite`, "foreign catalog");
    await expect(backupCodingDeployment(null, f0.database, f0.stage, f0.record)).rejects.toThrow("installed runtime cannot safely");
    expect(() => assertCodingDeploymentStopped(null, f0.database, f0.store.raw())).toThrow("installed runtime cannot safely");
  } finally { f0.close(); }

  const f = fixture(), coding = await loadCodingDeploymentRuntime(resolve("dist")), file = `${f.database}.coding.sqlite`;
  const ws = new CodingWorkspace({ database: file, worktreeRoot: join(f.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) });
  const db = new DatabaseSync(file);
  try {
    const sess = { id: "retained-session", owner: "alex", generation: 1, repo: f.root, status: "ready", nativeThreadId: "native-saved", turnId: null };
    db.prepare("INSERT INTO coding_session(id,owner,generation,repo,document) VALUES(?,?,?,?,?)").run(sess.id, sess.owner, sess.generation, sess.repo, JSON.stringify(sess));
    db.prepare("INSERT INTO coding_item(session,id,payload) VALUES(?,?,?)").run(sess.id, "reply", JSON.stringify({ text: "Keep this committed WAL reply." }));
    db.prepare("INSERT INTO coding_custody(singleton,payload) VALUES(1,?)").run(JSON.stringify({ pid: fakePid(1), group: true, descendants: [{ pid: fakePid(2), group: false }], observationUnknown: false }));
    installUpdateGate(f.store.raw(), f.record.id);
    expect(() => assertCodingDeploymentStopped(coding, f.database, f.store.raw())).toThrow("not verified agent and tool shutdown");
    await backupCodingDeployment(coding, f.database, f.stage, f.record); expect(f.record.codingBackupHash).toMatch(/^[a-f0-9]{64}$/);
    verifyCodingDeploymentBackup(coding, f.database, f.stage, f.record);
    const copied = new DatabaseSync(f.record.codingBackupPath!, { readOnly: true });
    try {
      expect(copied.prepare("SELECT payload FROM coding_item").get()?.payload).toContain("committed WAL reply");
      expect(copied.prepare("SELECT payload FROM coding_custody").get()?.payload).toContain(String(fakePid(2)));
      expect(copied.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_coding_update_*'").get()?.n).toBe(0);
    } finally { copied.close(); }
    expect(statSync(f.record.codingBackupPath!).mode & 0o777).toBe(0o600);
    const origHash = f.record.codingBackupHash; await ws.close();
    assertCodingDeploymentStopped(coding, f.database, f.store.raw(), f.record);
    await backupCodingDeployment(coding, f.database, f.stage, f.record); expect(f.record.codingBackupHash).toBe(origHash);
    writeFileSync(f.record.codingBackupPath!, "changed backup");
    await expect(backupCodingDeployment(coding, f.database, f.stage, f.record)).rejects.toThrow("not overwritten");
    expect(readFileSync(f.record.codingBackupPath!, "utf8")).toBe("changed backup");
  } finally { db.close(); await ws.close(); f.close(); }

  const f2 = fixture();
  try {
    await backupCodingDeployment(null, f2.database, f2.stage, f2.record);
    await new CodingWorkspace({ database: `${f2.database}.coding.sqlite`, worktreeRoot: join(f2.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) }).close();
    expect(() => verifyCodingDeploymentBackup(coding, f2.database, f2.stage, f2.record)).toThrow("no verified deployment backup");
    await backupCodingDeployment(coding, f2.database, f2.stage, f2.record); verifyCodingDeploymentBackup(coding, f2.database, f2.stage, f2.record);
    assertCodingDeploymentStopped(coding, f2.database, f2.store.raw(), f2.record);
    writeFileSync(join(f2.root, "coding-update.js"), "import './missing-installed-dependency.js';\n");
    await expect(loadCodingDeploymentRuntime(f2.root)).rejects.toThrow();
  } finally { f2.close(); }
});

test.each(["backup", "verify", "stop"] as const)("browser %s refuses vanished or damaged coding catalog/backup", async action => {
  const f = fixture(), coding = await loadCodingDeploymentRuntime(resolve("dist")), file = `${f.database}.coding.sqlite`;
  const ws = new CodingWorkspace({ database: file, worktreeRoot: join(f.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) });
  try {
    expect(observeCodingDeployment(coding, f.database, f.record)).toBe(file);
    const saved = JSON.parse(JSON.stringify(f.record)); await ws.close(); rmSync(file);
    if (action === "backup") await expect(backupCodingDeployment(coding, f.database, f.stage, saved)).rejects.toThrow("disappeared");
    if (action === "verify") expect(() => verifyCodingDeploymentBackup(coding, f.database, f.stage, saved)).toThrow("disappeared");
    if (action === "stop") expect(() => assertCodingDeploymentStopped(coding, f.database, f.store.raw(), saved)).toThrow("disappeared");
  } finally { await ws.close(); f.close(); }

  const f2 = fixture(), f2File = `${f2.database}.coding.sqlite`, rt = { backupCodingCatalog: async () => { rmSync(f2File); } };
  try {
    writeFileSync(f2File, "observed"); await expect(backupCodingDeployment(rt, f2.database, f2.stage, f2.record)).rejects.toThrow("disappeared");
    expect(() => observeCodingDeployment(rt, f2.database, { codingCatalogExpected: "false" })).toThrow("presence is invalid");
  } finally { f2.close(); }
});

test.each(["missing", "changed", "linked"] as const)("browser final backup checks reject %s retained bytes without overwriting", async damage => {
  const f = fixture(), coding = await loadCodingDeploymentRuntime(resolve("dist"));
  await new CodingWorkspace({ database: `${f.database}.coding.sqlite`, worktreeRoot: join(f.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) }).close();
  try {
    await backupCodingDeployment(coding, f.database, f.stage, f.record); const target = f.record.codingBackupPath!;
    if (damage === "changed") writeFileSync(target, "changed retained bytes");
    else { renameSync(target, target + ".preserved"); if (damage === "linked") symlinkSync(target + ".preserved", target); }
    expect(() => verifyCodingDeploymentBackup(coding, f.database, f.stage, f.record)).toThrow("missing, linked or changed");
    await expect(backupCodingDeployment(coding, f.database, f.stage, f.record)).rejects.toThrow("not overwritten");
  } finally { f.close(); }
});

test("stale owner release, ledgering, and refusal when agent or active session lives", async () => {
  const f = fixture(), candidate = await loadCodingDeploymentRuntime(resolve("dist")), file = `${f.database}.coding.sqlite`;
  const sibling = fakePid(2), service = fakePid(3), agentPid = fakePid(4), stranger = fakePid(5);
  await new CodingWorkspace({ database: file, worktreeRoot: join(f.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) }).close();
  let db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE coding_owner SET token=?,pid=?,native_pid=?,clean=0").run(randomUUID(), service, agentPid); db.close();
    const orders = f.store.raw();
    expect(() => assertCodingDeploymentStopped(candidate, f.database, orders, f.record)).toThrow("not verified agent and tool shutdown");
    expect(() => releaseStaleCodingDeployment(candidate, f.database, orders, [stranger], f.record)).toThrow("not one this update stopped");
    expect(releaseStaleCodingDeployment(candidate, f.database, orders, [sibling, service], f.record)).toEqual({ pid: service, nativePid: agentPid });
    const releasedAt = (f.record as { codingOwnerReleasedAt?: string }).codingOwnerReleasedAt;
    expect(orders.prepare("SELECT at FROM action_ledger WHERE action='coding owner released'").get()).toEqual({ at: releasedAt });
    assertCodingDeploymentStopped(candidate, f.database, orders, f.record);
    expect(releaseStaleCodingDeployment(candidate, f.database, orders, [service], f.record)).toBeNull();
    expect(releaseStaleCodingDeployment({}, f.database, orders, [service], f.record)).toBeNull();
  } finally { if (db.isOpen) db.close(); f.close(); }

  const f2 = fixture(), file2 = `${f2.database}.coding.sqlite`;
  await new CodingWorkspace({ database: file2, worktreeRoot: join(f2.root, "worktrees"), permissions: () => ({ sandbox: "workspace-write" }) }).close();
  const proc = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    db = new DatabaseSync(file2);
    try {
      db.prepare("UPDATE coding_owner SET token=?,pid=?,native_pid=?,clean=0").run(randomUUID(), service, proc.pid!);
      expect(() => releaseStaleCodingDeployment(candidate, f2.database, f2.store.raw(), [service], f2.record)).toThrow(/agent process \d+ is still running/);
      db.prepare("UPDATE coding_owner SET native_pid=NULL").run();
      const s = { id: "live", owner: "alex", generation: 1, repo: f2.root, status: "working", turnId: "turn-1" };
      db.prepare("INSERT INTO coding_session(id,owner,generation,repo,document) VALUES(?,?,?,?,?)").run(s.id, s.owner, s.generation, s.repo, JSON.stringify(s));
      expect(() => releaseStaleCodingDeployment(candidate, f2.database, f2.store.raw(), [service], f2.record)).toThrow("1 coding session(s)");
    } finally { db.close(); }
  } finally { proc.kill(); f2.close(); }
});

test("prepare/swap/recovery lifecycle, snapshot guards, competing writers, stuck-service cleanup & finish phases", async () => {
  const d = await deployment({ codingCatalog: false });
  try {
    const backupFile = join(d.stage, "orders.backup.db"); d.hooks.freeze = d.appearCatalog;
    d.hooks.facts = () => { d.log.push(`facts ${existsSync(backupFile) ? "after" : "before"}`); if (!existsSync(backupFile)) { const w = d.orders(); try { w.exec("INSERT OR REPLACE INTO watch_lease VALUES('worker','/repo','owner',1,'now','later','now')"); } finally { w.close(); } } };
    await d.phases.prepare({ packageSha256: "staged" });
    expect(d.journals["admission-paused"]!.codingCatalogExpected).toBe(false); expect(d.journals.frozen!.codingCatalogExpected).toBe(true);
    expect(d.journal()).toMatchObject({ phase: "backup-verified", backupSha256: expect.stringMatching(/^[a-f0-9]{64}$/), codingBackupHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(d.gateOwned()).toBe(true);
  } finally { d.close(); }

  const d2 = await deployment();
  try { d2.hooks.codingBackup = () => { d2.current.completion.digest = "changed"; }; await expect(d2.phases.prepare({ packageSha256: "staged" })).rejects.toThrow("changed during backup"); expect(d2.journal().phase).toBe("frozen"); } finally { d2.close(); }

  const d3 = await deployment();
  try { await d3.rehearsed(); tamper(d3.codingBackup); await expect(d3.phases.swap()).rejects.toThrow("retained coding backup"); expect(d3.journal().phase).toBe("rehearsed"); expect(quietly(() => d3.phases.recoverJournal())).toBe(true); expect([d3.journal().phase, d3.gateOwned()]).toEqual(["released", false]); } finally { d3.close(); }

  const d4 = await deployment();
  try { await d4.rehearsed(); let stops = 0; d4.hooks.stopped = () => { if (++stops === 2) tamper(d4.codingBackup); }; await expect(d4.phases.swap()).rejects.toThrow("retained coding backup"); expect(d4.journal().phase).toBe("migrated"); } finally { d4.close(); }

  const d5 = await deployment();
  try {
    const consolePid = fakePid(8), worker = fakePid(9), restarted = fakePid(10);
    (d5.services.old as Record<string, unknown>)["roles"] = [{ role: "console", pid: consolePid }, { role: "worker", pid: worker }];
    await d5.rehearsed(); (d5.services.old as Record<string, unknown>)["roles"] = [{ role: "console", pid: consolePid }, { role: "worker", pid: restarted }];
    let released: number[] = []; d5.hooks.stopped = p => { released = p; }; await d5.phases.swap();
    expect(released).toEqual([fakePid(1), fakePid(2), consolePid, worker, restarted]); expect(d5.journal()).toMatchObject({ phase: "started" });
  } finally { d5.close(); }

  const d6 = await deployment({ codingCatalog: false });
  try { await d6.rehearsed(); d6.hooks.sleep = () => { if (!existsSync(`${d6.database}.coding.sqlite`)) d6.appearCatalog(); }; await d6.phases.swap(); expect(d6.journal()).toMatchObject({ phase: "started", codingCatalogExpected: true, codingBackupHash: expect.stringMatching(/^[a-f0-9]{64}$/) }); } finally { d6.close(); }

  const f = fixture(), target = join(f.stage, "orders.backup.db");
  f.store.raw().exec("CREATE TABLE snapshot_probe(value INTEGER); INSERT INTO snapshot_probe VALUES(1)");
  installUpdateGate(f.store.raw(), f.record.id); expect(freezeUpdateGate(f.store.raw(), f.record.id)).toBe(true);
  f.store.raw().prepare("INSERT INTO watch_lease VALUES(?,?,?,?,?,?,?)").run("worker", "/repo", "incarnation", 1, "before", "later", "before");
  const helpers = browserDb(db => db.prepare("SELECT value FROM snapshot_probe").all(), async (db, p, o) => { f.store.raw().exec("INSERT INTO snapshot_probe VALUES(2); UPDATE watch_lease SET heartbeat_at='after'"); return backup(db, p, o); });
  const orig = helpers.openDeploymentDatabase(f.database, { readOnly: true });
  try {
    await helpers.snapshotBackup(orig, target, v => expect(v.prepare("SELECT heartbeat_at FROM watch_lease").get()?.heartbeat_at).toBe("before"));
    const copy = helpers.openDeploymentDatabase(target, { readOnly: true });
    try { expect(copy.prepare("SELECT value FROM snapshot_probe").all()).toEqual([{ value: 1 }]); } finally { copy.close(); }
    expect(orig.prepare("SELECT value FROM snapshot_probe").all()).toEqual([{ value: 1 }, { value: 2 }]);
  } finally { orig.close(); f.close(); }

  for (const chg of ["gate", "schema", "completion", "check", "scope", "active-work"] as const) {
    const fc = fixture(), cur = { completion: { digest: "complete" }, gateDigest: "check", taskId: "task", repo: "/repo", scopeDigest: "scope" };
    const rec = { ...fc.record, schema: Number(fc.store.raw().prepare("SELECT version FROM schema_version").get()?.version), completion: { ...cur.completion }, gateDigest: cur.gateDigest, task: cur.taskId, repo: cur.repo, scopeDigest: cur.scopeDigest };
    let active = false;
    const guard = browserDeployment({ candidateHead: "c".repeat(40), oldRt: { gate: { updateGateOwned } }, facts: () => cur, quiet: () => { if (active) throw Error("Current work must finish first"); }, requireTrue: (ok: unknown, m: string) => { if (!ok) throw Error(m); } }).verifyPreparedDatabase as (db: DatabaseSync | Database, r: Record<string, unknown>) => void;
    installUpdateGate(fc.store.raw(), rec.id); expect(freezeUpdateGate(fc.store.raw(), rec.id)).toBe(true);
    const h2 = browserDb(() => [], async (db, p, o) => {
      const r = await backup(db, p, o);
      if (chg === "gate") removeUpdateGate(fc.store.raw(), rec.id);
      if (chg === "schema") fc.store.raw().exec("UPDATE schema_version SET version=version+1");
      if (chg === "completion") cur.completion.digest = "changed";
      if (chg === "check") cur.gateDigest = "changed";
      if (chg === "scope") cur.scopeDigest = "changed";
      if (chg === "active-work") active = true;
      return r;
    });
    const o2 = h2.openDeploymentDatabase(fc.database, { readOnly: true });
    try { await h2.snapshotBackup(o2, join(fc.stage, "orders.backup.db"), v => guard(v, rec)); expect(() => guard(fc.store.raw(), rec)).toThrow(/preparation schema|completed result|Current work/); } finally { o2.close(); fc.close(); }
  }

  const dl = await deployment(); let child: ReturnType<typeof deploymentChild> | undefined;
  try {
    await dl.rehearsed(); const jFile = join(dl.stage, "deployment.json");
    child = deploymentChild(`import{acquireDeploymentLock}from${JSON.stringify(new URL("../../dist/deploy-lock.js", import.meta.url).href)};import{browserDeployment}from${JSON.stringify(new URL("../../scripts/deploy-phases.mjs", import.meta.url).href)};const l=acquireDeploymentLock(${JSON.stringify(jFile)});process.send('acquiring');const d=browserDeployment({journalFile:${JSON.stringify(jFile)},deploymentLock:l,candidateHead:'${"c".repeat(40)}'});try{process.send({recovered:d.recoverJournal()});}finally{l.release();process.disconnect();}`);
    dl.phases.save(dl.journal(), "starting"); dl.deploymentLock.release();
    expect(await child.message()).toBe("acquiring"); expect(await child.message()).toEqual({ recovered: false }); expect((await child.closed).code).toBe(0);
  } finally { await child?.stop(); dl.close(); }

  const failed = await (async () => { const fl = await deployment(); await fl.rehearsed(); fl.services.starts = false; await expect(fl.phases.swap()).rejects.toThrow("did not come up"); fl.reset(); return fl; })();
  try { expect(quietly(() => failed.phases.recoverJournal())).toBe(true); expect([failed.journal().phase, failed.gateOwned(), migratedRows(failed)]).toEqual(["released", false, false]); } finally { failed.close(); }

  const spawned: ChildProcess[] = [], tree: { supervisor: number; up: number; role: number }[] = [], pause = (ms: number) => new Promise(r => setTimeout(r, ms)); // guard: bound the poll interval of waitP below, which waits on a pid and gives up at 8 s
  const sd = await deployment({ wrap: args => {
    const stopper = serviceStopper({ database: args["database"], spawnSync: realSpawnSync, kill: (p: number, s: NodeJS.Signals) => process.kill(p, s), sleep: pause, say: args["say"], loaded: () => false, graceMs: 300, termMs: 300, killMs: 2_000 }), fake = args["spawnSync"];
    return { ...args, leftFrom: stopper.leftFrom, processes: stopper.processes, stopProcesses: stopper.stopProcesses, verifyServiceStopped: (p: number[], dist: string) => stopper.verifyServiceStopped(p, dist),
      spawnSync: (cmd: string, argv: string[], o: unknown) => { if (basename(cmd) === "launchctl" && argv[0] === "bootout") for (const t of tree) try { process.kill(t.supervisor, "SIGTERM"); } catch {} return fake(cmd, argv, o); } };
  } });
  const dist = join(sd.root, "installed", "dist"); mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "controller-service.js"), `const{spawn}=require('node:child_process');const c=spawn(process.argv[2],process.argv.slice(3),{stdio:'ignore'});process.on('SIGTERM',()=>{c.kill('SIGTERM');process.exit(0);});setInterval(()=>{},1000);`);
  writeFileSync(join(dist, "cli.js"), `const{spawn}=require('node:child_process');process.on('SIGTERM',()=>{});spawn(process.execPath,[__dirname+'/up-role-child.js','worker'],{stdio:'ignore'});setInterval(()=>{},1000);`);
  writeFileSync(join(dist, "up-role-child.js"), "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);");
  const sup = spawn(process.execPath, [join(dist, "controller-service.js"), process.execPath, join(dist, "cli.js"), "up", "--db", sd.database, "--port", "4180"], { stdio: "ignore" }); spawned.push(sup);
  try {
    const waitP = async (fn: () => { pid: number } | undefined) => { for (const end = Date.now() + 8000; Date.now() < end;) { const v = fn(); if (v) return v; await pause(50); } throw Error("timeout"); };
    const up = await waitP(() => listProcesses(realSpawnSync)?.find(r => r.ppid === sup.pid && r.command.includes("cli.js up")));
    const role = await waitP(() => listProcesses(realSpawnSync)?.find(r => r.ppid === up.pid && r.command.endsWith("up-role-child.js worker")));
    tree.push({ supervisor: sup.pid!, up: up.pid, role: role.pid });
    sd.services.old = { supervisor: sup.pid!, children: [up.pid], commands: [], roles: [{ role: "worker", pid: role.pid }] } as typeof sd.services.old;
    await sd.rehearsed(); await expect(sd.phases.swap()).rejects.toThrow("Historical PIDs"); expect(sd.journal().phase).toBe("stopping");
  } finally { for (const r of listProcesses(realSpawnSync) ?? []) if (r.command.includes(sd.root)) try { process.kill(r.pid, "SIGKILL"); } catch {} for (const c of spawned) try { c.kill("SIGKILL"); } catch {} sd.close(); }

  const badPhase = await deployment();
  try {
    await badPhase.rehearsed(); expect(() => badPhase.phases.save(badPhase.journal(), "almost-started")).toThrow("not a deployment phase");
    const k = await killedAtStarting();
    try {
      const lease = (hb: string) => { const db = k.orders(); try { db.prepare("INSERT OR REPLACE INTO watch_lease VALUES('worker','/repo','owner',1,?,?,?)").run(hb, new Date(Date.now() + 3_600_000).toISOString(), hb); } finally { db.close(); } };
      lease(new Date(Date.now() - 3_600_000).toISOString()); k.hooks.sleep = () => { lease(new Date().toISOString()); };
      await k.phases.finish(); expect(k.journal().phase).toBe("deployed");
    } finally { k.close(); }
  } finally { badPhase.close(); }
}, 60_000);
