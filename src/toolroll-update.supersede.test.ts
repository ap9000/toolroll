/**
 * Item 3: a stuck `needs-attention` update never blocks a newer one or dead-ends `--cancel`.
 * - `toolroll update --yes` to a strictly newer release closes `needs-attention` as `superseded`
 *   when the currently running service is healthy, keeping all backup/kept files intact.
 * - `toolroll update --cancel` (and console cancel/update actions) close `needs-attention` the same way.
 * - Unhealthy running service, missing live DB, same/older target version, or active updater lock all fail closed.
 */
import { afterEach, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, provenance, sha512, TARBALL } from "../test/toolroll-update-kit.js";
import { pruneRuntimes, readRuntimeUpdate, startRuntimeUpdate, type UpdateSystem } from "./toolroll-update.js";
import { runUpdateCommand } from "./toolroll-update-cli.js";
import { sqliteLock, updateActivationGated, updateHostHandoffActive } from "./update-primitives.js";
import { cancelUpdate, requestUpdate } from "./update-actions.js";
import { updateStatus, updateSummaryLine } from "./update-status.js";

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
      // Both the new 0.7.0 runtime and the restored 0.6.0 check fail, leaving a genuine needs-attention journal.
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

test("toolroll update --yes to a newer release supersedes needs-attention when healthy, keeps backups through prune, and installs newer version", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);
  const backupBytes = readFileSync(stuck.backupPath!);
  const keptBytes = readFileSync(stuck.keptAside!);

  // Simulate an activation/handoff flag left behind on the stuck record.
  const journalFile = join(f.stateDir, "toolroll-update.json");
  writeFileSync(journalFile, JSON.stringify({ ...stuck, activation: true, handoff: true }), { mode: 0o600 });
  expect(updateActivationGated(f.stateDir)).toBe(true);
  expect(updateHostHandoffActive(f.stateDir)).toBe(true);

  const healthSeen: string[] = [];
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
          healthSeen.push(j.to.version);
          return true;
        },
      }),
    },
  );

  expect(code, lines.join("\n")).toBe(0);
  // Checked the running 0.6.0 service before superseding, then checked 0.8.0 after switching.
  expect(healthSeen[0]).toBe("0.6.0");
  expect(healthSeen).toContain("0.8.0");

  const current = readRuntimeUpdate(f.stateDir)!;
  expect(current.phase).toBe("complete");
  expect(current.to.version).toBe("0.8.0");
  expect(updateActivationGated(f.stateDir)).toBe(false);
  expect(updateHostHandoffActive(f.stateDir)).toBe(false);

  // Archived 0.7.0 journal is recorded as superseded with backups intact.
  const archived = JSON.parse(readFileSync(join(stuck.stageDir, "update.json"), "utf8")) as Record<string, unknown>;
  expect(archived["phase"]).toBe("superseded");
  expect(archived["activation"]).toBeUndefined();
  expect(archived["handoff"]).toBeUndefined();
  expect(String(archived["detail"])).toContain("0.8.0");
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(readFileSync(stuck.backupPath!)).toEqual(backupBytes);
  expect(existsSync(stuck.keptAside!)).toBe(true);
  expect(readFileSync(stuck.keptAside!)).toEqual(keptBytes);

  // Even if many newer staged folders exist, pruneRuntimes never deletes a superseded folder holding backup/kept files.
  const stagedRoot = join(f.stateDir, "staged-upgrades");
  for (let i = 1; i <= 5; i++) {
    const d = join(stagedRoot, `release-0.9.${i}-aaaa000${i}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "update.json"), JSON.stringify({ startedAt: `2026-10-0${i}T00:00:00.000Z` }));
  }
  const removed = pruneRuntimes(f.stateDir, []);
  expect(removed).not.toContain(stuck.stageDir);
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(existsSync(stuck.keptAside!)).toBe(true);

  // Action ledger records the superseding event.
  expect(f.ledger().some(entry => entry.action === "toolroll update superseded" && entry.outcome === "superseded")).toBe(true);
});

test("toolroll update --yes to a newer release refuses when the running service is unhealthy or live DB is missing", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);
  const callsBefore = f.calls.length;

  const lines: string[] = [];
  const code = await runUpdateCommand(
    ["--yes", "--version", "0.8.0"],
    line => lines.push(line),
    {
      current: f.current,
      databaseFile: f.databaseFile,
      method: { kind: "npm", updateCommand: "toolroll update --yes" },
      system: multiVersionSystem(f, {
        healthy: async () => false,
        lastHealthFailure: () => "launchd service is not running",
      }),
    },
  );

  expect(code).toBe(1);
  expect(lines.join("\n")).toContain("not healthy");
  expect(lines.join("\n")).toContain("launchd service is not running");
  expect(lines.join("\n")).toContain("toolroll update --resume");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  expect(f.calls.slice(callsBefore)).not.toContain("install");
  expect(existsSync(stuck.backupPath!)).toBe(true);

  // Also fails closed if the live database file is missing.
  rmSync(f.databaseFile, { force: true });
  lines.length = 0;
  const missingCode = await runUpdateCommand(
    ["--yes", "--version", "0.8.0"],
    line => lines.push(line),
    {
      current: f.current,
      databaseFile: f.databaseFile,
      method: { kind: "npm", updateCommand: "toolroll update --yes" },
      system: multiVersionSystem(f, { healthy: async () => true }),
    },
  );
  expect(missingCode).toBe(1);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
});

test("toolroll update --yes to the same version does not silently supersede needs-attention", async () => {
  const f = scratch();
  await makeNeedsAttention(f);
  const callsBefore = f.calls.length;

  const lines: string[] = [];
  const code = await runUpdateCommand(
    ["--yes", "--version", "0.7.0"],
    line => lines.push(line),
    {
      current: f.current,
      databaseFile: f.databaseFile,
      method: { kind: "npm", updateCommand: "toolroll update --yes" },
      system: multiVersionSystem(f, { healthy: async () => true }),
    },
  );

  expect(code).toBe(1);
  const text = lines.join("\n");
  expect(text).toContain("toolroll update --resume");
  expect(text).toContain("toolroll update --cancel");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  expect(f.calls.slice(callsBefore)).not.toContain("install");
});

test("toolroll update --cancel clears needs-attention as superseded when healthy, keeps backups, and refuses when unhealthy or locked", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);
  const journalFile = join(f.stateDir, "toolroll-update.json");
  writeFileSync(journalFile, JSON.stringify({ ...stuck, activation: true, handoff: true }), { mode: 0o600 });

  // 1. Unhealthy running service: --cancel refuses with exit 1 and keeps needs-attention open.
  const unhealthyLines: string[] = [];
  const unhealthyCode = await runUpdateCommand(
    ["--cancel"],
    line => unhealthyLines.push(line),
    {
      current: f.current,
      databaseFile: f.databaseFile,
      system: multiVersionSystem(f, { healthy: async () => false, lastHealthFailure: () => "console offline" }),
    },
  );
  expect(unhealthyCode).toBe(1);
  expect(unhealthyLines.join("\n")).toContain("not healthy");
  expect(unhealthyLines.join("\n")).toContain("console offline");
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");

  // 2. Active updater holding the stage lock: --cancel refuses and leaves the record alone.
  const lock = sqliteLock(join(stuck.stageDir, "worker.sqlite"));
  expect(lock).not.toBeNull();
  try {
    const lockedLines: string[] = [];
    const lockedCode = await runUpdateCommand(
      ["--cancel"],
      line => lockedLines.push(line),
      { current: f.current, databaseFile: f.databaseFile, system: multiVersionSystem(f, { healthy: async () => true }) },
    );
    expect(lockedCode).toBe(1);
    expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("needs-attention");
  } finally {
    lock!.close();
  }

  // 3. Healthy running service, no updater running: --cancel marks superseded, keeps backups, lifts gates.
  const okLines: string[] = [];
  const okCode = await runUpdateCommand(
    ["--cancel"],
    line => okLines.push(line),
    { current: f.current, databaseFile: f.databaseFile, system: multiVersionSystem(f, { healthy: async () => true }) },
  );
  expect(okCode, okLines.join("\n")).toBe(0);
  expect(okLines.join("\n")).toContain("superseded");
  expect(okLines.join("\n")).toContain(stuck.backupPath!);
  expect(readRuntimeUpdate(f.stateDir)?.phase).toBe("superseded");
  expect(updateActivationGated(f.stateDir)).toBe(false);
  expect(updateHostHandoffActive(f.stateDir)).toBe(false);
  expect(existsSync(stuck.backupPath!)).toBe(true);
  expect(existsSync(stuck.keptAside!)).toBe(true);

  const status = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now(), release: null });
  expect(status.state).toBe("cancelled");
  expect(updateSummaryLine(status)).toBeNull();
});

test("console updateStatus, cancelUpdate, and requestUpdate handle needs-attention cleanly", async () => {
  const f = scratch();
  const stuck = await makeNeedsAttention(f);

  const before = updateStatus({ stateDir: f.stateDir, current: "0.6.0", now: f.system.now(), release: null });
  expect(before.state).toBe("needs-attention");
  expect(before.cancellable).toBe(true);
  expect(before.next).toContain("toolroll update --cancel");

  // Same version is still refused by requestUpdate.
  const launched: string[] = [];
  const same = await requestUpdate(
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
    { when: "now", version: "0.7.0" },
  );
  expect(same.ok).toBe(false);
  expect(same.error).toBe("busy");
  expect(launched).toHaveLength(0);

  // Newer version supersedes the stuck 0.7.0 record and launches 0.8.0.
  const newer = await requestUpdate(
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
  expect(newer.ok, newer.message).toBe(true);
  expect(launched).toHaveLength(1);
  expect(readRuntimeUpdate(f.stateDir)?.to.version).toBe("0.8.0");
  expect(JSON.parse(readFileSync(join(stuck.stageDir, "update.json"), "utf8")).phase).toBe("superseded");
  expect(existsSync(stuck.backupPath!)).toBe(true);

  // Separately verify cancelUpdate directly on a needs-attention journal.
  const f2 = scratch();
  const stuck2 = await makeNeedsAttention(f2);
  const cancelled = cancelUpdate({ stateDir: f2.stateDir, now: f2.system.now() });
  expect(cancelled.ok, cancelled.message).toBe(true);
  expect(readRuntimeUpdate(f2.stateDir)?.phase).toBe("superseded");
  expect(existsSync(stuck2.backupPath!)).toBe(true);
});
