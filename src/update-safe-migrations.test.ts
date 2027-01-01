import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  MIN_COMPAT_SCHEMA_VERSION,
  openStore,
  readSchemaVersion,
  SCHEMA_VERSION,
  UPDATE_SAFE_MIGRATIONS,
  updateSafeSchema,
} from "./store.js";
import { addApprover, approve, propose } from "./scope.js";
import { verifiedDatabaseBackup } from "./update-primitives.js";
import { verifyLedgerChain } from "./ledger-chain.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const GATE = "00000000-0000-4000-8000-000000000190";
const NOW = new Date("2026-11-20T00:00:00Z");

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "update-safe-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seedPopulated(file: string, dir: string): void {
  const s = openStore(file);
  try {
    s.createTask({ id: "t1", title: "Preserve across update" }, NOW);
    const who = addApprover(s, "alex", NOW);
    if (!who.ok) throw new Error("approver failed");
    for (const phase of ["build", "plan", "review"] as const) {
      s.setPhaseConfig("installation", phase, "codex", "gpt-5-codex", "alex", NOW);
    }
    s.placeTask(s.refFor("built-in", "t1").id, dir, {}, NOW);
    const proposed = propose(s, {
      taskId: "t1",
      goal: "Keep authority across update",
      touches: ["."],
      acceptance: [{ id: "c1", statement: "History preserved", how: null, evidence: ["check"] }],
      now: NOW,
    });
    const approved = approve(s, "t1", "alex", NOW, proposed.digest, who.token);
    if (!approved.ok) throw new Error(`approve failed: ${approved.reason}`);
  } finally {
    s.close();
  }
}

describe("update-safe migrations", () => {
  test("every schema version is explicitly classed update-safe from the v190 baseline up", () => {
    // v191 adds chat_attachment and companion_upload tables additively.
    // v192 widens decision/run_stop via CHECK constraints to admit 'phone' while keeping every row.
    // v193 adds phone_approval_policy and widens approval_request decision choices additively.
    // v194 adds companion_push_token for paired iPhone APNs alert and Live Activity push tokens.
    // v195 widens seven provider CHECKs to admit Grok, Copilot, Kiro, Amp and Droid while keeping every row.
    // v196 widens the lead, Direct Chat and build provider CHECKs to every agent and restores Pi chats, keeping every row.
    // v197 preserves bundle history while adding local content pins and inert plug-in metadata.
    // v198 binds ACP check requests to the project whose network they run under.
    // v199 adds owner_mode, pending_local_land, and project_network.recovery_network_json.
    // v200 adds provider_limit_sample, the usage-window time series.
    // v201 and v202 are claimed by other open branches; this build has no step for them.
    // v203 adds run.crash_recoveries for bounded detached run-host crash recovery.
    // v204 is claimed by other open branches; this build has no step for it.
    // v205 adds engine tables (task_dispatch_state, engine_dirty, engine_event, housekeeping_cursor), strictly additive.
    // v206 installs engine_dirty coexistence triggers (with overflow marker), strictly additive.
    // v207 and v208 are claimed by other open branches; this build has no step for them.
    // v209 adds task_ref.builder_provider/model and reviewer_provider/model for per-task CLI agent choice, strictly additive.
    // v210 adds lead_step, the per-step Lead prompt-cache ledger, strictly additive.
    // v211 is claimed by another open branch; this build has no step for it.
    // v212 adds review-loop Slice 1 (review_pass, finding_event, finding_occurrence, review_check_receipt, finding columns, pass_kind), strictly additive.
    // v213 adds the Roadmap tables (boards, columns, items, labels, deps, comments, task links, events, views, idempotency, quotas, ingest receipts), strictly additive.
    // v214 widens checkout_cleanup_setting.idle CHECK to admit '2d' and adds low_disk_gb for low-disk cleanup.
    // v215 widens passkey_challenges.kind CHECK to include 'update' for paired-device Toolroll updates.
    // v216 adds task_edge.until_landed, landed_cleanup.trusted, and landed_cleanup_by_task, strictly additive.
    // v217 adds dispatch_skip for durable per-task skip recording and stall alerting, strictly additive.
    // v218 adds project_review_check for approver-signed read-only review checks (Slice 4), strictly additive.
    // v219 widens credential.kind CHECK to include 'grok' for scoped, revocable Grok Bot credentials while keeping every row.
    // v220 widens roadmap_item_task.relation to include 'moved-from' and adds nullable task_archive.roadmap_item_id.
    // v221 adds task_plan_mode for opt-in committee planning mode and explicit paid-model approval, strictly additive.
    expect(MIN_COMPAT_SCHEMA_VERSION).toBe(190);
    // v222 is reserved on a parallel branch. v223 adds the Library and its search index. v224 adds appearance_preference.
    // v225 adds computer use (consent, terms and the refusal socket). v226 adds the Chat v2 timeline tables
    // (thread_aside, aside_attachment, thread_pin, decision_anchor, chat_external_ref, tray_draft, thread_read, thread_notify), strictly additive.
    // v227 widens passkey_challenges.kind to record 'flow' challenges (workflow decisions from a paired iPhone).
    // v233 adds sign-in passkeys (web_login_passkey, web_login_challenge, web_session.login_passkey), strictly additive.
    // v235 is reserved. v236 adds nullable phase efforts.
    // v234 adds lead_message.work, mate_turn.work and lead_config.live_session, strictly additive.
    // v239 widens memory_session.kind while preserving existing sessions.
    // v242 is reserved. v243 adds Lead appearance and focus with defaults for every existing Lead.
    expect(SCHEMA_VERSION).toBe(243);
    expect([...UPDATE_SAFE_MIGRATIONS]).toEqual([191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243]);
  });

  test("a settled database reaches this build through update-safe migrations alone, or is refused", () => {
    expect(updateSafeSchema(SCHEMA_VERSION)).toBe(true);
    expect(updateSafeSchema(219)).toBe(true);
    expect(updateSafeSchema(195)).toBe(true);
    expect(updateSafeSchema(194)).toBe(true);
    expect(updateSafeSchema(193)).toBe(true);
    expect(updateSafeSchema(192)).toBe(true);
    expect(updateSafeSchema(191)).toBe(true);
    expect(updateSafeSchema(190)).toBe(true);
    // Below v190 nothing is carried: update through v0.9.131 first.
    expect(updateSafeSchema(189)).toBe(false);
    expect(updateSafeSchema(107)).toBe(false);
    expect(updateSafeSchema(47)).toBe(false);

    for (const version of [null, -190, -191, -192, -194, 0, SCHEMA_VERSION + 1, 1.5]) {
      expect(updateSafeSchema(version)).toBe(false);
    }
  });

  test("a v190 database is backed up for toolroll update, and its rehearsal keeps every row and the ledger chain", async () => {
    const dir = scratch();
    const file = join(dir, "orders.db");
    seedPopulated(file, dir);

    // Roll back v191..v194 tables and stamp schema_version = 190 (v195's and v196's CHECKs are already wide; their steps leave them).
    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE IF EXISTS chat_attachment; DROP TABLE IF EXISTS companion_upload; DROP TABLE IF EXISTS phone_approval_policy; DROP TABLE IF EXISTS companion_push_token;");
    raw.exec("UPDATE schema_version SET version = 190");
    raw.close();

    // Default strict mode refuses non-current schema; updateSafeSchema admits 190..194.
    await expect(verifiedDatabaseBackup(file, join(dir, "strict.backup.db"), GATE)).rejects.toThrow(
      /separate verified migration procedure/,
    );
    const backup = join(dir, "v190.backup.db");
    expect(await verifiedDatabaseBackup(file, backup, GATE, undefined, undefined, updateSafeSchema)).toMatch(/^[a-f0-9]{64}$/);

    // Original and backup remain at 190 before rehearsal.
    const copy = new DatabaseSync(backup, { readOnly: true });
    expect(readSchemaVersion(copy)).toEqual({ ok: true, version: 190 });
    const beforeHistory = historySnapshot(copy);
    copy.close();

    // Rehearsal migrates a copy to the current schema and confirms history/chain conservation.
    const rehearsal = join(dir, "rehearsal.db");
    copyFileSync(backup, rehearsal);
    const migrated = openStore(rehearsal);
    try {
      expect(readSchemaVersion(migrated.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(migrated.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(migrated.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(verifyLedgerChain(migrated.handle)).toMatchObject({ ok: true });
      expect(changedHistory(migrated.handle as unknown as DatabaseSync, beforeHistory)).toEqual([]);
    } finally {
      migrated.close();
    }
  });

  test.each([189, 107, 47])("a v%s database (< 190) is refused in words that instruct updating through v0.9.131 first", async version => {
    const dir = scratch();
    const file = join(dir, `v${version}.db`);
    seedPopulated(file, dir);
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE schema_version SET version = ?").run(version);
    raw.close();

    await expect(
      verifiedDatabaseBackup(file, join(dir, "older.backup.db"), GATE, undefined, undefined, updateSafeSchema),
    ).rejects.toThrow(/older than v190 \(Toolroll 0\.9\.131\): update through v0\.9\.131 first/);
  });
});
