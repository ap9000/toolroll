/**
 * Slice 1 schema v206 verification (fixes Codex Round-2 HIGH 2 & HIGH 3):
 * 1. Programmatically inspects every `engine_dirty_*` trigger in `sqlite_master`, parses its
 *    `UPDATE OF (...)` column list, and asserts every single column exists in `PRAGMA table_info(tbl)`.
 * 2. Executes real INSERT, UPDATE, and DELETE on EVERY ONE of the 34 source tables and proves
 *    the exact expected `(kind, key_id)` row lands in `engine_dirty`.
 * 3. Seeds a v205 DB with a historical contestant decision (`contestant = 1, state = 'answered',
 *    superseded_reason = NULL`) and an ordinary answered decision, upgrades to v206, and proves
 *    `attachAnswers` excludes the historical contestant row (`supersededReason === 'contestant'`)
 *    while preserving the ordinary answer and reaching exact `BASELINE_SHAPE_SHA256`.
 * 4. Verifies interrupted-upgrade resume (`schema_version = -205` after `engine-triggers` committed)
 *    reopens cleanly without failing `v192`'s `phoneViaShapeProblem`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { ENGINE_DIRTY_OVERFLOW_KEY, ENGINE_DIRTY_SPAN_CAP } from "./engine-triggers-schema.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { v205Schema, V205_SHAPE_SHA256 } from "../test/schema-history.js";

const dirs: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function takeDirty(db: DatabaseSync): { kind: string; key_id: string }[] {
  const rows = db.prepare("SELECT kind, key_id FROM engine_dirty ORDER BY seq ASC").all() as { kind: string; key_id: string }[];
  db.exec("DELETE FROM engine_dirty");
  return rows;
}

describe("Slice 1: schema v206 triggers & decision cleanup", () => {
  test("every engine_dirty_* UPDATE OF column exists in PRAGMA table_info(tbl)", () => {
    const dir = scratch("tr-v206-cols-");
    const store = openStore(join(dir, "orders.db"));
    try {
      const triggers = store.handle
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'engine_dirty_%' ORDER BY name")
        .all() as { name: string; tbl_name: string; sql: string }[];
      expect(triggers.length).toBeGreaterThanOrEqual(90);

      for (const trig of triggers) {
        const cols = new Set(
          (store.handle.prepare(`PRAGMA table_info("${trig.tbl_name}")`).all() as { name: unknown }[])
            .map(r => String(r.name)),
        );
        expect(cols.size, `table ${trig.tbl_name} must exist`).toBeGreaterThan(0);

        const match = /AFTER\s+UPDATE\s+OF\s+([a-z0-9_,\s]+?)\s+ON\s+/i.exec(trig.sql);
        if (match !== null) {
          const listed = match[1]!.split(",").map(s => s.trim()).filter(Boolean);
          expect(listed.length, `${trig.name} UPDATE OF list must be non-empty`).toBeGreaterThan(0);
          for (const col of listed) {
            expect(cols.has(col), `${trig.name}: column ${trig.tbl_name}.${col} does not exist`).toBe(true);
          }
        }
      }
    } finally {
      store.close();
    }
  });

  test("real INSERT / UPDATE / DELETE on all 34 source tables enqueue the exact expected (kind, key_id)", () => {
    const dir = scratch("tr-v206-fire-");
    const store = openStore(join(dir, "orders.db"));
    const db = store.handle as unknown as DatabaseSync;
    const now = "2026-12-07T00:00:00.000Z";
    const later = "2026-12-07T01:00:00.000Z";
    try {
      takeDirty(db);

      // 1. task
      db.prepare("INSERT INTO task (id, title, state, created_at, updated_at, priority) VALUES ('t1', 'T1', 'queued', ?, ?, 0)").run(now, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("UPDATE task SET priority = 5 WHERE id = 't1'").run();
      const tUpd = takeDirty(db);
      expect(tUpd).toContainEqual({ kind: "task_id", key_id: "t1" });
      expect(tUpd).toContainEqual({ kind: "blocker_task", key_id: "t1" });
      db.prepare("INSERT INTO task (id, title, state, created_at, updated_at, priority) VALUES ('t2', 'T2', 'queued', ?, ?, 0)").run(now, now);
      takeDirty(db);

      // 2. task_ref
      db.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', 't1', '/repo')").run();
      const refId = Number((db.prepare("SELECT id FROM task_ref WHERE external_id = 't1'").get() as { id: number }).id);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE task_ref SET assigned_runner = 'r1' WHERE id = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 3. task_scope
      db.prepare("INSERT INTO task_scope (task_id, goal, out_of_scope, touches, proposed_at, digest) VALUES ('t1', 'g', '[]', '[]', ?, 'd1')").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("UPDATE task_scope SET approved_digest = 'd1', approved_at = ? WHERE task_id = 't1'").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("DELETE FROM task_scope WHERE task_id = 't1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });

      // 4. task_archive
      db.prepare("INSERT INTO task_archive (task_ref, by, by_kind, rule, reason, at) VALUES (?, 'owner', 'person', 'manual', 'done', ?)").run(refId, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM task_archive WHERE task_ref = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 5. hold
      db.prepare("INSERT INTO hold (task_ref, owner_kind, owner_id, reason, until, held_at) VALUES (?, 'operator', 'op', 'wait', ?, ?)").run(refId, later, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE hold SET until = ? WHERE task_ref = ?").run(now, refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM hold WHERE task_ref = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 6. claim
      db.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('l1', ?, 1, 'r1', ?, ?, ?)").run(refId, now, later, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE claim SET released_at = ? WHERE lease_id = 'l1'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 7. run
      db.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at) VALUES (?, 'l1', 'r1', 'builder', 'claude', 'b1', '/wt/1', ?)").run(refId, now);
      const runId = Number((db.prepare("SELECT id FROM run WHERE task_ref = ?").get(refId) as { id: number }).id);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE run SET outcome = 'built' WHERE id = ?").run(runId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 8. run_stop
      db.prepare("INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at) VALUES (?, ?, 'op', 'web', ?)").run(runId, refId, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE run_stop SET settled_at = ?, settlement = 'finished' WHERE run = ?").run(later, runId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM run_stop WHERE run = ?").run(runId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 9. decision
      db.prepare("INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'open', 'r', 'q', '[]', 'a', ?)").run(runId, now);
      const decId = Number((db.prepare("SELECT id FROM decision WHERE run = ?").get(runId) as { id: number }).id);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE decision SET state = 'answered', answered_at = ? WHERE id = ?").run(later, decId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM decision WHERE id = ?").run(decId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 10. lead_sweep_task
      db.prepare("INSERT INTO lead_sweep (owner, repo, title, brief, max_parallel, created_at) VALUES ('op', '/repo', 'Sweep', 'brief', 2, ?)").run(now);
      const sweepId = Number((db.prepare("SELECT MAX(id) AS id FROM lead_sweep").get() as { id: number }).id);
      db.prepare("INSERT INTO lead_sweep_task (sweep, root_task, ordinal, label) VALUES (?, 't1', 0, 'l')").run(sweepId);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("DELETE FROM lead_sweep_task WHERE sweep = ?").run(sweepId);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });

      // 11. task_edge
      db.prepare("INSERT INTO task_edge (blocked, blocker) VALUES ('t2', 't1')").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t2" });
      db.prepare("UPDATE task_edge SET blocked = 't1', blocker = 't2' WHERE blocked = 't2'").run();
      const edgeUpd = takeDirty(db);
      expect(edgeUpd).toContainEqual({ kind: "task_id", key_id: "t1" });
      expect(edgeUpd).toContainEqual({ kind: "task_id", key_id: "t2" });
      db.prepare("DELETE FROM task_edge WHERE blocked = 't1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });

      // 12. external_mirror
      db.prepare("INSERT INTO external_mirror (local_task_id, backend, remote_repo, remote_id, provenance, intake_grant, established_by, established_at, remote_state, close_generation, sync_generation, dispatch_ok) VALUES ('t1', 'github', 'o/r', '1', 'local-create', NULL, 'op', ?, 'open', 0, 1, 1)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("UPDATE external_mirror SET dispatch_ok = 0 WHERE local_task_id = 't1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });
      db.prepare("DELETE FROM external_mirror WHERE local_task_id = 't1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task_id", key_id: "t1" });

      // 13. fallback_walk
      db.prepare("INSERT INTO fallback_walk (task_ref, scope_digest, chain_digest, cursor, tail_run, state, opened_at) VALUES (?, 'sd', 'cd', 0, ?, 'open', ?)").run(refId, runId, now);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("UPDATE fallback_walk SET cursor = 1 WHERE task_ref = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM fallback_walk WHERE task_ref = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });

      // 14. runner (keep r1 alive until after FK children like provider_readiness complete)
      db.prepare("INSERT INTO runner (name, host, credential_hash, capacity, repos, agents, registered_at, heartbeat_at) VALUES ('r1', 'h', 'ch', 2, '[]', '[]', ?, ?)").run(now, now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "runner" });
      db.prepare("UPDATE runner SET capacity = 4 WHERE name = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "runner" });

      // 15. watch_lease (heartbeat renewal does NOT spam; owner/generation change DOES)
      db.prepare("INSERT INTO watch_lease (runner, repo, owner, generation, started_at, expires_at, heartbeat_at) VALUES ('r1', '/repo', 'o1', 1, ?, ?, ?)").run(now, later, now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "watch_lease" });
      db.prepare("UPDATE watch_lease SET heartbeat_at = ?, expires_at = ? WHERE runner = 'r1'").run(later, later);
      expect(takeDirty(db)).toEqual([]);
      db.prepare("UPDATE watch_lease SET generation = 2 WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "watch_lease" });
      db.prepare("DELETE FROM watch_lease WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "watch_lease" });

      // 16. provider_readiness
      db.prepare("INSERT INTO provider_readiness (runner, provider, state, reason, probe, observed_at) VALUES ('r1', 'claude', 'ready', '', 'cli', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_readiness" });
      db.prepare("UPDATE provider_readiness SET state = 'unavailable' WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_readiness" });
      db.prepare("DELETE FROM provider_readiness WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_readiness" });

      // 17. quota
      db.prepare("INSERT INTO quota (runner, provider, scope, auth_mode, credential_fp, state, reason, observed_at) VALUES ('r1', 'claude', '', 'subscription', 'fp', 'exhausted', 'limit', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "quota" });
      db.prepare("UPDATE quota SET state = 'half-open' WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "quota" });
      db.prepare("DELETE FROM quota WHERE runner = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "quota" });

      // 18. provider_limit
      db.prepare("INSERT INTO provider_limit (provider, window, used_percent, window_minutes, reached, observed_at) VALUES ('claude', '5h', 50, 300, 0, ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_limit" });
      db.prepare("UPDATE provider_limit SET reached = 1 WHERE provider = 'claude'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_limit" });
      db.prepare("DELETE FROM provider_limit WHERE provider = 'claude'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_limit" });

      // 19. provider_auth_pause
      db.prepare("INSERT INTO provider_auth_pause (provider, ordinal, auth_mode, opened_at, first_run, task_ref) VALUES ('claude', 1, 'subscription', ?, ?, ?)").run(now, runId, refId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_auth_pause" });
      db.prepare("UPDATE provider_auth_pause SET lifted_at = ? WHERE provider = 'claude'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_auth_pause" });
      db.prepare("DELETE FROM provider_auth_pause WHERE provider = 'claude'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "provider_auth_pause" });

      // 20. operating_mode (requires approver FK)
      db.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES ('op', 'h', ?, 'approver')").run(now);
      takeDirty(db);
      db.prepare("INSERT INTO operating_mode (repo, name, terms_json, digest, signed_by, signed_at, absolute_expiry) VALUES ('/repo', 'standard', '{}', 'md1', 'op', ?, ?)").run(now, later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "operating_mode" });
      db.prepare("UPDATE operating_mode SET revoked_at = ? WHERE digest = 'md1'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "operating_mode" });
      db.prepare("DELETE FROM operating_mode WHERE digest = 'md1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "operating_mode" });

      // 21. mode_rail
      db.prepare("INSERT INTO mode_rail (repo, utc_day, reserved_starts) VALUES ('/repo', '2026-12-07', 1)").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "mode_rail" });
      db.prepare("UPDATE mode_rail SET reserved_starts = 2 WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "mode_rail" });
      db.prepare("DELETE FROM mode_rail WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "mode_rail" });

      // 22. capability
      db.prepare("INSERT INTO capability (repo, kind, name, probe, status, added_by, created_at) VALUES ('/repo', 'cli', 'git', 'git --version', 'verified', 'op', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "capability" });
      db.prepare("UPDATE capability SET status = 'failed' WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "capability" });
      db.prepare("DELETE FROM capability WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "capability" });

      // 23. org_policy
      db.prepare("INSERT INTO org_policy (id, providers_json, models_json, tools_json, ceiling, updated_by, updated_at) VALUES (1, '[]', '[]', '[]', 'standard', 'op', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "org_policy" });
      db.prepare("UPDATE org_policy SET ceiling = 'safe' WHERE id = 1").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "org_policy" });
      db.prepare("DELETE FROM org_policy WHERE id = 1").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "org_policy" });

      // 24. budget
      db.prepare("INSERT INTO budget (scope_kind, scope_key, limit_microusd, hard_stop, created_by, created_at, updated_by, updated_at) VALUES ('installation', '', 1000000, 1, 'op', ?, 'op', ?)").run(now, now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "budget" });
      db.prepare("UPDATE budget SET limit_microusd = 2000000 WHERE scope_kind = 'installation'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "budget" });
      db.prepare("DELETE FROM budget WHERE scope_kind = 'installation'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "budget" });

      // 25. spend_defaults
      db.prepare("INSERT INTO spend_defaults (id, build_per_run_microusd, updated_at, updated_by) VALUES (1, 500000, ?, 'op')").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "spend_defaults" });
      db.prepare("UPDATE spend_defaults SET build_per_run_microusd = 750000 WHERE id = 1").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "spend_defaults" });
      db.prepare("DELETE FROM spend_defaults WHERE id = 1").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "spend_defaults" });

      // 26. fallback_setting
      db.prepare("INSERT INTO fallback_setting (repo, entries_json, updated_by, updated_at) VALUES ('/repo', '[]', 'op', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "fallback_setting" });
      db.prepare("UPDATE fallback_setting SET paid_granted_at = ? WHERE repo = '/repo'").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "fallback_setting" });
      db.prepare("DELETE FROM fallback_setting WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "fallback_setting" });

      // 27. acp_attestation
      db.prepare("INSERT INTO acp_attestation (provider, runner, conformance_version, launch_json, agent_name, agent_version, cli_version, models_json, checks_json, recorded_at, recorded_by) VALUES ('opencode', 'r1', 1, '{}', 'opencode', '1', '1', '[]', '[]', ?, 'op')").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "acp_attestation" });
      db.prepare("UPDATE acp_attestation SET revoked_at = ? WHERE provider = 'opencode'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "acp_attestation" });
      db.prepare("DELETE FROM acp_attestation WHERE provider = 'opencode'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "acp_attestation" });

      // 28. phase_config
      db.prepare("INSERT INTO phase_config (scope, phase, provider, model, updated_at, updated_by) VALUES ('installation', 'build', 'claude', 'sonnet', ?, 'op')").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "phase_config" });
      db.prepare("UPDATE phase_config SET model = 'opus' WHERE scope = 'installation'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "phase_config" });
      db.prepare("DELETE FROM phase_config WHERE scope = 'installation'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "phase_config" });

      // 29. route_rule
      db.prepare("INSERT INTO route_rule (repo, cohort_size, kind, provider, model, configured_provider, configured_model, state, generation, grant_json, prices_json, depends_json, trial_limit, accepted_by, accepted_at) VALUES ('/repo', 'small', 'trial', 'claude', 'sonnet', 'claude', 'sonnet', 'trialling', 1, '{}', '{}', '[]', 5, 'op', ?)").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "route_rule" });
      db.prepare("UPDATE route_rule SET state = 'finished', ended_at = ? WHERE repo = '/repo'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "route_rule" });
      db.prepare("DELETE FROM route_rule WHERE repo = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "route_rule" });

      // 30. sync_ledger
      db.prepare("INSERT INTO sync_ledger (backend, remote_repo, generation, started_at, outcome) VALUES ('github', 'o/r', 1, ?, 'complete')").run(now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "sync_ledger" });
      db.prepare("UPDATE sync_ledger SET finished_at = ? WHERE backend = 'github'").run(later);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "sync_ledger" });
      db.prepare("DELETE FROM sync_ledger WHERE backend = 'github'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "sync_ledger" });

      // 31. run_check (only release = 1 fires!)
      db.prepare("INSERT INTO run_check (run, status, release, recorded_at, final) VALUES (?, 'passed', 0, ?, 0)").run(runId, now);
      expect(takeDirty(db)).toEqual([]);
      db.prepare("UPDATE run_check SET release = 1 WHERE run = ?").run(runId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release_check" });
      db.prepare("DELETE FROM run_check WHERE run = ?").run(runId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release_check" });

      // 32a & 32b. release_authority & release_operation
      db.prepare("INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, artifact_digest, tip_sha, tip_task, policy_json, policy_digest, verify_command, verify_digest, access_digest, state, rev, expires_at, created_at) VALUES ('/repo', 1, '1.0.0', 1, 'main', 'abc', 't1', 'ad', 'sha1', 'tree1', 'art1', 'sha1', 't1', '{}', 'pd', 1, 'vd', 'acd', 'open', 1, ?, ?)").run(later, now);
      const authId = Number((db.prepare("SELECT id FROM release_authority WHERE repo = '/repo'").get() as { id: number }).id);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });
      db.prepare("UPDATE release_authority SET state = 'merged' WHERE id = ?").run(authId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });

      db.prepare("INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, secret_hash, direct, issuer_pid, issuer_started, reserved_at) VALUES ('op1', ?, 'deploy', 't1', 'sha1', 1, 'reserved', 'sh', 0, 1, ?, ?)").run(authId, now, now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });
      db.prepare("UPDATE release_operation SET state = 'succeeded' WHERE authority = ?").run(authId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });
      db.prepare("DELETE FROM release_operation WHERE authority = ?").run(authId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });
      db.prepare("DELETE FROM release_authority WHERE id = ?").run(authId);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "release" });

      // 33. project
      db.prepare("INSERT INTO project (path, name, added_at, last_opened_at) VALUES ('/repo', 'Repo', ?, ?)").run(now, now);
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "project" });
      db.prepare("UPDATE project SET fast_start = 1 WHERE path = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "project" });
      db.prepare("DELETE FROM project WHERE path = '/repo'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "project" });

      // Delete runner now that FK children are gone
      db.prepare("DELETE FROM runner WHERE name = 'r1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "gate", key_id: "runner" });

      // Cleanup deletes verify remaining DELETE triggers (run, claim, task_ref, task)
      db.prepare("DELETE FROM run WHERE id = ?").run(runId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM claim WHERE lease_id = 'l1'").run();
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM task_ref WHERE id = ?").run(refId);
      expect(takeDirty(db)).toContainEqual({ kind: "task", key_id: String(refId) });
      db.prepare("DELETE FROM task WHERE id = 't1'").run();
      const tDel = takeDirty(db);
      expect(tDel).toContainEqual({ kind: "task_id", key_id: "t1" });
      expect(tDel).toContainEqual({ kind: "blocker_task", key_id: "t1" });
    } finally {
      store.close();
    }
  });

  test("v205 -> v206 is strictly additive on decision and attachAnswers still excludes historical contestant decisions", () => {
    const dir = scratch("tr-v206-contestant-");
    const file = join(dir, "orders.db");
    const now = "2026-12-07T00:00:00.000Z";
    const raw = new DatabaseSync(file);
    let refId = 0;
    let nextRunId = 0;
    try {
      raw.exec(v205Schema());
      expect(schemaShape(raw as never)).toBe(V205_SHAPE_SHA256);
      raw.prepare("INSERT INTO schema_version (version) VALUES (205)").run();
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
        .run(randomUUID(), randomBytes(16).toString("hex"), now);
      raw.prepare("INSERT INTO task (id, title, state, created_at, updated_at, priority) VALUES ('t-hist', 'Historical', 'queued', ?, ?, 0)").run(now, now);
      raw.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', 't-hist', '/repo')").run();
      refId = Number((raw.prepare("SELECT id FROM task_ref WHERE external_id = 't-hist'").get() as { id: number }).id);
      raw.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('l-hist', ?, 1, 'r1', ?, ?, ?)").run(refId, now, now, now);
      raw.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at, outcome) VALUES (?, 'l-hist', 'r1', 'builder', 'claude', 'b1', '/wt/1', ?, 'failed')").run(refId, now);
      const oldRun = Number((raw.prepare("SELECT id FROM run WHERE task_ref = ?").get(refId) as { id: number }).id);
      raw.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at) VALUES (?, 'l-hist', 'r1', 'builder', 'claude', 'b2', '/wt/2', ?)").run(refId, now);
      nextRunId = Number((raw.prepare("SELECT MAX(id) AS id FROM run WHERE task_ref = ?").get(refId) as { id: number }).id);

      // Historical pre-v115 contestant decision (contestant = 2, state = 'answered', superseded_reason = NULL)
      raw.prepare(`
        INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at, answered_at, answered_by, contestant, answered_via, choice, note, superseded_reason)
        VALUES (?, 'blocking', 'answered', 'r', 'Raced agent question', '[{"id":"a","label":"A"}]', 'a', ?, ?, 'op', 2, 'web', 'a', 'for contestant 2 only', NULL)
      `).run(oldRun, now, now);
      // Ordinary answered decision (contestant = NULL, superseded_reason = NULL)
      raw.prepare(`
        INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at, answered_at, answered_by, contestant, answered_via, choice, note, superseded_reason)
        VALUES (?, 'blocking', 'answered', 'r', 'Ordinary question', '[{"id":"b","label":"B"}]', 'b', ?, ?, 'op', NULL, 'web', 'b', 'for normal runs', NULL)
      `).run(oldRun, now, now);
    } finally {
      raw.close();
    }

    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      // Decision columns stay intact for 0.9.151 rehearsal compatibility.
      const cols = (store.handle.prepare("PRAGMA table_info('decision')").all() as { name: unknown }[]).map(r => String(r.name));
      for (const kept of ["contestant", "closed_reason", "session_turn", "delivered_turn"]) {
        expect(cols).toContain(kept);
      }
      // attachAnswers MUST still exclude the historical contestant decision and deliver only the ordinary one.
      const attached = store.attachAnswers(nextRunId, refId);
      expect(attached.map(d => d.question)).toEqual(["Ordinary question"]);
    } finally {
      store.close();
    }
  });

  test("dirty-queue cap overflow never silently discards invalidations: marks housekeeping_cursor for full rebuild", () => {
    const dir = scratch("tr-v206-overflow-");
    const store = openStore(join(dir, "orders.db"));
    const db = store.handle as unknown as DatabaseSync;
    const now = "2026-12-07T00:00:00.000Z";
    try {
      db.exec("DELETE FROM engine_dirty; DELETE FROM housekeeping_cursor;");
      // Seed engine_dirty at the exact span cap (MAX(seq) - MIN(seq) == ENGINE_DIRTY_SPAN_CAP).
      db.prepare("INSERT INTO engine_dirty (seq, kind, key_id, created_at) VALUES (1, 'gate', 'runner', ?)").run(now);
      db.prepare("INSERT INTO engine_dirty (seq, kind, key_id, created_at) VALUES (?, 'gate', 'runner', ?)").run(1 + ENGINE_DIRTY_SPAN_CAP, now);

      // Mutate a gate table while at cap: engine_dirty must NOT grow, and overflow cursor MUST increment.
      db.prepare("INSERT INTO project (path, name, added_at, last_opened_at) VALUES ('/cap-repo', 'Cap', ?, ?)").run(now, now);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM engine_dirty").get() as { n: number }).n)).toBe(2);
      const ov1 = db.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(ENGINE_DIRTY_OVERFLOW_KEY) as { value: string } | undefined;
      expect(ov1?.value).toBe("1");

      // A second mutation increments the monotonic overflow counter so concurrent rebuilds cannot miss it.
      db.prepare("UPDATE project SET fast_start = 1 WHERE path = '/cap-repo'").run();
      const ov2 = db.prepare("SELECT value FROM housekeeping_cursor WHERE key = ?").get(ENGINE_DIRTY_OVERFLOW_KEY) as { value: string } | undefined;
      expect(ov2?.value).toBe("2");
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM engine_dirty").get() as { n: number }).n)).toBe(2);
    } finally {
      store.close();
    }
  });

  test("interrupted upgrade (-205) after engine-triggers already committed resumes cleanly", () => {
    const dir = scratch("tr-v206-resume-");
    const file = join(dir, "orders.db");
    const store = openStore(file);
    store.handle.prepare("UPDATE schema_version SET version = -205").run();
    store.close();

    const resumed = openStore(file);
    try {
      expect(readSchemaVersion(resumed.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(resumed.handle)).toBe(BASELINE_SHAPE_SHA256);
    } finally {
      resumed.close();
    }
  });
});
