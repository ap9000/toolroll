import { listenLocal } from "../test/test-world.js";
import { afterEach, test, expect } from "vitest";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_CRASH_RECOVERIES, openStore, rebindAdoptedRunClaim, retireCrashedRunHost, settleProcesslessClaims, taskCrashRecoveryCount } from "./store.js";
import { readRuntimeUpdateJournal } from "./contracts/update-journal.js";
import { createRunHostDir, inspectRunHost, liveRunHostRuntimes, readRunHostRecord, removeRunHostRecord, RUN_HOST_PROTOCOL_VERSION, spawnRunHost, superviseRunHost, writeRunHostRecord } from "./run-host.js";
import { abandonRuntimeUpdate, checkProvenance, countOpenAgents, descendantsOf, estimateRestartSeconds, lastCompletedUpdate, launchRuntimeUpdate, machineSystem, prepareRuntimeUpdate, pruneRuntimes, readRuntimeUpdate, releaseStalledUpdate, requestRuntimeUpdateCancel, requestRuntimeUpdateNow, resumeRuntimeUpdate, runtimeUpdateStatus, markWhatsNewSeen, startRuntimeRollback, startRuntimeUpdate, PROVENANCE_REPOSITORY, PROVENANCE_WORKFLOW, UPDATE_JOB_LABEL, UPDATE_STEPS, type UpdateSystem } from "./toolroll-update.js";
import { REGISTRY, setUpdateChecks } from "./releases.js";
import { runUpdateCommand } from "./toolroll-update-cli.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { TARBALL, sha512, provenance, fixture, scriptedLaunchctl, scriptedNpm, SERVICE_PID, RESTARTED_SERVICE_PID, createRunHostTracker, hostGuard, sandboxAwareProbe, waitForHostExit } from "../test/toolroll-update-kit.js";
import { fakePid } from "../test/fake-pid.js";

const hosts = createRunHostTracker();
afterEach(async () => { await hosts.cleanup(); });

test("c1: a scripted update runs verify, drain, backup, rehearse, switch, restart and health in order", async () => {
  const f = fixture();
  try {
    const outcome = await f.start();
    expect(outcome.ok).toBe(true);
    const j = outcome.journal!;
    expect(j.phase).toBe("complete");
    expect(j.steps.map(s => s.phase)).toEqual([...UPDATE_STEPS, "complete"]);
    expect(f.phases.filter(p => (UPDATE_STEPS as readonly string[]).includes(p)).filter((p, i, all) => all.indexOf(p) === i)).toEqual([...UPDATE_STEPS]);
    expect(f.calls).toEqual(["install", "stop", "rehearse", "restart", "health"]);
    // Staged beside the current runtime, never over it.
    expect(j.to.dist.startsWith(join(f.stateDir, "staged-upgrades"))).toBe(true);
    expect(readFileSync(join(f.oldDist, "bin.js"), "utf8")).toBe("// 0.6.0");
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(j.to.dist, "bin.js"));
    expect(readFileSync(f.unit, "utf8")).toBe(f.unitText.replaceAll(f.oldDist, j.to.dist));
    expect(j.package).toMatchObject({ repository: PROVENANCE_REPOSITORY, workflow: PROVENANCE_WORKFLOW });
    expect(j.rehearsal?.rows).toBeGreaterThan(0);
    expect(existsSync(j.backupPath!)).toBe(true);
    expect(f.paused()).toBe(false);
    expect(f.ledger()).toEqual([{ action: "toolroll updated", outcome: "complete", detail: "0.6.0 → 0.7.0", actor: "ada" }]);
    expect(runtimeUpdateStatus(f.stateDir).whatsNew).toEqual({ version: "0.7.0", notes: ["Updates from the console", "Faster chat"] });
    markWhatsNewSeen(f.stateDir);
    expect(runtimeUpdateStatus(f.stateDir).whatsNew).toBeNull();
  } finally { f.close(); }
});

test("saved unknown phases and unchecked information keep status and recovery actions available", async () => {
  const f = fixture();
  try {
    const prepared = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now" }, f.system.now());
    if ("refused" in prepared) throw Error(prepared.refused);
    const info = { actor: null, detail: null, error: null, finishedAt: null, notes: { legacy: true }, seen: null };
    const step = { phase: "future-step", at: prepared.startedAt, laterField: true };
    const saved = { ...prepared, ...info, kind: "future-kind", when: "now" as const, phase: "future-phase", steps: [step] };
    // c8-no-drain (Finding #68): journal `when` strictly accepts only now | when-idle | at (never "quick").
    expect(readRuntimeUpdateJournal({ ...prepared, when: "quick" }).ok).toBe(false);
    expect(readRuntimeUpdateJournal({ ...prepared, when: "future-schedule" }).ok).toBe(false);
    const bytes = JSON.stringify(saved, null, 2);
    const file = join(f.stateDir, "toolroll-update.json");
    writeFileSync(file, bytes);
    expect(readRuntimeUpdate(f.stateDir)).toEqual(saved);
    expect(runtimeUpdateStatus(f.stateDir).journal).toEqual(saved);
    expect(requestRuntimeUpdateCancel(f.stateDir, f.system.now())).toContain("past the point it can be cancelled (future-phase)");
    abandonRuntimeUpdate(f.stateDir, prepared.id, "Job did not start", f.system.now());
    const stale = await resumeRuntimeUpdate(f.stateDir, f.system, "a-different-update");
    expect(stale).toMatchObject({ ok: true, phase: "future-phase", journal: saved });
    const active = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", when: "now" }, f.system);
    expect(active.message).toContain("already under way");
    expect(readFileSync(file, "utf8")).toBe(bytes);

    // An unknown phase keeps the legacy resume fallback; the old step survives the new transitions.
    writeFileSync(file, JSON.stringify({ ...saved, kind: "update" }));
    const resumed = await resumeRuntimeUpdate(f.stateDir, f.system, prepared.id);
    expect(resumed).toMatchObject({ ok: true, phase: "complete" });
    expect(resumed.journal!.steps[0]).toEqual(step);
    const completed = { ...resumed.journal!, ...info };
    writeFileSync(file, JSON.stringify(completed));
    writeFileSync(join(f.stateDir, "toolroll-update.last.json"), JSON.stringify(completed));
    expect(lastCompletedUpdate(f.stateDir)).toEqual(completed);
    const rollback = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: resumed.journal!.to, actor: "ada", when: "now" }, f.system);
    expect(rollback).toMatchObject({ ok: true, phase: "complete" });
  } finally { f.close(); }
});

test("c1: a failed health check restores the previous runtime and database on its own", async () => {
  const f = fixture();
  try {
    const outcome = await f.start({
      // The new service writes to the database, then never becomes healthy.
      restartService: async () => { f.calls.push("restart"); if (f.calls.filter(c => c === "restart").length > 1) return; const d = f.db(); try { d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-new','Written by 0.7.0','queued',?,?)").run("x", "x"); } finally { d.close(); } },
      healthy: async j => { f.calls.push("health"); return j.phase === "rolling-back"; },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.phase).toBe("restored");
    expect(outcome.message).toMatch(/did not pass its health check.*0\.6\.0 and its database were restored/);
    expect(outcome.journal!.steps.map(s => s.phase)).toEqual([...UPDATE_STEPS, "rolling-back", "restored"]);
    // The restored runtime is health-checked before the restore is reported.
    expect(f.calls.slice(-3)).toEqual(["stop", "restart", "health"]);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
    expect(f.tasks()).toEqual(["T-1"]);
    expect(f.paused()).toBe(false);
    expect(f.ledger().map(e => [e.action, e.outcome])).toEqual([["toolroll update failed", "restored"]]);
  } finally { f.close(); }
});

test("c1: an updater that dies at any step resumes from its journal and finishes", async () => {
  for (const crashAt of ["verifying", "backing-up", "switching", "restarting", "health"] as const) {
    const f = fixture();
    try {
      await expect(f.start({ checkpoint: phase => { if (phase === crashAt) throw Object.assign(Error("crash"), { simulatedCrash: true }); } })).rejects.toThrow("crash");
      expect(readRuntimeUpdate(f.stateDir)?.phase).toBe(crashAt);
      const outcome = await resumeRuntimeUpdate(f.stateDir, f.system);
      expect(outcome.phase).toBe("complete");
      expect(f.paused()).toBe(false);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(outcome.journal!.to.dist, "bin.js"));
      expect(readFileSync(f.unit, "utf8")).toBe(f.unitText.replaceAll(f.oldDist, outcome.journal!.to.dist));
    } finally { f.close(); }
  }
});

test("c2: a wrongly attributed package is refused before anything changes", async () => {
  for (const wrong of [{ repository: "https://github.com/someone/toolroll" }, { workflow: ".github/workflows/other.yml" }, { bytes: new TextEncoder().encode("other bytes") }, { version: "0.6.9" }]) {
    const f = fixture();
    try {
      const before = readFileSync(f.databaseFile);
      const outcome = await f.start({ attestations: async () => provenance(wrong) });
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toMatch(/Nothing was changed/);
      expect(f.calls).toEqual([]);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
      expect(f.paused()).toBe(false);
      expect(existsSync(join(outcome.journal!.stageDir, "runtime"))).toBe(false);
      expect(outcome.journal!.backupPath).toBeUndefined();
      expect(f.ledger().map(e => [e.action, e.outcome])).toEqual([["toolroll update refused", "refused"]]);
      expect(before.length).toBeGreaterThan(0);
    } finally { f.close(); }
  }
});

test("c2: an unverifiable package is refused: no provenance, wrong checksum, or no signatures", async () => {
  const cases: Partial<UpdateSystem>[] = [
    { release: async version => ({ version, tarball: "https://registry.npmjs.org/x.tgz", integrity: `sha512-${sha512(TARBALL).toString("base64")}`, attestations: null }) },
    { attestations: async () => ({ attestations: [] }) },
    { download: async () => new TextEncoder().encode("tampered") },
    { install: async () => { throw Object.assign(new (class Refusal extends Error {})("npm could not verify the package signatures. Nothing was changed.")); } },
  ];
  for (const overrides of cases) {
    const f = fixture();
    try {
      const outcome = await f.start(overrides);
      expect(outcome.ok).toBe(false);
      expect(["refused"]).toContain(outcome.phase);
      expect(f.calls).not.toContain("restart");
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
      expect(f.paused()).toBe(false);
      expect(f.ledger()).toHaveLength(1);
    } finally { f.close(); }
  }
  expect(() => checkProvenance(provenance(), "0.7.0", sha512(TARBALL).toString("hex"))).not.toThrow();
  expect(() => checkProvenance(provenance({ repository: "https://github.com/ap9000/toolroll-fork" }), "0.7.0", sha512(TARBALL).toString("hex"))).toThrow(/not ap9000\/toolroll/);
});

test("a rehearsal that would lose saved rows is refused and new work resumes", async () => {
  const f = fixture();
  try {
    const outcome = await f.start({ rehearse: async (_dist, copy) => { const d = new DatabaseSync(copy); try { d.exec("DELETE FROM task"); } finally { d.close(); } } });
    expect(outcome.phase).toBe("refused");
    expect(outcome.message).toMatch(/would change saved history in task/);
    expect(f.paused()).toBe(false);
    // The service stopped for the backup starts again, unchanged.
    expect(f.calls).toEqual(["install", "stop", "restart"]);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
  } finally { f.close(); }
});

test("c8-no-drain: --now starts immediately while work runs without pausing admission", async () => {
  const f = fixture();
  try {
    f.startRun();
    const outcome = await f.start({}, "now");
    expect(outcome.phase).toBe("complete");
    expect(f.calls).toEqual(["install", "stop", "rehearse", "restart", "health"]);
    expect(f.paused()).toBe(false);
    expect(f.ledger().map(e => [e.action, e.outcome])).toEqual([["toolroll updated", "complete"]]);
  } finally { f.close(); }
});

test("c8-no-drain: --when-idle waits read-only for running work without pausing new work, then updates", async () => {
  const f = fixture();
  try {
    const run = f.startRun();
    const waits: string[] = [];
    const outcome = await f.start({ sleep: async () => {
      const saved = readRuntimeUpdate(f.stateDir)!;
      expect(saved.phase).toBe("waiting-for-idle");
      expect(saved.waitingOn).toEqual(["T-1"]);
      waits.push(saved.detail);
      expect(f.paused()).toBe(false);
      // Admission stays completely open while waiting for idle.
      const d = f.db(); try {
        d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES(?,1,1,'r','x','2999-01-01T00:00:00Z','x')").run(`open-${waits.length}`);
        d.prepare("DELETE FROM claim WHERE lease_id=?").run(`open-${waits.length}`);
      } finally { d.close(); }
      if (waits.length === 2) f.finishRun(run);
    } }, "when-idle");
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBe("Waiting on 1 running agent (T-1). New work is not paused.");
    expect(outcome.phase).toBe("complete");
    expect(f.ledger().map(e => e.action)).toEqual(["toolroll updated"]);
  } finally { f.close(); }
});

test("c3: --at waits for its time, and a scheduled update can be cancelled", async () => {
  const f = fixture();
  try {
    let slept = 0;
    const outcome = await f.start({ sleep: async () => { slept++; if (slept === 1) expect(requestRuntimeUpdateCancel(f.stateDir)).toMatch(/Cancelling/); } }, "at", "03:00");
    expect(outcome.phase).toBe("cancelled");
    expect(f.calls).toEqual([]);
    expect(f.ledger().map(e => e.action)).toEqual(["toolroll update scheduled", "toolroll update cancelled"]);
  } finally { f.close(); }
});

test("c3: --rollback returns to the previous runtime and its backup, keeping a copy of the current database", async () => {
  const f = fixture();
  try {
    const update = await f.start();
    expect(update.phase).toBe("complete");
    const d = f.db(); try { d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-2','After the update','queued','x','x')").run(); } finally { d.close(); }
    const outcome = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(outcome.phase).toBe("complete");
    expect(outcome.journal!.steps.map(s => s.phase)).toEqual([...UPDATE_STEPS, "complete"]);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
    expect(f.tasks()).toEqual(["T-1"]);
    const safety = new DatabaseSync(outcome.journal!.backupPath!, { readOnly: true });
    try { expect(safety.prepare("SELECT count(*) n FROM task WHERE id='T-2'").get()!["n"]).toBe(1); } finally { safety.close(); }
    expect(f.paused()).toBe(false);
    // The pre-update backup has no update entries; the rollback records itself afterwards.
    expect(f.ledger().map(e => [e.action, e.detail])).toEqual([["toolroll rolled back", "0.7.0 → 0.6.0 (back)"]]);
    expect(runtimeUpdateStatus(f.stateDir).whatsNew).toBeNull();
    const again = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", when: "when-idle" }, f.system);
    expect(again.message).toBe("There is no completed update to roll back.");
  } finally { f.close(); }
});

test("toolroll update: npx is current, previews change nothing, --now and --when-idle choose the mode", async () => {
  const f = fixture();
  try {
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    const deps = { system: f.system, current: f.current, databaseFile: f.databaseFile, latest: async () => ({ version: "0.7.0" }) };
    expect(await runUpdateCommand([], write, { ...deps, method: { kind: "npx", updateCommand: "npx toolroll@latest" } })).toBe(0);
    expect(lines.pop()).toMatch(/npx runs the latest Toolroll each time, so this one is current/);
    expect(await runUpdateCommand([], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(0);
    expect(lines.join("\n")).toMatch(/Update Toolroll 0\.6\.0 → 0\.7\.0[\s\S]*Add --yes to update/);
    expect(f.calls).toEqual([]);
    expect(await runUpdateCommand(["--now", "--at", "03:00"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(2);
    expect(await runUpdateCommand(["--quick"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(2);
    expect(await runUpdateCommand(["--yes", "--version", "0.6.0"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(0);
    expect(lines.pop()).toBe("Toolroll 0.6.0 is current.");
    expect(await runUpdateCommand(["--yes", "--version", "0.5.0"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(1);
    expect(lines.pop()).toBe("Toolroll 0.5.0 is older than 0.6.0. Add --allow-downgrade to go back to it.");
    expect(await runUpdateCommand(["--rollback"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(1);
    // --yes --now updates immediately even while work is running.
    f.startRun();
    expect(await runUpdateCommand(["--yes", "--now"], write, { ...deps, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" } })).toBe(0);
  } finally { f.close(); }
});

test("Settings → Updates: three buttons behind the password, --now carries work over, live steps, then What's new once", async () => {
  const f = fixture();
  let store = openStore(f.databaseFile);
  const alex = addApprover(store, "alex", new Date());
  if (!alex.ok) throw new Error("alex");
  const launched: { databaseFile: string; id: string }[] = [];
  const configDir = join(f.root, "config"); mkdirSync(configDir); setUpdateChecks(configDir, true);
  const checksEnv = process.env["TOOLROLL_NO_UPDATE_CHECK"]; delete process.env["TOOLROLL_NO_UPDATE_CHECK"];
  const consoleFor = (runtime: typeof f.current) => createDecisionServer({
    store, evidenceRoot: join(f.root, "evidence"), configDir, readWorkers: 0,
    updates: {
      latest: async () => ({ version: "0.7.0" }), method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" },
      current: runtime.version, dist: runtime.dist, launch: async args => { launched.push(args); },
    },
  });
  let server = consoleFor(f.current);
  const stopConsole = async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  };
  let base = await listenLocal(server);
  try {
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const get = async (path = "/settings/updates") => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    // The page shows the last check (docs/plans/get-side-effects.md): none yet, so Check now asks npm.
    let page = await get();
    expect(page).toContain("Not checked for a newer release yet.");
    const checkedNow = await fetch(`${base}/settings/updates/check`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf: /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]! }), redirect: "manual" });
    expect(checkedNow.headers.get("location")).toBe("/settings/updates");
    page = await get();
    expect(page).toContain("Toolroll 0.7.0 is available");
    expect(page).toMatch(/<input[^>]*type="password"[^>]*name="password"/);
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
    const post = async (fields: Record<string, string>, path = "/settings/updates") => decodeURIComponent((await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, version: "0.7.0", ...fields }), redirect: "manual" })).headers.get("location") ?? "");
    expect(await post({ when: "now", password: "wrong" })).toContain("problem=Enter your Toolroll password");
    expect(await post({ when: "now", password: alex.token, version: "0.5.0" })).toContain("problem=Toolroll 0.5.0 is not newer than 0.6.0");
    expect(launched).toEqual([]);
    // Updating while a run is active succeeds immediately (running agents carry over).
    f.startRun();
    expect(await post({ when: "now", password: alex.token })).toContain("said=Updating to 0.7.0.");
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ databaseFile: f.databaseFile, id: readRuntimeUpdate(f.stateDir)!.id });
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ when: "now", actor: "alex", to: { version: "0.7.0" } });
    // The real job stops the console before taking the write reservation. Running it
    // inside the POST lets synchronous upkeep wait on the backup it prevents finishing.
    await stopConsole();
    const update = await resumeRuntimeUpdate(f.stateDir, f.system, launched[0]!.id);
    expect(update.phase, update.message).toBe("complete");
    store = openStore(f.databaseFile);
    server = consoleFor(update.journal!.to);
    base = await listenLocal(server);
    page = await get();
    expect(page).toContain("What’s new in 0.7.0");
    expect(await get("/settings/updates?fragment=steps")).toMatch(/data-done="1".*data-step="health" data-state="done"/s);
    await post({}, "/settings/updates/seen");
    expect(await get()).not.toContain("What’s new in 0.7.0");
    expect(f.ledger().map(e => [e.action, e.actor])).toEqual([["toolroll updated", "alex"]]);
    const form = /<form[^>]*id="updates-rollback-form"[^>]*>[\s\S]*?<\/form>/.exec(page)?.[0] ?? "";
    const action = /action="([^"]+)"/.exec(form)?.[1];
    expect(action).toBe("/settings/updates/rollback");
    const reviewed = { version: "0.6.0", attemptId: update.journal!.id, password: alex.token };
    expect(form).toContain(`value="${reviewed.attemptId}"`);
    for (const changed of [{ password: "wrong" }, { version: "0.5.0" }, { attemptId: "older" }, { attemptId: "" }, { when: "now" }]) {
      expect(await post({ ...reviewed, ...changed }, action)).toContain("problem=");
    }
    expect(launched).toHaveLength(1);
    expect(await post(reviewed, action)).toContain("said=Rolling back to 0.6.0");
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ kind: "rollback", restoreFrom: { updateId: reviewed.attemptId } });
    await stopConsole();
    const rollback = await resumeRuntimeUpdate(f.stateDir, f.system, launched[1]!.id);
    expect(rollback.phase, rollback.message).toBe("complete");
    expect(rollback.journal!.to.version).toBe("0.6.0");
  } finally {
    if (checksEnv !== undefined) process.env["TOOLROLL_NO_UPDATE_CHECK"] = checksEnv;
    if (server.listening) await stopConsole();
    f.close();
  }
}, 30_000);

// ---- the rework: coding catalog, the one-off job, stopping, provenance, kept writes, refusals, Settings ----

test("c1: a failed update leaves the coding catalog ungated and restored with the database", async () => {
  const f = fixture({ coding: true });
  try {
    let restarts = 0;
    const outcome = await f.start({
      restartService: async () => {
        f.calls.push("restart");
        if (++restarts > 1) return;
        // The new version writes to both files while it runs, then fails its health check.
        f.write("T-new");
        const d = new DatabaseSync(f.codingFile); try { d.exec("INSERT INTO coding_item(session,id,payload) VALUES('coding-before','item-new','{}')"); } finally { d.close(); }
      },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("restored");
    const j = outcome.journal!;
    expect(j.codingBackupPath && existsSync(j.codingBackupPath)).toBe(true);
    expect(f.tasks()).toEqual(["T-1"]);
    expect(f.coding("SELECT id FROM coding_item ORDER BY id")).toEqual(["item-before"]);
    expect(f.gates()).toEqual([]);
    expect(f.paused()).toBe(false);
  } finally { f.close(); }
});

test("c1: a rollback restores the coding catalog with the database and leaves it ungated", async () => {
  const f = fixture({ coding: true });
  try {
    const update = await f.start();
    expect(update.phase).toBe("complete");
    expect(f.gates()).toEqual([]);
    const d = new DatabaseSync(f.codingFile); try { d.exec("INSERT INTO coding_session(id,owner,generation,repo,document) VALUES('coding-after','fixture',1,'/repo','{}')"); } finally { d.close(); }
    const outcome = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(outcome.phase).toBe("complete");
    expect(f.coding("SELECT id FROM coding_session ORDER BY id")).toEqual(["coding-before"]);
    expect(f.gates()).toEqual([]);
    // The rollback's own backup keeps the catalog as it was, coding-after included.
    const kept = new DatabaseSync(outcome.journal!.codingBackupPath!, { readOnly: true });
    try { expect(kept.prepare("SELECT count(*) n FROM coding_session WHERE id='coding-after'").get()!["n"]).toBe(1); } finally { kept.close(); }
  } finally { f.close(); }
});

test("c1: a rollback that fails its health check puts the catalog back as it was before the rollback, ungated", async () => {
  const f = fixture({ coding: true });
  try {
    const update = await f.start();
    const d = new DatabaseSync(f.codingFile); try { d.exec("INSERT INTO coding_session(id,owner,generation,repo,document) VALUES('coding-after','fixture',1,'/repo','{}')"); } finally { d.close(); }
    const outcome = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, { ...f.system, healthy: async j => j.phase === "rolling-back" });
    expect(outcome.phase).toBe("restored");
    expect(f.coding("SELECT id FROM coding_session ORDER BY id")).toEqual(["coding-after", "coding-before"]);
    expect(f.gates()).toEqual([]);
  } finally { f.close(); }
});

test("an update over a runtime killed before releasing the coding workspace releases its record once its processes are gone, and completes", async () => {
  // Oct 2: 0.9.11 was stopped, every pid was gone, and the catalog still named its `up` child: every swap refused.
  const f = fixture({ coding: true }), agent = fakePid(3);
  try {
    const d = new DatabaseSync(f.codingFile); try { d.prepare("UPDATE coding_owner SET token=?, pid=?, native_pid=?, clean=0").run(randomUUID(), SERVICE_PID, agent); } finally { d.close(); }
    const outcome = await f.start();
    expect(outcome.phase, outcome.message).toBe("complete");
    expect(f.coding("SELECT token, pid, native_pid, clean FROM coding_owner")).toEqual([",0,,1"]);
    expect(outcome.journal!.codingOwnerReleased).toEqual({ pid: SERVICE_PID, nativePid: agent });
    expect(f.ledger().map(e => [e.action, e.outcome])).toEqual([["toolroll coding owner released", "released"], ["toolroll updated", "complete"]]);
    expect(f.paused()).toBe(false);
  } finally { f.close(); }
});

test("a stale coding owner the update did not stop, or whose agent still runs, is never released: the service starts again unchanged", async () => {
  // The agent runs detached, in its own process group: a killed service can leave it behind.
  const agent = spawn("sleep", ["30"], { detached: true, stdio: "ignore" }), unstopped = fakePid(3);
  agent.unref();
  try {
    for (const stale of [{ pid: unstopped, agent: null }, { pid: SERVICE_PID, agent: agent.pid! }]) {
      const f = fixture({ coding: true });
      try {
        const d = new DatabaseSync(f.codingFile); try { d.prepare("UPDATE coding_owner SET token=?, pid=?, native_pid=?, clean=0").run(randomUUID(), stale.pid, stale.agent); } finally { d.close(); }
        const outcome = await f.start();
        expect(outcome.phase).toBe("refused");
        expect(outcome.message).toMatch(stale.agent === null ? new RegExp(`process ${unstopped} is not one this update stopped`) : /the agent process \d+ is still running/);
        expect(f.coding("SELECT pid FROM coding_owner")).toEqual([String(stale.pid)]);
        expect(f.calls).toEqual(["install", "stop", "restart"]);
        expect(f.paused()).toBe(false);
      } finally { f.close(); }
    }
  } finally {
    if (agent.pid && agent.pid > 1) { try { process.kill(-agent.pid, "SIGKILL"); } catch { try { agent.kill("SIGKILL"); } catch { /* ignore */ } } }
  }
});

test("c2: the one-off update job has no RunAtLoad, starts by kickstart, and resumes only its journal id", async () => {
  const f = fixture();
  try {
    const launchctl: string[][] = [];
    const run = async (file: string, args: readonly string[]) => { if (file === "launchctl") launchctl.push([...args]); return { code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false }; };
    const home = join(f.root, "home");
    const id = randomUUID();
    await launchRuntimeUpdate({ databaseFile: f.databaseFile, id, dist: f.oldDist }, { home, run: run as never, platform: "darwin" });
    const plist = readFileSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`), "utf8");
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(plist).toContain(`<string>--resume</string>\n    <string>--id</string>\n    <string>${id}</string>`);
    expect(plist).not.toContain("--yes");
    expect(plist).not.toContain("--version");
    expect(launchctl.map(args => args[0])).toEqual(["print", "enable", "bootstrap", "kickstart"]);
    // Run at a login with no saved update: the job starts nothing and removes its own definition.
    const lines: string[] = [];
    expect(await runUpdateCommand(["--resume", "--id", id, "--db", f.databaseFile], line => lines.push(line), { system: f.system, current: f.current, home })).toBe(0);
    expect(lines).toEqual(["The update this job was started for is no longer the saved one. Nothing was changed."]);
    expect(f.calls).toEqual([]);
    expect(readRuntimeUpdate(f.stateDir)).toBeNull();
    expect(existsSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`))).toBe(false);
  } finally { f.close(); }
});

test("c2: a rolled-back release is not re-applied when its job runs again", async () => {
  const f = fixture();
  try {
    const prepared = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now" }, f.system.now());
    if ("refused" in prepared) throw Error(prepared.refused);
    const home = join(f.root, "home"); mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    const job = () => runUpdateCommand(["--resume", "--id", prepared.id], () => {}, { system: f.system, current: f.current, databaseFile: f.databaseFile, home });
    expect(await job()).toBe(0);
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ id: prepared.id, phase: "complete" });
    const rollback = await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: readRuntimeUpdate(f.stateDir)!.to, actor: "ada", when: "when-idle" }, f.system);
    expect(rollback.phase).toBe("complete");
    const calls = f.calls.length;
    // The same job, started again (a login, a stray kickstart): the saved record is the rollback, so nothing runs.
    writeFileSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`), `<plist><string>${prepared.id}</string></plist>`);
    expect(await job()).toBe(0);
    expect(f.calls).toHaveLength(calls);
    for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    expect(readRuntimeUpdate(f.stateDir)).toMatchObject({ kind: "rollback", phase: "complete" });
    expect(existsSync(join(home, "Library", "LaunchAgents", `${UPDATE_JOB_LABEL}.plist`))).toBe(false);
    // And a finished update's job does nothing either.
    expect((await resumeRuntimeUpdate(f.stateDir, f.system, readRuntimeUpdate(f.stateDir)!.id)).message).toBe("No update is in progress.");
  } finally { f.close(); }
});

/** A scripted launchctl: bootout returns before the label is gone, as it does on a real Mac. */
test("c3: restoreDatabase runs only after the stopped service's process is gone (scripted launchctl)", async () => {
  const f = fixture();
  try {
    const launchctl = scriptedLaunchctl();
    let exitsAfter = 0, checkedWhileAlive = 0, stops = 0;
    const machine = machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: launchctl.run as never, alive: pid => {
      if (pid !== SERVICE_PID && pid !== RESTARTED_SERVICE_PID) return false;
      // Each stop leaves its process running for a few more checks; the database must not change meanwhile.
      if (exitsAfter-- > 0) { checkedWhileAlive++; if (stops > 1) expect(f.tasks()).toContain("T-new"); return true; }
      return false;
    } });
    const outcome = await f.start({
      servicePids: machine.servicePids,
      stopService: async unit => { stops++; exitsAfter = 3; await machine.stopService(unit); },
      restartService: async unit => { await machine.restartService(unit); if (stops === 1) f.write("T-new"); },
      processAlive: machine.processAlive,
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("restored");
    expect(checkedWhileAlive).toBe(6);
    expect(f.tasks()).toEqual(["T-1"]);
    expect(launchctl.state.log.filter(verb => verb !== "print")).toEqual(["disable", "bootout", "enable", "bootstrap", "kickstart", "disable", "bootout", "enable", "bootstrap", "kickstart"]);
    // The waits happened at the launchd boundary too: print was polled until the label disappeared.
    expect(launchctl.state.log.filter(verb => verb === "print").length).toBeGreaterThanOrEqual(6);
  } finally { f.close(); }
});

test("the stopped service's processes include its `up` child, the one that owns the coding catalog", async () => {
  const f = fixture(), service = fakePid(1), up = fakePid(2);
  try {
    const run = async (file: string, args: readonly string[]) => file === "pgrep"
      ? { code: 0, stdout: `${args[1] === String(service) ? `${up}\n` : ""}`, stderr: "", timedOut: false }
      : { code: 0, stdout: `com.toolroll.browser = {\n\tstate = running\n\tpid = ${service}\n}`, stderr: "", timedOut: false };
    const machine = machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: run as never });
    expect(await machine.servicePids(f.unit)).toEqual([service, up]);
  } finally { f.close(); }
});

test("the stopped service's processes include every process under it: controller -> up -> console and worker", async () => {
  const f = fixture(), controller = fakePid(1), up = fakePid(2), console_ = fakePid(3), worker = fakePid(4);
  try {
    const tree: Record<string, number[]> = { [controller]: [up], [up]: [console_, worker] };
    const run = async (file: string, args: readonly string[]) => file === "pgrep"
      ? { code: (tree[args[1]!] ?? []).length > 0 ? 0 : 1, stdout: (tree[args[1]!] ?? []).map(String).join("\n"), stderr: "", timedOut: false }
      : { code: 0, stdout: `com.toolroll.browser = {\n\tstate = running\n\tpid = ${controller}\n}`, stderr: "", timedOut: false };
    const machine = machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: run as never });
    // The console (a grandchild) owns the coding catalog: without it, a console that didn't release its record read as
    // "not one this update stopped" and every update refused.
    expect(await machine.servicePids(f.unit)).toEqual([controller, up, console_, worker]);
  } finally { f.close(); }
});

test("c3: a service process that never exits is never written under: the database is not replaced", async () => {
  const f = fixture();
  try {
    const launchctl = scriptedLaunchctl();
    let stops = 0;
    const machine = machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: launchctl.run as never, alive: pid => stops > 1 && pid === RESTARTED_SERVICE_PID });
    const outcome = await f.start({
      servicePids: machine.servicePids, processAlive: machine.processAlive, exitTimeoutMs: 5000,
      stopService: async unit => { stops++; await machine.stopService(unit); },
      restartService: async unit => { await machine.restartService(unit); if (stops === 1) f.write("T-new"); },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
    });
    expect(outcome.phase).toBe("needs-attention");
    expect(outcome.message).toContain(`still running (process ${RESTARTED_SERVICE_PID}) after it was stopped. Nothing was replaced`);
    expect(f.tasks()).toEqual(["T-1", "T-new"]);
  } finally { f.close(); }
});

test("c3: every rename is fsynced first, and its directory after (update, restore and rollback)", async () => {
  const f = fixture({ coding: true });
  const real = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  const paths = new Map<number, string>(), events: { kind: "fsync" | "rename"; path: string; to?: string }[] = [];
  fs.openSync = ((path: string, ...rest: unknown[]) => { const fd = (real.openSync as (...a: unknown[]) => number)(path, ...rest); paths.set(fd, String(path)); return fd; }) as typeof fs.openSync;
  fs.fsyncSync = ((fd: number) => { events.push({ kind: "fsync", path: paths.get(fd) ?? "?" }); real.fsyncSync(fd); }) as typeof fs.fsyncSync;
  fs.renameSync = ((from: string, to: string) => { events.push({ kind: "rename", path: String(from), to: String(to) }); real.renameSync(from, to); }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  try {
    expect((await f.start({ healthy: async j => j.phase === "rolling-back" })).phase).toBe("restored");
    const update = await f.start();
    expect((await startRuntimeRollback({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: update.journal!.to, actor: "ada", when: "when-idle" }, f.system)).phase).toBe("complete");
    const renames = events.map((event, i) => ({ event, i })).filter(({ event }) => event.kind === "rename" && event.path.startsWith(f.root));
    expect(renames.map(({ event }) => event.to)).toEqual(expect.arrayContaining([f.databaseFile, f.codingFile, f.unit, ...f.links]));
    for (const { event, i } of renames) {
      const before = events[i - 1]!, after = events[i + 1]!;
      expect(before.kind).toBe("fsync");
      expect([event.path, dirname(event.path)]).toContain(before.path);
      expect(after).toEqual({ kind: "fsync", path: dirname(event.to!) });
    }
  } finally {
    Object.assign(fs, real); syncBuiltinESMExports();
    f.close();
  }
});

/** npm, scripted: installs the named release from the registry, writes its lockfile, and reports its signatures. */
test("c4: the release is installed from the registry under npm's signature check, and a tampered or wrong-repository package is refused before anything changes", async () => {
  const good = fixture();
  try {
    const npm = scriptedNpm();
    const outcome = await good.start({ install: machineSystem(join(good.root, "home"), {}, { exec: npm.exec }).install });
    expect(outcome.phase).toBe("complete");
    // By name from the registry, never a local tarball npm would not check; then npm audit signatures on it.
    expect(npm.calls.map(call => call.args.slice(0, 2))).toEqual([["install", "--omit=dev"], ["audit", "signatures"]]);
    expect(npm.calls[0]!.spec).toEqual({ toolroll: "0.7.0" });
    expect(npm.calls[0]!.args).toContain(`--registry=${REGISTRY}/`);
  } finally { good.close(); }
  const tampered: [string, Partial<UpdateSystem>, RegExp][] = [
    ["installed bytes differ", { install: machineSystem(tmpdir(), {}, { exec: scriptedNpm({ integrity: "sha512-c29tZXRoaW5nIGVsc2U=" }).exec }).install }, /npm installed different bytes than the verified Toolroll 0\.7\.0/],
    ["no verified attestation", { install: machineSystem(tmpdir(), {}, { exec: scriptedNpm({ audit: { status: 0, stdout: "1 package has a verified registry signature\n" } }).exec }).install }, /did not verify Toolroll 0\.7\.0's provenance attestation/],
    ["a bad signature", { install: machineSystem(tmpdir(), {}, { exec: scriptedNpm({ audit: { status: 1, stdout: "1 package has an invalid registry signature" } }).exec }).install }, /could not verify the package signatures/],
    ["a tampered tarball", { download: async () => new TextEncoder().encode("tampered") }, /does not match the registry's checksum/],
    ["another repository", { attestations: async () => provenance({ repository: "https://github.com/someone/toolroll" }) }, /built by https:\/\/github.com\/someone\/toolroll/],
  ];
  for (const [label, overrides, message] of tampered) {
    const f = fixture();
    try {
      const outcome = await f.start(overrides);
      expect(outcome.phase, label).toBe("refused");
      expect(outcome.message, label).toMatch(message);
      expect(outcome.message, label).toMatch(/Nothing was changed/);
      expect(f.calls.filter(call => call !== "install"), label).toEqual([]);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
      expect(f.paused()).toBe(false);
      expect(outcome.journal!.backupPath, label).toBeUndefined();
    } finally { f.close(); }
  }
});

test("c4: verification adds no runtime dependency: the updater uses Node's own modules and npm", () => {
  const source = readFileSync(join(dirname(new URL(import.meta.url).pathname), "toolroll-update.ts"), "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(m => m[1]!);
  expect(imports.filter(spec => !spec.startsWith("node:") && !spec.startsWith("./"))).toEqual([]);
  const manifest = JSON.parse(readFileSync(join(dirname(new URL(import.meta.url).pathname), "..", "package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(Object.keys(manifest.dependencies).filter(name => /sigstore|tuf|in-toto|x509|asn1/i.test(name))).toEqual([]);
});

test("c5: nothing written before the stop is lost, and what the new version wrote during health is kept and named", async () => {
  const f = fixture();
  try {
    let restarts = 0;
    const outcome = await f.start({
      // The old service's last write as it shuts down: before the backup, so the restore keeps it.
      stopService: async () => { f.calls.push("stop"); if (f.calls.filter(c => c === "stop").length === 1) f.write("T-late"); },
      restartService: async () => { f.calls.push("restart"); if (++restarts === 1) f.write("T-new"); },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
      processAlive: () => false,
    });
    expect(outcome.phase).toBe("restored");
    expect(f.calls.indexOf("stop")).toBeLessThan(f.calls.indexOf("rehearse"));
    expect(f.tasks()).toEqual(["T-1", "T-late"]);
    const kept = outcome.journal!.keptAside!;
    expect(outcome.message).toContain(`Anything written since the backup is kept in ${kept}.`);
    expect(f.tasks(kept)).toEqual(["T-1", "T-late", "T-new"]);
  } finally { f.close(); }
});

test("c5: a retried restore never puts the backup back twice: what was written between attempts survives", async () => {
  const f = fixture();
  try {
    let restarts = 0;
    const flaky = {
      stopService: async () => { f.calls.push("stop"); },
      // 1: the new version starts (and writes); 2: the restore's restart fails, as launchd's "Bootstrap failed: 5" can.
      restartService: async () => { f.calls.push("restart"); restarts++; if (restarts === 1) f.write("T-new"); if (restarts === 2) throw new Error("Bootstrap failed: 5"); },
      healthy: async (j: { phase: string }) => j.phase === "rolling-back",
      processAlive: () => false,
    };
    const first = await f.start(flaky);
    expect(first.phase).toBe("needs-attention");
    expect(first.journal!.restoredDatabase).toBe(true);
    // The restored version's own CLI writes while the person reads the message.
    f.write("T-between");
    const resumed = await resumeRuntimeUpdate(f.stateDir, { ...f.system, ...flaky, restartService: async () => { f.calls.push("restart"); } });
    expect(resumed.phase).toBe("restored");
    expect(f.tasks()).toContain("T-between");
    expect(f.tasks()).not.toContain("T-new");
  } finally { f.close(); }
});

test("c5: a foreground toolroll up blocks an update, with or without a service", async () => {
  for (const service of [true, false]) {
    const f = fixture();
    try {
      const d = f.db(); try { d.prepare("INSERT INTO watch_lease(runner,repo,owner,generation,started_at,expires_at,heartbeat_at) VALUES('laptop','/code/app','fg',1,'x','2999-01-01T00:00:00Z','x')").run(); } finally { d.close(); }
      const outcome = await f.start(service ? {} : { serviceUnit: () => null });
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toMatch(/toolroll up is running for \/code\/app \(laptop\)\. Stop it first/);
      // With a service it was stopped for the check and started again, unchanged.
      expect(f.calls).toEqual(service ? ["install", "stop", "restart"] : ["install"]);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      expect(f.paused()).toBe(false);
    } finally { f.close(); }
  }
});

test("c5: a shimmed or foreign toolroll on PATH refuses the update before anything changes", async () => {
  const f = fixture();
  try {
    const shim = join(f.root, "shims", "toolroll"); mkdirSync(dirname(shim)); writeFileSync(shim, "#!/bin/sh\nexec node /elsewhere/toolroll \"$@\"\n");
    const other = join(f.root, "other", "standing-orders"); mkdirSync(dirname(other)); mkdirSync(join(f.root, "elsewhere")); writeFileSync(join(f.root, "elsewhere", "bin.js"), ""); symlinkSync(join(f.root, "elsewhere", "bin.js"), other);
    const env = { PATH: [dirname(f.links[0]!), dirname(shim), dirname(other)].join(":") };
    const found = machineSystem(join(f.root, "home"), env).commands(f.current);
    expect(found).toEqual([...f.links, shim, other]);
    for (const [commands, message] of [[[...f.links, shim], /shims\/toolroll is not a link Toolroll can switch/], [[...f.links, other], /other\/standing-orders runs a different Toolroll/]] as const) {
      const outcome = await f.start({ commands: () => [...commands] });
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toMatch(message);
      expect(f.calls).toEqual(["install"]);
      expect(f.paused()).toBe(false);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      f.calls.length = 0;
    }
  } finally { f.close(); }
});

test("c6: a downgrade is refused unless asked for, and only two release runtimes are kept", async () => {
  const f = fixture();
  try {
    const refused = await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.5.0", when: "now" }, f.system);
    expect(refused).toMatchObject({ ok: false, phase: "refused" });
    expect(refused.message).toMatch(/0\.5\.0 is not newer than 0\.6\.0.*--allow-downgrade/);
    expect(f.calls).toEqual([]);
    // Two earlier release runtimes, a deploy-browser runtime and a rollback record already on disk.
    const staged = join(f.stateDir, "staged-upgrades");
    for (const [name, startedAt] of [["release-0.6.8-aaaaaaaa", "2026-01-01T00:00:00Z"], ["release-0.6.9-bbbbbbbb", "2026-02-01T00:00:00Z"], ["browser-abc-123", ""], ["rollback-0.6.8-cccccccc", ""]] as const) {
      mkdirSync(join(staged, name), { recursive: true }); if (startedAt) writeFileSync(join(staged, name, "update.json"), JSON.stringify({ startedAt }));
    }
    const outcome = await f.start();
    expect(outcome.phase).toBe("complete");
    const left = readdirSync(staged).sort();
    expect(left.filter(name => name.startsWith("release-"))).toEqual(["release-0.6.9-bbbbbbbb", basename(outcome.journal!.stageDir)].sort());
    expect(left).toEqual(expect.arrayContaining(["browser-abc-123", "rollback-0.6.8-cccccccc"]));
    // What a rollback needs is never pruned, however old.
    expect(pruneRuntimes(f.stateDir, [join(staged, "release-0.6.9-bbbbbbbb", "runtime", "dist")])).toEqual([]);
  } finally { f.close(); }
});

test("c6: Settings → Updates asks npm nothing while update checks are off, until Check now", async () => {
  const f = fixture();
  const store = openStore(f.databaseFile);
  const alex = addApprover(store, "alex", new Date());
  if (!alex.ok) throw new Error("alex");
  const configDir = join(f.root, "config"); mkdirSync(configDir); setUpdateChecks(configDir, false);
  const checksEnv = process.env["TOOLROLL_NO_UPDATE_CHECK"]; delete process.env["TOOLROLL_NO_UPDATE_CHECK"];
  let asked = 0;
  const server = createDecisionServer({ store, evidenceRoot: join(f.root, "evidence"), configDir, updates: {
    latest: async () => { asked++; return { version: "0.7.0" }; }, method: { kind: "npm", updateCommand: "npm install -g toolroll@latest" }, current: "0.6.0", dist: f.oldDist, launch: async () => {},
  } });
  const base = await listenLocal(server);
  try {
    const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
      .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const off = await get("/settings/updates");
    expect(asked).toBe(0);
    expect(off).toContain("Update checks are off.");
    expect(off).not.toContain("Update now");
    // A query string checks nothing; Check now is a POST with the form token.
    await get("/settings/updates?check=now");
    expect(asked).toBe(0);
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(off)![1]!;
    expect((await fetch(`${base}/settings/updates/check`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf }), redirect: "manual" })).status).toBe(303);
    const checked = await get("/settings/updates");
    expect(asked).toBe(1);
    expect(checked).toContain("Toolroll 0.7.0 is available");
    await get("/settings/updates");
    expect(asked).toBe(1);
  } finally {
    if (checksEnv !== undefined) process.env["TOOLROLL_NO_UPDATE_CHECK"] = checksEnv;
    server.closeAllConnections?.();
    await new Promise<void>(done => server.close(() => done()));
    store.close(); f.close();
  }
}, 30_000);

// ---- 0.8.0 re-review follow-ups: provenance identity and the recovery paths ----

// ---- adopt-on-restart, no-drain updates: no admission pause, processless claims, live host adoption, status ----

test("c2-no-pause: work stays open during download, verify, backup and rehearsal; dead updater in any pre-switch phase cleans up", async () => {
  // 1. No admission triggers are ever installed; new claim, run, mate_turn and chat_turn all succeed during download.
  for (const mode of ["now", "when-idle"] as const) {
    const f = fixture();
    try {
      let checkedDuringDownload = false;
      const outcome = await f.start({
        download: async () => {
          expect(f.paused()).toBe(false);
          const d = f.db();
          try {
            const triggers = d.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_*update_*'").all();
            expect(triggers).toEqual([]);
            const at = "2026-09-29T20:00:00.000Z";
            d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
            const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
            d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('during-download',?,1,'r',?,?,?)").run(ref1, at, "2026-09-29T21:00:00.000Z", at);
            const runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at) VALUES(?,'during-download','r','builder','toolroll/T-1','/tmp/wt-dl',?)").run(ref1, at).lastInsertRowid);
            // Finish the test run so --when-idle doesn't spin waiting on it.
            d.prepare("UPDATE run SET outcome='built', finished_at=? WHERE id=?").run(at, runId);
            d.prepare("UPDATE claim SET released_at=?, released_by='released' WHERE lease_id='during-download'").run(at);
          } finally { d.close(); }
          checkedDuringDownload = true;
          return TARBALL;
        },
      }, mode);
      expect(checkedDuringDownload, outcome.message).toBe(true);
      expect(outcome.phase).toBe("complete");
      expect(f.paused()).toBe(false);
    } finally { f.close(); }
  }

  // 2. Verify failure, cancel during download, abandonRuntimeUpdate, and dead updater in scheduled/verifying/backing-up/rehearsing (Finding #70).
  {
    const f = fixture();
    try {
      const bad = await f.start({ download: async () => new TextEncoder().encode("tampered") }, "now");
      expect(bad.phase).toBe("refused");
      expect(f.paused()).toBe(false);
    } finally { f.close(); }
  }
  {
    const f = fixture();
    try {
      const cancelled = await f.start({
        download: async () => {
          expect(f.paused()).toBe(false);
          expect(requestRuntimeUpdateCancel(f.stateDir)).toMatch(/Cancelling/);
          return TARBALL;
        },
      }, "now");
      expect(cancelled.phase).toBe("cancelled");
      expect(f.paused()).toBe(false);
    } finally { f.close(); }
  }
  {
    const f = fixture();
    try {
      const prep = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now" }, f.system.now());
      if ("refused" in prep) throw Error(prep.refused);
      expect(f.paused()).toBe(false);
      abandonRuntimeUpdate(f.stateDir, prep.id, "launch failed", f.system.now());
      expect(f.paused()).toBe(false);
      expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("refused");
    } finally { f.close(); }
  }
  for (const crashPhase of ["scheduled", "verifying", "backing-up", "rehearsing"] as const) {
    const f = fixture();
    try {
      const prep = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now" }, f.system.now());
      if ("refused" in prep) throw Error(prep.refused);
      if (crashPhase !== "scheduled") {
        await expect(resumeRuntimeUpdate(f.stateDir, { ...f.system, checkpoint: phase => { if (phase === crashPhase) throw Object.assign(Error("crash"), { simulatedCrash: true }); } }, prep.id)).rejects.toThrow("crash");
      }
      expect(readRuntimeUpdate(f.stateDir)?.phase).toBe(crashPhase);
      expect(f.paused()).toBe(false);
      const released = releaseStalledUpdate(f.stateDir, f.system.now());
      expect(released).not.toBeNull();
      expect(f.paused()).toBe(false);
      if (crashPhase === "backing-up" || crashPhase === "rehearsing") {
        // After the service was stopped: never closed as "nothing changed" (Toolroll would stay stopped); it stays
        // open and the words say how to finish it.
        expect(readRuntimeUpdate(f.stateDir)?.phase).toBe(crashPhase);
        expect(released).toMatch(/toolroll update --resume/);
      } else {
        expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("refused");
      }
    } finally { f.close(); }
  }
});

test("c3-never-stuck: processless claims made before an update requeue with no strike, and a stop on a processless run settles on tick", async () => {
  const f = fixture();
  try {
    const past = "2026-09-29T19:55:00.000Z";
    const d = f.db();
    try {
      // Task 1: claimed with an open run that never started a provider process (0 run_process, no provider_started_at).
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-1',?,1,'worker',?,?,?)").run(ref1, past, "2026-09-29T21:00:00.000Z", past);
      d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at) VALUES(?,'lease-1','worker','builder','toolroll/T-1',?,?)").run(ref1, join(f.root, "wt-t1"), past);

      // Task 2: claimed with NO run row at all.
      d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES('T-2','Claimed only','running',?,?)").run(past, past);
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-2')");
      const ref2 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-2'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-2',?,1,'worker',?,?,?)").run(ref2, past, "2026-09-29T21:00:00.000Z", past);
    } finally { d.close(); }

    const outcome = await f.start({}, "now");
    expect(outcome.phase).toBe("complete");
    expect(f.paused()).toBe(false);
    const after = f.db();
    try {
      const states = after.prepare("SELECT id, state FROM task WHERE id IN ('T-1','T-2') ORDER BY id").all();
      expect(states).toEqual([{ id: "T-1", state: "queued" }, { id: "T-2", state: "queued" }]);
      const strikes = after.prepare("SELECT external_id, strikes FROM task_ref WHERE external_id IN ('T-1','T-2') ORDER BY external_id").all();
      expect(strikes).toEqual([{ external_id: "T-1", strikes: 0 }, { external_id: "T-2", strikes: 0 }]);
      expect(after.prepare("SELECT count(*) n FROM claim WHERE released_at IS NULL").get()!["n"]).toBe(0);
    } finally { after.close(); }

    // Normal reconcile tick settles a pending stop on a processless run immediately without waiting for startup recovery.
    const store = openStore(f.databaseFile);
    try {
      const now = new Date("2026-09-29T20:10:00.000Z");
      const ref1 = Number(store.raw().prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      store.raw().prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      store.raw().prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-stop',?,2,'worker',?,?,?)").run(ref1, now.toISOString(), "2026-09-29T21:00:00.000Z", now.toISOString());
      const runId = Number(store.raw().prepare("INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,started_at) VALUES(?,'lease-stop','worker','builder','toolroll/T-1',?,?)").run(ref1, join(f.root, "wt-t1"), now.toISOString()).lastInsertRowid);
      const stop = store.requestRunStop({ runId, taskRef: ref1, by: "ada", via: "cli" }, now);
      expect(stop.ok).toBe(true);
      const settled = settleProcesslessClaims(store, now, { underHold: false });
      expect(settled.settledStops).toBe(1);
      expect(store.stopOf(runId)?.settledAt).not.toBeNull();
      expect(store.getRun(runId)?.outcome).toBe("failed");
      expect(store.getTask("T-1")?.state).toBe("queued");
    } finally { store.close(); }
  } finally { f.close(); }
});

test("c4-adopt: detached run host survives update, is adopted by pid/identity/digest/v1 with full output, and crashed hosts cap at 2 recoveries", async () => {
  const f = fixture();
  const probe = sandboxAwareProbe();
  try {
    const worktree = join(f.root, "wt-adopt");
    mkdirSync(worktree, { recursive: true });
    const startedAt = "2026-09-29T19:59:50.000Z";
    const d = f.db();
    let runId = 0, ref1 = 0;
    try {
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-adopt',?,1,'old-worker',?,?,?)").run(ref1, startedAt, "2026-09-29T21:00:00.000Z", startedAt);
      runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,'lease-adopt','old-worker','builder','claude','toolroll/T-1',?,?,?)").run(ref1, worktree, startedAt, startedAt).lastInsertRowid);
    } finally { d.close(); }

    // Spawn a REAL detached run host that waits for a release sentinel file, prints output, and exits 0.
    // The host's 30 s limit must outlast the agent's 20 s wait for the update.
    const sentinel = join(f.root, "release-agent.flag");
    const agentCode = `const fs = require("fs");
process.stdout.write("before-restart\\n");
const capAt = Date.now() + 20_000;
const wait = setInterval(() => {
  if (Date.now() >= capAt) { clearInterval(wait); process.exit(124); }
  if (fs.existsSync(${JSON.stringify(sentinel)})) {
    clearInterval(wait);
    process.stdout.write("after-restart\\n");
    process.exit(0);
  }
}, 25);`;
    const hostDir = createRunHostDir(f.stateDir, runId);
    const launched = spawnRunHost({
      ...hostGuard(f.stateDir, worktree),
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      runtimeDist: f.oldDist,
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: ["-e", agentCode],
      env: { PATH: process.env["PATH"] ?? "" },
      secretEnv: [],
      owner: "builder",
      timeoutMs: 30_000,
    }, {
      probe,
    });
    hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
    writeRunHostRecord(f.stateDir, {
      v: RUN_HOST_PROTOCOL_VERSION,
      runId,
      hostDir,
      specPath: launched.specPath,
      specDigest: launched.specDigest,
      runtimeDist: f.oldDist,
      pid: launched.pid,
      started: launched.started,
      role: "builder",
      provider: "claude",
      model: null,
      taskRef: ref1,
      taskId: "T-1",
      leaseId: "lease-adopt",
      branch: "toolroll/T-1",
      worktree,
      phase: "build",
      lastSeq: 0,
      createdAt: startedAt,
    });
    launched.releaseGate();
    expect(launched.pid).toBeGreaterThan(0);

    // Run an update while the detached run host is live: update completes and leaves the host untouched.
    const outcome = await f.start({ hostProbe: probe }, "now");
    expect(outcome.phase).toBe("complete");
    // Host is STILL alive with the exact same pid & passes identity/specDigest/v1 inspection.
    const inspected = inspectRunHost(f.stateDir, runId, probe);
    expect(inspected.status).toBe("alive");
    if (inspected.status !== "alive") throw new Error("expected alive");
    expect(inspected.record.pid).toBe(launched.pid);
    // Prune keeps the old runtime dist because a live host references it.
    expect(liveRunHostRuntimes(f.stateDir, probe)).toContain(f.oldDist);

    // Rebind claim to the new worker and release the agent to finish after the restart.
    const store = openStore(f.databaseFile);
    try {
      rebindAdoptedRunClaim(store, runId, "new-worker", "inc-2", new Date("2026-09-29T20:01:00.000Z"));
      expect(store.raw().prepare("SELECT runner FROM claim WHERE lease_id='lease-adopt'").get()!["runner"]).toBe("new-worker");
      writeFileSync(sentinel, "go");
      // The update is complete and the agent is released. Allow 20 s to observe its exit.
      const tailed = await superviseRunHost(f.stateDir, inspected.record, { databaseFile: f.databaseFile, deadlineMs: 20_000 });
      expect(tailed.kind).toBe("exited");
      if (tailed.kind !== "exited") throw new Error("expected exited");
      expect(tailed.exit.code).toBe(0);
      expect(tailed.exit.stdout).toContain("before-restart");
      expect(tailed.exit.stdout).toContain("after-restart");
      expect(await waitForHostExit(inspected.record, probe, 10_000)).toBe(true);
      removeRunHostRecord(f.stateDir, runId);
      expect(readRunHostRecord(f.stateDir, runId)).toBeNull();
      expect(store.raw().prepare("SELECT strikes FROM task_ref WHERE id=?").get(ref1)!["strikes"]).toBe(0);

      // Crash recovery cap: 2 crashes requeue with worktree kept & 0 strikes; 3rd crash fails with plain reason.
      expect(MAX_CRASH_RECOVERIES).toBe(2);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const at = `2026-09-29T20:0${attempt + 1}:00.000Z`;
        store.raw().prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
        store.raw().prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES(?,?,?, 'new-worker',?,?,?)").run(`lease-crash-${attempt}`, ref1, attempt + 10, at, "2026-09-29T21:00:00.000Z", at);
        const crashRun = Number(store.raw().prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,?,'new-worker','builder','claude','toolroll/T-1',?,?,?)").run(ref1, `lease-crash-${attempt}`, worktree, at, at).lastInsertRowid);
        const retired = retireCrashedRunHost(store, crashRun, "Run host exited unexpectedly without an exit record.", new Date(at));
        if (attempt <= MAX_CRASH_RECOVERIES) {
          expect(retired.action).toBe("requeued");
          expect(store.getTask("T-1")?.state).toBe("queued");
          expect(store.raw().prepare("SELECT strikes FROM task_ref WHERE id=?").get(ref1)!["strikes"]).toBe(0);
          expect(taskCrashRecoveryCount(store, ref1)).toBe(attempt);
        } else {
          expect(retired.action).toBe("failed");
          expect(retired.message).toMatch(/after 2 crash recoveries/);
          expect(store.getTask("T-1")?.state).toBe("failed");
          expect(store.getRun(crashRun)?.reason).toBe("crash-recovery-limit");
        }
      }
    } finally { store.close(); }
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 30_000);

test("c5-status & c8-no-drain: status shows expected restart time (60s default & recent median) and carrying-over count; --quick is refused", async () => {
  const f = fixture();
  try {
    const now = new Date("2026-09-29T20:15:00.000Z");
    // Default expected restart time before any completed updates is 60 seconds.
    expect(estimateRestartSeconds(f.stateDir)).toBe(60);

    // Seed 3 open runs -> carryingOver = 3.
    const d = f.db();
    try {
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref1 = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      for (let i = 0; i < 3; i++) {
        d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at) VALUES(?,'live','w','builder','claude','toolroll/T-1','/tmp/wt',?)").run(ref1, "2026-09-29T20:12:00.000Z");
      }
    } finally { d.close(); }
    expect(countOpenAgents(f.databaseFile)).toBe(3);

    // Seed 3 historical completed updates with restartMs 12s, 18s, 30s -> median = 18s.
    const staged = join(f.stateDir, "staged-upgrades");
    for (const [id, ms] of [["release-0.6.7-aaaaaaaa", 12_000], ["release-0.6.8-bbbbbbbb", 30_000], ["release-0.6.9-cccccccc", 18_000]] as const) {
      mkdirSync(join(staged, id), { recursive: true });
      writeFileSync(join(staged, id, "update.json"), JSON.stringify({
        version: 1, id: randomUUID(), kind: "update", stateDir: f.stateDir, databaseFile: f.databaseFile, stageDir: join(staged, id),
        from: f.current, to: { version: "0.6.9", dist: join(staged, id, "runtime", "dist") }, when: "now", at: null, actor: "ada",
        phase: "complete", detail: "done", steps: [], startedAt: "2026-09-29T19:00:00.000Z", updatedAt: "2026-09-29T19:01:00.000Z",
        timing: { stopStartedAt: "2026-09-29T19:00:00.000Z", healthyAt: "2026-09-29T19:00:18.000Z", restartMs: ms },
      }));
    }
    expect(estimateRestartSeconds(f.stateDir)).toBe(18);

    // CLI --quick is refused (exit 2); --status prints expected restart time and carrying-over count.
    const lines: string[] = [];
    const deps = { system: { ...f.system, now: () => now }, current: f.current, databaseFile: f.databaseFile, latest: async () => ({ version: "0.7.0" }), method: { kind: "npm" as const, updateCommand: "npm install -g toolroll@latest" } };
    expect(await runUpdateCommand(["--quick"], line => lines.push(line), deps)).toBe(2);

    const prep = prepareRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now" }, now);
    if ("refused" in prep) throw Error(prep.refused);
    lines.length = 0;
    expect(await runUpdateCommand(["--status"], line => lines.push(line), deps)).toBe(0);
    // Section A's Downloading / verifying lines; the carried-over count rides in the payload (--json).
    expect(lines.slice(0, 2)).toEqual(["Downloading and verifying 0.7.0…", "Work continues normally. Expected restart: ~18s."]);
    lines.length = 0;
    expect(await runUpdateCommand(["--status", "--json"], line => lines.push(line), deps)).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ state: "downloading", expectedRestartSeconds: 18, carryingOver: 3 });
    abandonRuntimeUpdate(f.stateDir, prep.id, "done", now);
  } finally { f.close(); }
});

/** A real detached run host whose agent waits for `sentinel` (then prints and exits 0), with its host record written. */
function liveHost(f: ReturnType<typeof fixture>, probe: ReturnType<typeof sandboxAwareProbe>, label: string) {
  const worktree = join(f.root, `wt-${label}`);
  mkdirSync(worktree, { recursive: true });
  const startedAt = new Date().toISOString();
  const d = f.db();
  let runId = 0, ref = 0;
  try {
    d.prepare("INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,'running',?,?)").run(label, label, startedAt, startedAt);
    d.prepare("INSERT INTO task_ref(backend,external_id) VALUES('built-in',?)").run(label);
    ref = Number(d.prepare("SELECT id FROM task_ref WHERE external_id=?").get(label)!["id"]);
    d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES(?,?,1,'old-worker',?,?,?)").run(`lease-${label}`, ref, startedAt, new Date(Date.now() + 3600_000).toISOString(), startedAt);
    runId = Number(d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at,provider_started_at) VALUES(?,?,'old-worker','builder','claude',?,?,?,?)").run(ref, `lease-${label}`, `toolroll/${label}`, worktree, startedAt, startedAt).lastInsertRowid);
  } finally { d.close(); }
  const sentinel = join(f.root, `${label}.go`);
  const agentCode = `const fs = require("fs"); const capAt = Date.now() + 20_000;
const wait = setInterval(() => { if (Date.now() >= capAt) process.exit(124); if (fs.existsSync(${JSON.stringify(sentinel)})) { clearInterval(wait); process.stdout.write("done\\n"); process.exit(0); } }, 25);`;
  const hostDir = createRunHostDir(f.stateDir, runId);
  const launched = spawnRunHost({ ...hostGuard(f.stateDir, worktree), v: RUN_HOST_PROTOCOL_VERSION, runId, runtimeDist: f.oldDist, hostDir, transport: "plain", file: process.execPath, args: ["-e", agentCode], env: { PATH: process.env["PATH"] ?? "" }, secretEnv: [], owner: "builder", timeoutMs: 15_000 }, { probe });
  hosts.track({ pid: launched.pid, started: launched.started, hostDir }, probe);
  writeRunHostRecord(f.stateDir, { v: RUN_HOST_PROTOCOL_VERSION, runId, hostDir, specPath: launched.specPath, specDigest: launched.specDigest, runtimeDist: f.oldDist, pid: launched.pid, started: launched.started, role: "builder", provider: "claude", model: null, taskRef: ref, taskId: label, leaseId: `lease-${label}`, branch: `toolroll/${label}`, worktree, phase: "build", lastSeq: 0, createdAt: startedAt });
  launched.releaseGate();
  return { runId, ref, hostDir, sentinel, pid: launched.pid, started: launched.started };
}

test("e2-process-handoff: descendantsOf leaves out a kept run host and everything under it", async () => {
  const worker = fakePid(11), host = fakePid(12), agent = fakePid(13), console_ = fakePid(14);
  const tree: Record<string, number[]> = { [SERVICE_PID]: [worker, console_], [worker]: [host], [host]: [agent] };
  const supervise = async (_file: string, args: readonly string[]) => ({ code: (tree[args[1]!] ?? []).length > 0 ? 0 : 1, stdout: (tree[args[1]!] ?? []).join("\n") });
  expect(await descendantsOf(SERVICE_PID, supervise)).toEqual([worker, console_, host, agent]);
  expect(await descendantsOf(SERVICE_PID, supervise, undefined, new Set([host]))).toEqual([worker, console_]);
});

test("e2-process-handoff: a live run host and its agent are neither waited on nor stopped; the update goes on once the worker exits", async () => {
  const f = fixture();
  const probe = sandboxAwareProbe();
  try {
    const live = liveHost(f, probe, "T-handoff");
    const worker = fakePid(21), agent = fakePid(22);
    const launchctl = scriptedLaunchctl();
    let workerAlive = true;
    // The service's real tree as pgrep reports it while the worker runs: the detached host still has the worker as parent.
    const run = async (file: string, args: readonly string[]) => {
      if (file !== "pgrep") return launchctl.run(file, args);
      const tree: Record<string, number[]> = { [SERVICE_PID]: workerAlive ? [worker] : [], [worker]: workerAlive ? [live.pid] : [], [live.pid]: [agent] };
      const children = tree[args[1]!] ?? [];
      return { code: children.length > 0 ? 0 : 1, stdout: children.join("\n"), stderr: "", timedOut: false };
    };
    const machine = machineSystem(join(f.root, "home"), {}, { platform: "darwin", run: run as never, alive: pid => pid === worker ? workerAlive : pid === live.pid || pid === agent });
    const outcome = await f.start({
      servicePids: machine.servicePids, ...(machine.descendants === undefined ? {} : { descendants: machine.descendants }), processAlive: machine.processAlive, hostProbe: probe, exitTimeoutMs: 3000,
      stopService: async unit => { workerAlive = false; await machine.stopService(unit); },
      restartService: async unit => { await machine.restartService(unit); },
    }, "now");
    expect(outcome.message).not.toMatch(/still running/);
    expect(outcome.phase).toBe("complete");
    const j = readRuntimeUpdate(f.stateDir)!;
    expect(j.service?.pids).toContain(worker);
    expect(j.service?.pids).not.toContain(live.pid);
    expect(j.service?.pids).not.toContain(agent);
    // Stamped after stopServices returned: only a later heartbeat counts as the new worker's.
    expect(Date.parse(j.timing!.stoppedAt!)).toBeGreaterThanOrEqual(Date.parse(j.timing!.stopStartedAt!));
    const inspected = inspectRunHost(f.stateDir, live.runId, probe);
    expect(inspected.status).toBe("alive");
    writeFileSync(live.sentinel, "go");
    expect(await waitForHostExit(live, probe, 8_000)).toBe(true);
  } finally {
    await hosts.cleanup();
    f.close();
  }
}, 30_000);

test("c3/c8: a claimed run that never started a process does not hold up --when-idle: settled first, requeued with no strike", async () => {
  const f = fixture();
  try {
    const d = f.db();
    try {
      d.prepare("UPDATE task SET state='running' WHERE id='T-1'").run();
      d.exec("INSERT INTO task_ref(backend,external_id) VALUES('built-in','T-1')");
      const ref = Number(d.prepare("SELECT id FROM task_ref WHERE external_id='T-1'").get()!["id"]);
      const long = "2026-09-29T19:55:00.000Z";
      d.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES('lease-idle',?,1,'old-worker',?,?,?)").run(ref, long, "2026-09-29T21:00:00.000Z", long);
      d.prepare("INSERT INTO run(task_ref,lease_id,runner,role,provider,branch,worktree,started_at) VALUES(?,'lease-idle','old-worker','builder','claude','toolroll/T-1',?,?)").run(ref, join(f.root, "wt-idle"), long);
    } finally { d.close(); }
    let slept = 0;
    const outcome = await f.start({ processlessGraceMs: 0, sleep: async () => { slept++; if (slept > 3) throw Error("--when-idle waited on a run with no process"); } }, "when-idle");
    expect(outcome.phase).toBe("complete");
    const after = f.db();
    try {
      expect(after.prepare("SELECT count(*) n FROM run WHERE outcome IS NULL").get()!["n"]).toBe(0);
      expect(after.prepare("SELECT strikes FROM task_ref WHERE external_id='T-1'").get()!["strikes"]).toBe(0);
    } finally { after.close(); }
  } finally { f.close(); }
});

test("c8-no-drain: waiting for idle can be escalated to now mid-wait; it then takes the same switch with the run still live", async () => {
  const f = fixture();
  try {
    f.startRun();
    let slept = 0;
    const outcome = await f.start({ sleep: async () => {
      slept++;
      const saved = readRuntimeUpdate(f.stateDir)!;
      expect(saved.phase).toBe("waiting-for-idle");
      expect(f.paused()).toBe(false);
      if (slept === 2) expect(requestRuntimeUpdateNow(f.stateDir).message).toMatch(/now/);
      if (slept > 4) throw Error("escalation did not end the wait");
    } }, "when-idle");
    expect(outcome.phase).toBe("complete");
    const j = readRuntimeUpdate(f.stateDir)!;
    expect(j.escalated).toBe(true);
    expect(j.steps.map(step => step.phase)).toContain("waiting-for-idle");
    expect(requestRuntimeUpdateNow(f.stateDir).ok).toBe(false);
  } finally { f.close(); }
});

test("c8-no-drain: waiting for idle can be cancelled mid-wait, leaving running work untouched and nothing to lift", async () => {
  const f = fixture();
  try {
    const run = f.startRun();
    let slept = 0;
    const outcome = await f.start({ sleep: async () => { slept++; if (slept === 1) expect(requestRuntimeUpdateCancel(f.stateDir)).toMatch(/Cancelling/); } }, "when-idle");
    expect(outcome.phase).toBe("cancelled");
    expect(f.calls).toEqual(["install"]);
    expect(f.paused()).toBe(false);
    const d = f.db();
    try { expect(d.prepare("SELECT outcome FROM run WHERE id=?").get(run)!["outcome"]).toBeNull(); } finally { d.close(); }
  } finally { f.close(); }
});

test("c8-no-drain: a scheduled update escalated to now starts at once", async () => {
  const f = fixture();
  try {
    let slept = 0;
    const outcome = await f.start({ sleep: async () => { slept++; if (slept === 1) requestRuntimeUpdateNow(f.stateDir); if (slept > 3) throw Error("still waiting for its time"); } }, "at", "03:00");
    expect(outcome.phase).toBe("complete");
    expect(readRuntimeUpdate(f.stateDir)!.escalated).toBe(true);
  } finally { f.close(); }
});
