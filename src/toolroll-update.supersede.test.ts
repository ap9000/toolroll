/**
 * Narrowed CLI-only stuck update recovery:
 * - Console (`updateStatus`, `cancelUpdate`, `requestUpdate`) never supersedes or cancels `needs-attention`.
 * - CLI `toolroll update --yes` (to a release strictly newer than both the proven running version and the stuck
 *   target) and `toolroll update --cancel` close `needs-attention` using the 0.9.155-compatible terminal phase
 *   `"cancelled"` (with `from` set to the proven running runtime) only after proving live DB readability, real
 *   service unit, fresh worker heartbeat + current-registration adoption marker (when a worker is registered), and the full
 *   update health check — all under the state-directory-wide lock with under-lock re-read of expected ID and
 *   from/to versions.
 * - Stale `resumeRuntimeUpdate` cannot run or overwrite a replacement journal.
 * - Backups/kept files of a superseded `needs-attention` stage (and unreadable stage journals) are protected from
 *   BOTH `pruneRuntimes` (updater) and `pruneStagedRuntimes` (storage sweep).
 */
import { afterEach, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixture, provenance, sha512, TARBALL } from "../test/toolroll-update-kit.js";
import { pruneRuntimes, readRuntimeUpdate, resumeRuntimeUpdate, startRuntimeUpdate, workerAdoptedIfApplicable, type RuntimeUpdateJournal, type UpdateSystem } from "./toolroll-update.js";
import { openStore } from "./store.js";
import { runUpdateCommand } from "./toolroll-update-cli.js";
import { durableJson, recordWorkerAdoptionDone, sqliteLock, updateActivationGated, updateHostHandoffActive } from "./update-primitives.js";
import { cancelUpdate, requestUpdate } from "./update-actions.js";
import { updateStatus, updateSummaryLine } from "./update-status.js";
import { pruneStagedRuntimes, stagePlan } from "./staged-runtimes.js";

const fixtures: ReturnType<typeof fixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

function scratch() {
  const f = fixture();
  fixtures.push(f);
  return f;
}

/** Drive a real 0.6.0 -> 0.7.0 update into `needs-attention` with real backup + kept-aside files on disk. */
async function makeNeedsAttention(f: ReturnType<typeof fixture>) {
  let restarts = 0;
  const outcome = await startRuntimeUpdate(
    { stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now", at: null },
    {
      ...f.system,
      restartService: async () => {
        f.calls.push("restart");
        if (++restarts === 1) f.write("T-mid-update");
      },
      healthy: async () => false,
      lastHealthFailure: () => "console did not answer in time",
    },
  );
  expect(outcome.ok).toBe(false);
  expect(outcome.phase).toBe("needs-attention");
  const stuck = readRuntimeUpdate(f.stateDir)!;
  expect(stuck.phase).toBe("needs-attention");
  expect(stuck.to.version).toBe("0.7.0");
  expect(stuck.backupPath && existsSync(stuck.backupPath)).toBe(true);
  expect(stuck.keptAside && existsSync(stuck.keptAside)).toBe(true);
  return stuck;
}

/** A system whose release/install/provenance works for any version (0.7.0, 0.8.0, ...). */
function multiVersionSystem(f: ReturnType<typeof fixture>, overrides: Partial<UpdateSystem> = {}): UpdateSystem {
  return {
    ...f.system,
    attestations: async url => {
      const version = /toolroll@(\d+\.\d+\.\d+)$/.exec(url)?.[1] ?? "0.8.0";
      return provenance({ version });
    },
    release: async version => ({
      version,
      tarball: `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`,
      integrity: `sha512-${sha512(TARBALL).toString("base64")}`,
      attestations: `https://registry.npmjs.org/-/npm/v1/attestations/toolroll@${version}`,
    }),
    ...overrides,
  };
}

/** Seed a live worker runner row in `orders.db`. */
function seedRunner(f: ReturnType<typeof fixture>, heartbeatAt: string, name = "worker-1"): void {
  const d = f.db();
  try {
    d.prepare("INSERT OR REPLACE INTO runner(name, host, credential_hash, capacity, registered_at, heartbeat_at, repos) VALUES(?, 'localhost', 'h', 1, ?, ?, '[]')")
      .run(name, heartbeatAt, heartbeatAt);
  } finally { d.close(); }
}

test("CLI update --yes to a newer release supersedes needs-attention using 0.9.155-compatible cancelled phase, keeps backups through BOTH pruners, and installs newer version", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);
  const backupBytes = readFileSync(stuck.backupPath!);
  const keptBytes = readFileSync(stuck.keptAside!);

  // Simulate leftover activation/handoff gates on the stuck record.
  const journalFile = join(f.stateDir, "toolroll-update.json");
  writeFileSync(journalFile, JSON.stringify({ ...stuck, activation: true, handoff: true }), { mode: 0o600 });
  expect(updateActivationGated(f.stateDir)).toBe(true);
  expect(updateHostHandoffActive(f.stateDir)).toBe(true);

  const healthViews: { to: string; startedAt: string; stoppedAt: string | null | undefined; unit: string | null; links: number }[] = [];
  const lines: string[] = [];
  const code = await runUpdateCommand(
    ["--yes", "--version", "0.8.0"],
    line => lines.push(line),
    {
      current: f.current,
      databaseFile: f.databaseFile,
      method: { kind: "npm", updateCommand: "toolroll update --yes" },
      system: multiVersionSystem(f, {
        healthy: async j => {
          healthViews.push({
            to: j.to.version,
            startedAt: j.startedAt,
            stoppedAt: j.timing?.stoppedAt,
            unit: j.switched?.unit?.path ?? null,
            links: j.switched?.links.length ?? 0,
          });
          return true;
        },
      }),
    },
  );

  expect(code, lines.join("\n")).toBe(0);
  // First health check proved the running 0.6.0 service with real timestamps, service unit and links (no shortcuts).
  expect(healthViews[0]).toMatchObject({ to: "0.6.0", unit: f.unit });
  expect(healthViews[0]!.startedAt).toBe(stuck.startedAt);
  expect(Number.isFinite(Date.parse(healthViews[0]!.stoppedAt ?? ""))).toBe(true);
  expect(healthViews[0]!.links).toBeGreaterThan(0);
  expect(healthViews.some(v => v.to === "0.8.0")).toBe(true);

  const current = readRuntimeUpdate(f.stateDir)!;
  expect(current.phase).toBe("complete");
  expect(current.to.version).toBe("0.8.0");
  expect(updateActivationGated(f.stateDir)).toBe(false);
  expect(updateHostHandoffActive(f.stateDir)).toBe(false);

  // Archived 0.7.0 journal uses 0.9.155-compatible terminal phase "cancelled" while preserving the needs-attention step and backups.
  const archived = JSON.parse(readFileSync(join(stuck.stageDir, "update.json"), "utf8")) as { phase: string; steps: { phase: string }[]; activation?: unknown; handoff?: unknown; detail: string; from: { version: string } };
  expect(archived.phase).toBe("cancelled");
  expect(archived.from.version).toBe("0.6.0");
  expect(archived.steps.some(s => s.phase === "needs-attention")).toBe(true);
  expect(archived.activation).toBeUndefined();
  expect(archived.handoff).toBeUndefined();
  expect(archived.detail).toContain("0.8.0");
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(readFileSync(stuck.backupPath!)).toEqual(backupBytes);
  expect(existsSync(stuck.keptAside!)).toBe(true);
  expect(readFileSync(stuck.keptAside!)).toEqual(keptBytes);

  // Remove orders.kept.* to prove a backup-only superseded stage (only orders.backup.db) is STILL protected from BOTH pruners.
  rmSync(stuck.keptAside!, { force: true });
  expect(existsSync(stuck.backupPath!)).toBe(true);

  const stagedRoot = join(f.stateDir, "staged-upgrades");
  const now = new Date("2026-11-01T00:00:00.000Z");
  const newerDirs: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const d = join(stagedRoot, `release-0.9.${i}-aaaa000${i}`);
    mkdirSync(join(d, "runtime", "dist"), { recursive: true });
    writeFileSync(join(d, "update.json"), JSON.stringify({
      startedAt: `2026-10-1${i}T00:00:00.000Z`,
      finishedAt: `2026-10-1${i}T00:05:00.000Z`,
      phase: "complete",
      steps: [{ phase: "complete", at: `2026-10-1${i}T00:05:00.000Z` }],
    }));
    writeFileSync(join(d, "orders.backup.db"), "completed backup");
    newerDirs.push(d);
  }
  // Also create a stage with corrupt/unreadable update.json + backup (aged older than newerDirs so it isn't "newest"):
  // both pruners must fail closed and keep it specifically for its protected backup.
  const corruptStage = join(stagedRoot, "release-0.6.5-deadbeef");
  mkdirSync(corruptStage, { recursive: true });
  writeFileSync(join(corruptStage, "update.json"), "{not-json");
  writeFileSync(join(corruptStage, "orders.backup.db"), "keep fail-closed");
  const oldMtime = new Date("2026-10-01T00:00:00.000Z");
  utimesSync(corruptStage, oldMtime, oldMtime);

  // 1. Updater's pruneRuntimes keeps stuck.stageDir and corruptStage, while pruning old completed stages.
  const removedByUpdater = pruneRuntimes(f.stateDir, [join(newerDirs[4]!, "runtime", "dist")]);
  expect(removedByUpdater).not.toContain(stuck.stageDir);
  expect(removedByUpdater).not.toContain(corruptStage);
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(existsSync(join(corruptStage, "orders.backup.db"))).toBe(true);

  // 2. Storage sweep's stagePlan & pruneStagedRuntimes ALSO keep stuck.stageDir and corruptStage.
  const inUse = [join(newerDirs[4]!, "runtime", "dist", "cli.js")];
  const plan = stagePlan(f.stateDir, inUse, now);
  expect(plan.refused).toBeNull();
  expect(plan.keep.find(k => k.path === stuck.stageDir)?.why).toBe("kept-aside database");
  expect(plan.keep.find(k => k.path === corruptStage)?.why).toBe("kept-aside database");
  expect(plan.go.map(g => g.path)).not.toContain(stuck.stageDir);
  expect(plan.go.map(g => g.path)).not.toContain(corruptStage);

  const sweepResult = pruneStagedRuntimes(f.stateDir, now, { inUse: () => inUse });
  expect(sweepResult.refused).toBeNull();
  expect(sweepResult.removed).not.toContain(stuck.stageDir);
  expect(sweepResult.removed).not.toContain(corruptStage);
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(existsSync(join(corruptStage, "orders.backup.db"))).toBe(true);

  expect(f.ledger().some(entry => entry.action === "toolroll update cancelled" && entry.outcome === "cancelled" && entry.detail.includes("superseded by 0.8.0"))).toBe(true);
});

test("CLI supersede/cancel requires a heartbeat after this check starts and adoption from the current registration", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);
  const oldStop = Date.parse(stuck.timing?.restoreStoppedAt ?? stuck.timing?.stoppedAt ?? stuck.startedAt);
  let clockMs = oldStop + 120_000;
  let pulse = false;
  const system = (overrides: Partial<UpdateSystem> = {}) => multiVersionSystem(f, {
    now: () => new Date(clockMs),
    sleep: async ms => {
      clockMs += ms;
      if (pulse) {
        const db = f.db();
        try { db.prepare("UPDATE runner SET heartbeat_at = ?").run(new Date(clockMs).toISOString()); }
        finally { db.close(); }
      }
    },
    healthy: async () => true,
    ...overrides,
  });
  const cancel = async (overrides: Partial<UpdateSystem> = {}) => {
    const lines: string[] = [];
    const code = await runUpdateCommand(["--cancel"], line => lines.push(line), {
      current: f.current, databaseFile: f.databaseFile, system: system(overrides),
    });
    return { code, out: lines.join("\n") };
  };
  expect((await cancel({ serviceUnit: () => null })).out).toContain("No Toolroll background service was found");

  // A stopped worker only 30 seconds old passed the old stop-time/60-second test.
  const registration = clockMs - 40_000;
  seedRunner(f, new Date(registration).toISOString());
  recordWorkerAdoptionDone(f.stateDir, { version: "0.6.0", runner: "worker-1", carried: { adopted: 0, closedOut: 0, retired: 0 } }, new Date(registration + 1000));
  const db = f.db();
  try { db.prepare("UPDATE runner SET heartbeat_at = ?").run(new Date(clockMs - 30_000).toISOString()); }
  finally { db.close(); }
  const stale = await cancel();
  expect(stale.code).toBe(1);
  expect(stale.out).toContain("worker heartbeat is stale");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");

  // A new process reuses the same runner name and heartbeats, but has not adopted yet.
  seedRunner(f, new Date(clockMs).toISOString());
  pulse = true;
  const wrongIncarnation = await cancel();
  expect(wrongIncarnation.code).toBe(1);
  expect(wrongIncarnation.out).toContain("adoption");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");

  // A marker naming a different runner cannot borrow this worker's fresh heartbeat.
  recordWorkerAdoptionDone(f.stateDir, { version: "0.6.0", runner: "previous-worker", carried: { adopted: 0, closedOut: 0, retired: 0 } }, new Date(clockMs));
  expect((await cancel()).code).toBe(1);

  // Current registration adopted before the check; its next heartbeat proves it is still alive.
  recordWorkerAdoptionDone(f.stateDir, { version: "0.6.0", runner: "worker-1", carried: { adopted: 0, closedOut: 0, retired: 0 } }, new Date(clockMs));
  // A worker replaced during the platform check must also supply its own adoption proof.
  const changed = await cancel({ healthy: async () => {
    clockMs += 1;
    seedRunner(f, new Date(clockMs).toISOString());
    return true;
  } });
  expect(changed.code).toBe(1);
  expect(changed.out).toContain("adoption");
  recordWorkerAdoptionDone(f.stateDir, { version: "0.6.0", runner: "worker-1", carried: { adopted: 0, closedOut: 0, retired: 0 } }, new Date(clockMs));
  const healthy = await cancel();
  expect(healthy.code, healthy.out).toBe(0);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("cancelled");
  expect(existsSync(stuck.backupPath!)).toBe(true);

  const f2 = scratch();
  await makeNeedsAttention(f2);
  writeFileSync(f2.databaseFile, "not a sqlite database");
  const corrupt = await runUpdateCommand(["--yes", "--version", "0.8.0"], () => {}, {
    current: f2.current, databaseFile: f2.databaseFile,
    method: { kind: "npm", updateCommand: "toolroll update --yes" },
    system: multiVersionSystem(f2, { healthy: async () => true }),
  });
  expect(corrupt).toBe(1);
  expect(readRuntimeUpdate(f2.stateDir)?.phase).toBe("needs-attention");
});

test("CLI supersede refuses when proven running version is not older than requested target, and refuses downgrade", async () => {
  const f = scratch();
  await makeNeedsAttention(f);
  const callsBefore = f.calls.length;

  // Same version as stuck target (0.7.0) is refused.
  const sameLines: string[] = [];
  const sameCode = await runUpdateCommand(["--yes", "--version", "0.7.0"], line => sameLines.push(line), {
    current: f.current,
    databaseFile: f.databaseFile,
    method: { kind: "npm", updateCommand: "toolroll update --yes" },
    system: multiVersionSystem(f, { healthy: async () => true }),
  });
  expect(sameCode).toBe(1);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  expect(f.calls.slice(callsBefore)).not.toContain("install");

  // Service unit actually runs 0.8.0 (drifted ahead of CLI 0.6.0): requesting 0.8.0 must refuse because running 0.8.0 is NOT older than 0.8.0.
  const dist080 = join(f.root, "installed-080", "dist");
  mkdirSync(dist080, { recursive: true });
  writeFileSync(join(dist080, "bin.js"), "// 0.8.0");
  writeFileSync(join(dirname(dist080), "package.json"), JSON.stringify({ name: "toolroll", version: "0.8.0" }));
  writeFileSync(f.unit, f.unitText.replaceAll(f.oldDist, dist080));

  const notOlderLines: string[] = [];
  const notOlderCode = await runUpdateCommand(["--yes", "--version", "0.8.0"], line => notOlderLines.push(line), {
    current: f.current,
    databaseFile: f.databaseFile,
    method: { kind: "npm", updateCommand: "toolroll update --yes" },
    system: multiVersionSystem(f, { serviceUnit: () => f.unit, healthy: async () => true }),
  });
  expect(notOlderCode).toBe(1);
  expect(notOlderLines.join("\n")).toContain("0.8.0");
  expect(notOlderLines.join("\n")).toContain("not older");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
});

test("state-directory lock excludes concurrent operations, re-read rejects mutated journal, and stale resume refuses after supersede", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);

  // 1. Held state-dir lock blocks supersede cleanly.
  const stateLock = sqliteLock(join(f.stateDir, "toolroll-update.lock.sqlite"));
  expect(stateLock).not.toBeNull();
  try {
    const locked = await startRuntimeUpdate(
      { stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.8.0", when: "now", at: null },
      multiVersionSystem(f, { healthy: async () => true }),
    );
    expect(locked.ok).toBe(false);
    expect(locked.message).toContain("Another update operation is in progress");
    expect(readRuntimeUpdate(f.stateDir)?.id).toBe(stuck.id);
    expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  } finally {
    stateLock!.close();
  }

  // 2. If journal to.version mutates during health check, under-lock re-read refuses without overwriting.
  const mutated = await startRuntimeUpdate(
    { stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.8.0", when: "now", at: null },
    multiVersionSystem(f, {
      healthy: async () => {
        const jFile = join(f.stateDir, "toolroll-update.json");
        const cur = JSON.parse(readFileSync(jFile, "utf8")) as Record<string, unknown>;
        writeFileSync(jFile, JSON.stringify({ ...cur, to: { version: "0.7.5", dist: "" } }), { mode: 0o600 });
        return true;
      },
    }),
  );
  expect(mutated.ok).toBe(false);
  expect(mutated.message).toContain("changed while checking");
  expect(readRuntimeUpdate(f.stateDir)?.to.version).toBe("0.7.5");

  // Restore original to.version for race test.
  writeFileSync(join(f.stateDir, "toolroll-update.json"), JSON.stringify(stuck), { mode: 0o600 });

  // 3. Stale resume racing against supersede (even without --id): if toolroll-update.json is replaced between
  //    resumeRuntimeUpdate's initial read and driveRuntimeUpdate's lock acquisition, driveRuntimeUpdate refuses
  //    immediately without running restore or overwriting the replacement journal.
  let replacedDuringResume = false;
  let replacementId = "";
  const racingResume = await resumeRuntimeUpdate(f.stateDir, multiVersionSystem(f, {
    now: () => {
      if (!replacedDuringResume) {
        replacedDuringResume = true;
        // Simulate another process having replaced toolroll-update.json with a new update right before driveRuntimeUpdate locks.
        const next = { ...stuck, id: "11111111-1111-4111-8111-111111111111", phase: "verifying", to: { version: "0.8.0", dist: "" } };
        replacementId = next.id;
        writeFileSync(join(f.stateDir, "toolroll-update.json"), JSON.stringify(next), { mode: 0o600 });
      }
      return f.system.now();
    },
    healthy: async () => true,
  }));
  expect(racingResume.ok).toBe(false);
  expect(racingResume.message).toContain("different update");
  expect(readRuntimeUpdate(f.stateDir)?.id).toBe(replacementId);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("verifying");

  // Restore stuck journal and run a full supersede -> 0.8.0, then verify --id resume also refuses cleanly.
  writeFileSync(join(f.stateDir, "toolroll-update.json"), JSON.stringify(stuck), { mode: 0o600 });
  const superseded = await startRuntimeUpdate(
    { stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.8.0", when: "now", at: null },
    multiVersionSystem(f, { healthy: async () => true }),
  );
  expect(superseded.ok, superseded.message).toBe(true);
  const replacement = readRuntimeUpdate(f.stateDir)!;
  expect(replacement.id).not.toBe(stuck.id);
  expect(replacement.to.version).toBe("0.8.0");

  const staleResume = await resumeRuntimeUpdate(f.stateDir, multiVersionSystem(f, { healthy: async () => true }), stuck.id);
  expect(staleResume.message).toContain("no longer the saved one");
  expect(readRuntimeUpdate(f.stateDir)?.id).toBe(replacement.id);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("complete");
});

test("console updateStatus, cancelUpdate, and requestUpdate do NOT supersede or cancel needs-attention (CLI only)", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);

  const before = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now(), release: null });
  expect(before.state).toBe("needs-attention");
  expect(before.cancellable).toBe(false);
  expect(before.next).toContain("toolroll update --cancel");

  // Console cancelUpdate refuses needs-attention and leaves journal untouched.
  const cancelled = cancelUpdate({ stateDir: f.stateDir, now: f.system.now() });
  expect(cancelled.ok).toBe(false);
  expect(cancelled.error).toBe("past-switch");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");

  // Console requestUpdate to a newer version refuses needs-attention (CLI-only supersede).
  const launched: string[] = [];
  const requested = await requestUpdate(
    {
      stateDir: f.stateDir,
      databaseFile: f.databaseFile,
      current: f.current,
      method: { kind: "npm", updateCommand: "toolroll update --yes" },
      actor: "ada",
      now: f.system.now(),
      launch: async args => { launched.push(args.id); },
      release: null,
    },
    { when: "now", version: "0.8.0" },
  );
  expect(requested.ok).toBe(false);
  expect(requested.error).toBe("busy");
  expect(launched).toHaveLength(0);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  expect(existsSync(stuck.backupPath!)).toBe(true);

  // After CLI --cancel clears it, status reports cancelled with the proven running version and no banner line.
  const cliCancel = await runUpdateCommand(["--cancel"], () => {}, {
    current: f.current,
    databaseFile: f.databaseFile,
    system: multiVersionSystem(f, { healthy: async () => true }),
  });
  expect(cliCancel).toBe(0);
  const after = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now(), release: null });
  expect(after.state).toBe("cancelled");
  expect(after.secondary).toContain("Still on 0.6.0");
  expect(updateSummaryLine(after)).toBeNull();
});

test("normal update health binds marker, heartbeat, registration, boot, and deferred repos to one worker incarnation (B155-5)", () => {
  const f = scratch();
  const targetDist = join(f.root, "target-070", "dist");
  mkdirSync(targetDist, { recursive: true });
  writeFileSync(join(targetDist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true }));
  const stoppedMs = Date.parse("2026-12-10T10:00:00.000Z");
  const journal: RuntimeUpdateJournal = {
    version: 1,
    id: "upd-incarnation-bind",
    stateDir: f.stateDir,
    stageDir: join(f.stateDir, "stage"),
    kind: "update",
    databaseFile: f.databaseFile,
    from: { version: "0.6.0", dist: f.oldDist },
    to: { version: "0.7.0", dist: targetDist },
    when: "now",
    at: null,
    actor: "ada",
    phase: "health",
    detail: "",
    steps: [],
    startedAt: new Date(stoppedMs - 1_000).toISOString(),
    updatedAt: new Date(stoppedMs).toISOString(),
    timing: { stoppedAt: new Date(stoppedMs).toISOString() },
  };
  const reg1 = new Date(stoppedMs + 1_000).toISOString();
  const adopt1 = new Date(stoppedMs + 2_000).toISOString();
  const reg2 = new Date(stoppedMs + 5_000).toISOString();
  const beat2 = new Date(stoppedMs + 6_000).toISOString();

  // 1. Stale marker from incarnation #1 + fresh registration & heartbeat from incarnation #2 cannot pass.
  seedRunner(f, reg2, "worker-1");
  {
    const db = f.db();
    try { db.prepare("UPDATE runner SET heartbeat_at = ? WHERE name = 'worker-1'").run(beat2); }
    finally { db.close(); }
  }
  recordWorkerAdoptionDone(f.stateDir, {
    version: "0.7.0",
    runner: "worker-1",
    boot: "boot-1",
    carried: { adopted: 0, closedOut: 0, retired: 0 },
  }, new Date(adopt1));
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  // 2. Marker carrying an earlier registration timestamp cannot pass even if its `at` is fresh.
  durableJson(join(f.stateDir, "worker-adoption.json"), {
    v: 1,
    version: "0.7.0",
    runner: "worker-1",
    boot: "boot-1",
    registeredAt: reg1,
    at: beat2,
    carried: { adopted: 0, closedOut: 0, retired: 0 },
    repos: { "": { at: beat2, carried: { adopted: 0, closedOut: 0, retired: 0 } } },
  });
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  // 3. Marker with empty boot cannot pass.
  durableJson(join(f.stateDir, "worker-adoption.json"), {
    v: 1,
    version: "0.7.0",
    runner: "worker-1",
    boot: "",
    registeredAt: reg2,
    at: beat2,
    carried: { adopted: 0, closedOut: 0, retired: 0 },
    repos: { "": { at: beat2, carried: { adopted: 0, closedOut: 0, retired: 0 } } },
  });
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  // 4. Fresh marker for incarnation #2 + stale heartbeat (older than registration or stop) cannot pass,
  //    even while another runner has a fresh heartbeat.
  seedRunner(f, beat2, "other-worker");
  durableJson(join(f.stateDir, "worker-adoption.json"), {
    v: 1,
    version: "0.7.0",
    runner: "worker-1",
    boot: "boot-2",
    registeredAt: reg2,
    at: beat2,
    carried: { adopted: 0, closedOut: 0, retired: 0 },
    repos: { "": { at: beat2, carried: { adopted: 0, closedOut: 0, retired: 0 } } },
  });
  {
    const db = f.db();
    try { db.prepare("UPDATE runner SET heartbeat_at = ? WHERE name = 'worker-1'").run(new Date(stoppedMs + 4_000).toISOString()); }
    finally { db.close(); }
  }
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  // Restore worker-1's fresh heartbeat bound to reg2: now single-incarnation health passes.
  {
    const db = f.db();
    try { db.prepare("UPDATE runner SET heartbeat_at = ? WHERE name = 'worker-1'").run(beat2); }
    finally { db.close(); }
  }
  expect(workerAdoptedIfApplicable(journal)).toBe(true);

  // 5. Corrupt deferred-repos row in installation_fact must fail closed (never silently return []).
  const deferredRepo = "/repos/deferred-open";
  {
    const db = f.db();
    try {
      db.prepare("INSERT OR REPLACE INTO installation_fact(key, value, created_at) VALUES(?, ?, ?)")
        .run("runner-deferred-repos:worker-1", "{not-json", reg2);
    } finally { db.close(); }
  }
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  {
    const db = f.db();
    try {
      db.prepare("INSERT OR REPLACE INTO installation_fact(key, value, created_at) VALUES(?, ?, ?)")
        .run("runner-deferred-repos:worker-1", JSON.stringify({ registeredAt: reg2, repos: [123] }), reg2);
    } finally { db.close(); }
  }
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  // 6. Valid deferred repo with an open run must be adopted by this exact incarnation before health passes.
  {
    const store = openStore(f.databaseFile);
    try {
      const ref = store.refFor("built-in", "T-1");
      store.placeTask(ref.id, deferredRepo);
      store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key, value, created_at) VALUES(?, ?, ?)")
        .run("runner-deferred-repos:worker-1", JSON.stringify({ registeredAt: reg2, repos: [deferredRepo] }), reg2);
      store.handle.prepare("INSERT INTO run(task_ref, lease_id, runner, role, branch, worktree, started_at) VALUES(?, 'lease-def', 'worker-1', 'builder', 'b/def', ?, ?)")
        .run(ref.id, deferredRepo, reg1);
    } finally { store.close(); }
  }
  expect(workerAdoptedIfApplicable(journal)).toBe(false);

  durableJson(join(f.stateDir, "worker-adoption.json"), {
    v: 1,
    version: "0.7.0",
    runner: "worker-1",
    boot: "boot-2",
    registeredAt: reg2,
    at: beat2,
    carried: { adopted: 1, closedOut: 0, retired: 0 },
    repos: { [deferredRepo]: { at: beat2, carried: { adopted: 1, closedOut: 0, retired: 0 } } },
  });
  expect(workerAdoptedIfApplicable(journal)).toBe(true);
});
