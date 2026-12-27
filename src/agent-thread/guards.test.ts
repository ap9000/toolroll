import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import * as g from "./guards.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { OPEN_POLICY } from "../policy.js";
import { addApprover, hashPassword } from "../scope.js";
import { spendItems } from "../spend.js";
import type { DatabaseSync } from "node:sqlite";
import { openStore, type Store } from "../store.js";
import { seedFlexibleTerms, tid } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";
import { cleanTempDirs, insertFakeLaunch, mkTempDir } from "./_test-kit.js";

const NOW = new Date("2026-11-20T12:00:00.000Z"), dirs: string[] = [];
let dir: string, file: string, REPO: string, OTHER: string, store: Store;
beforeEach(() => { dir = mkTempDir(dirs, "so-guards-"); REPO = join(dir, "app"); OTHER = join(dir, "other"); file = join(dir, "orders.db"); store = openStore(file); });
afterEach(() => { store.close(); cleanTempDirs(dirs); });

describe("setting, ceiling matrix, laptop/ship seals, and relay cancel bus", () => {
  test("flexible availability toggles idempotently with ledger and level ceiling checks", () => {
    expect(g.flexibleAvailable(store)).toBe(false); expect(g.flexibleSetting(store)).toEqual({ on: false, by: null, at: null });
    expect(g.setFlexibleSetting(store, true, "alex", NOW)).toEqual({ changed: true }); expect(g.flexibleAvailable(store)).toBe(true);
    expect(g.flexibleSetting(store)).toEqual({ on: true, by: "alex", at: NOW.toISOString() });
    expect(g.setFlexibleSetting(store, true, "alex", NOW)).toEqual({ changed: false });
    expect(g.setFlexibleSetting(store, false, "alex", NOW)).toEqual({ changed: true }); expect(g.flexibleAvailable(store)).toBe(false);
    expect(store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = ? ORDER BY id").all(g.FLEXIBLE_SETTING_ACTION))
      .toEqual([{ outcome: "on", detail: null }, { outcome: "on", detail: "unchanged" }, { outcome: "off", detail: null }]);
    expect(g.threadLevelAllowed({ ceiling: "escalated" }, "claude", "full")).toMatchObject({ ok: true });
    expect(g.threadLevelAllowed({ ceiling: "standard" }, "claude", "full")).toMatchObject({ ok: false, reason: "above-ceiling" });
    expect(g.threadLevelAllowed({ ceiling: "safe" }, "claude", "full")).toMatchObject({ ok: false, reason: "above-ceiling" });
    for (const p of ["codex", "openrouter", "gemini"] as const) expect(g.threadLevelAllowed({ ceiling: "escalated" }, p, "full")).toMatchObject({ ok: false, reason: "level-unavailable" });
    expect(g.threadLevelAllowed({ ceiling: "escalated" }, "claude", "supervised")).toMatchObject({ ok: false, reason: "level-unavailable" });
    const sup = { ...g.FLEXIBLE_PROVEN, claude: { ...g.FLEXIBLE_PROVEN.claude, supervised: { offered: true as const, how: "x" } } };
    expect(g.threadLevelAllowed({ ceiling: "safe" }, "claude", "supervised", sup)).toMatchObject({ ok: false, reason: "above-ceiling" });
    expect(g.threadLevelAllowed({ ceiling: "safe" }, "claude", "supervised", { ...g.FLEXIBLE_PROVEN, claude: { ...g.FLEXIBLE_PROVEN.claude, supervised: { offered: true as const, how: "x", asksBeforeEveryAction: true as const } } })).toMatchObject({ ok: true });
  });

  test("laptop ship predicates, seal checks, merge/adoption guards, and relay cancel bus", () => {
    expect(addApprover(store, "alex", NOW).ok).toBe(true);
    store.handle.prepare("UPDATE approver SET password_set = 0 WHERE name = 'alex'").run();
    expect(g.laptopShipProblem(store, { owner: "alex" })).toContain("isn't in laptop mode");
    declareNewInstallSolo(store, "alex", NOW);
    store.handle.prepare("INSERT INTO local_mode (id, owner, generation, enabled, initialized_at, changed_at) VALUES (1, 'alex', 1, 1, ?, ?)").run(NOW.toISOString(), NOW.toISOString());
    expect(g.laptopShipProblem(store, { owner: "alex", localGeneration: 1 })).toBeNull();
    expect(g.laptopShipProblem(store, { owner: "bob" })).toContain("isn't in laptop mode for you");
    expect(g.laptopShipProblem(store, { owner: "alex", localGeneration: 99 })).toContain("laptop mode changed");
    const flexShip = "a".repeat(32), dcShip = "b".repeat(32), sha = "c".repeat(40), d32 = "d".repeat(32), id = "1".repeat(32), tok32 = "1".repeat(32);
    store.upsertProject("/tmp/repo", "repo", NOW);
    store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, '/tmp/repo', ?, ?, '/tmp/t', 'alex', ?, 'ready')").run(id, sha, `refs/toolroll/threads/${id}/base`, NOW.toISOString());
    const insShip = (sid: string, seq: number, proof: string) => {
      store.handle.prepare("INSERT INTO flexible_ship (id, thread, seq, repo, base_sha, candidate, import_ref, branch, branch_before, terms_json, digest, summary_key, approved_by, approved_generation, proof, approved_at, delegation_id, state, state_at) VALUES (?, ?, ?, '/tmp/repo', ?, ?, ?, ?, NULL, '{}', ?, ?, 'alex', 1, ?, ?, 1, 'approved', ?)").run(sid, id, seq, sha, sha, `refs/toolroll/import/${id}/${seq}`, `toolroll/code-${id}`, d32, d32, proof, NOW.toISOString(), NOW.toISOString());
      store.handle.prepare("UPDATE flexible_ship SET state = 'imported' WHERE id = ?").run(sid);
    };
    insShip(flexShip, 1, "local-owner");
    store.handle.prepare("INSERT INTO flexible_ship_laptop (ship, owner, local_generation, account_generation, consented_at) VALUES (?, 'alex', 1, 1, ?)").run(flexShip, NOW.toISOString());
    expect(g.laptopShipBinding(store, flexShip)).toEqual({ owner: "alex", localGeneration: 1, accountGeneration: 1 });
    expect(g.laptopShipSealAllowed(store, { by: "alex", taskId: `flexible-${flexShip}`, candidate: sha })).toBe(true);
    expect(g.laptopShipSealAllowed(store, { by: "alex", taskId: `flexible-${flexShip}`, candidate: "d".repeat(40) })).toBe(false);
    expect(g.laptopShipSealAllowed(store, { by: "bob", taskId: `flexible-${flexShip}`, candidate: sha })).toBe(false);
    store.handle.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, git_dir) VALUES (?, 'alex', 1, 'test', '/tmp/repo', '/tmp/clone', 'dc/1', ?, 'claude', 'sonnet', ?, ?, '/tmp/git')").run(id, sha, NOW.toISOString(), NOW.toISOString());
    store.handle.prepare("INSERT INTO direct_chat_ship (id, thread_id, seq, repo, mode, base_sha, candidate_sha, branch, terms_json, approved_by, approved_generation, local_generation, proof, state, task_id, created_at, state_at) VALUES (?, ?, 1, '/tmp/repo', 'ship', ?, ?, 'main', '{}', 'alex', 1, 1, 'local-owner', 'imported', ?, ?, ?)").run(dcShip, id, sha, sha, `dc-${dcShip}`, NOW.toISOString(), NOW.toISOString());
    expect(g.directChatShipSealAllowed(store, { by: "alex", taskId: `dc-${dcShip}`, candidate: sha })).toBe(true);
    expect(g.directChatShipSealAllowed(store, { by: "alex", taskId: `dc-${dcShip}`, candidate: null })).toBe(false);
    store.saveApprover("alex", hashPassword("pw-1"), NOW); store.handle.prepare("UPDATE approver SET password_set = 1 WHERE name = 'alex'").run();
    expect(g.laptopShipProblem(store, { owner: "alex" })).toContain("password");
    const ship = "e".repeat(32), c1 = store.createConsoleTask({ title: "v", repo: "/tmp/repo", filedVia: `flexible:${ship}`, filedBy: { name: "alex", kind: "person" } }, NOW); if (!c1.ok) throw new Error(c1.reason);
    insShip(ship, 2, "password-now");
    store.handle.prepare("UPDATE flexible_ship SET state = 'armed', task_id = ?, scope_digest = 'sd-1' WHERE id = ?").run(c1.id, ship);
    store.handle.prepare("UPDATE flexible_ship SET state = 'completed', merge_head = ?, merge_at = ?, check_receipt = 'chk-1' WHERE id = ?").run(sha, NOW.toISOString(), ship);
    store.handle.prepare("UPDATE flexible_ship SET state = 'merging', merge_token = ?, merge_reserved_at = ? WHERE id = ?").run(tok32, NOW.toISOString(), ship);
    expect(g.flexibleMergeRefusal(store, null, "publish-sweep")).toBeNull();
    expect(g.flexibleMergeRefusal(store, c1.id, "publish-sweep")).toBe(g.FLEXIBLE_MERGE_WORDS);
    expect(g.flexibleMergeRefusal(store, c1.id, "pull-request", { ship, token: tok32 }, "start")).toBeNull();
    expect(g.flexibleMergeRefusal(store, c1.id, "pull-request", { ship, token: tok32, anyway: true }, "start")).toBe(g.FLEXIBLE_MERGE_WORDS);
    expect(g.flexibleMergeRefusal(store, c1.id, "pull-request", { ship, token: "wrong" }, "reserve")).toBe(g.FLEXIBLE_MERGE_WORDS);
    expect(g.flexibleCandidateChangeRefusal(store, c1.id, sha, sha)).toBeNull();
    expect(g.flexibleCandidateChangeRefusal(store, c1.id, sha, "0".repeat(40))).toBe(g.FLEXIBLE_CANDIDATE_FIXED);
    const ship2 = "f".repeat(32), c2 = store.createConsoleTask({ title: "v2", repo: "/tmp/repo", filedVia: `flexible:${ship2}`, filedBy: { name: "alex", kind: "person" } }, NOW); if (!c2.ok) throw new Error(c2.reason);
    insShip(ship2, 3, "password-now"); store.handle.prepare("UPDATE flexible_ship SET state = 'armed', task_id = ?, scope_digest = 'sd-1' WHERE id = ?").run(c2.id, ship2);
    expect(g.flexibleAdoption(store, c2.id, sha, "sd-1")).toEqual({ adopt: { importRef: `refs/toolroll/import/${id}/3`, candidate: sha } });
    expect(g.flexibleAdoption(store, c2.id, "0".repeat(40), "sd-1")).toHaveProperty("refuse");
    expect(g.FLEXIBLE_RELAY_UPSTREAMS.claude.origin).toBe("https://api.anthropic.com");
    const heard: g.RelayCancel[] = []; let failures = 0;
    const off1 = g.onRelayCancel(c => heard.push(c), () => {}), off2 = g.onRelayCancel(() => { throw new Error("boom"); }, () => { failures++; });
    try { g.relayCancel({ person: "alex" }); expect(heard).toEqual([{ person: "alex" }]); expect(failures).toBe(1); } finally { off1(); off2(); }
    g.relayCancel({ person: "bob" }); expect(heard).toEqual([{ person: "alex" }]);
  });
});

describe("Flexible project terms, lapse, lowering, delegation, and unreadable rows", () => {
  beforeEach(() => {
    g.setFlexibleSetting(store, true, "alex", NOW); store.saveApprover("alex", "hash-a", NOW); store.saveApprover("robin", "hash-r", NOW);
    store.saveApprover("pat", "hash-p", NOW); expect(store.setAccountProjects("pat", [REPO], "alex", NOW)).toEqual({ ok: true });
    store.saveApprover("lee", "hash-l", NOW); expect(store.setAccountProjects("lee", [OTHER], "alex", NOW)).toEqual({ ok: true });
    store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role, generation) VALUES ('vic', 'hash-v', ?, 'viewer', 1)").run(NOW.toISOString());
  });
  const gen = (name: string) => store.accountOf(name)!.generation;
  const enable = (by: string, choice: g.FlexibleChoice = {}, proof = "password-now") => { const shown = g.proposedFlexibleTerms(store, REPO, by, choice); return shown.ok ? g.enableFlexible(store, { repo: REPO, by, proof, choice, shownDigest: shown.digest, now: NOW }) : shown; };
  const at = (by: string, digest: string, level: g.FlexibleTerms["max"] = "full", freshProof = false) => g.flexibleDelegationAtUse(store, { repo: REPO, starter: { name: by, generation: gen(by) }, digest, level, freshProof });
  const liveRows = () => store.handle.prepare("SELECT id, end_reason, end_detail FROM flexible_terms WHERE repo = ? ORDER BY id").all(REPO).map(r => ({ ...r }));
  const ledger = () => store.handle.prepare("SELECT actor, action, outcome FROM action_ledger WHERE action LIKE 'flexible%' AND action <> ? ORDER BY id").all(g.FLEXIBLE_SETTING_ACTION).map(r => ({ ...r }));

  test("enabling: defaults, standing checks, proofs, exact digest, open network, two-person, ceilings, replace", () => {
    const shown = g.proposedFlexibleTerms(store, REPO, "pat"); if (!shown.ok) throw new Error(shown.message);
    expect(shown.terms).toMatchObject({ version: g.FLEXIBLE_TERMS_VERSION, repo: REPO, signer: "pat", starters: "approvers-with-access", max: "full", passwordFreeUpTo: "full", default: "full", network: g.flexibleNetworkOf(store, REPO) });
    const words = g.flexibleTermsWords(shown.terms).join("\n");
    expect(words).toContain("People who can approve work in this project may start Flexible threads at Full access without a password."); expect(words).toContain(g.FULL_ACCESS_WORDS);
    for (const line of g.OPEN_NETWORK_WORDS) expect(words.includes(line)).toBe(shown.terms.network === "open");
    for (const who of ["lee", "vic", "stranger"]) expect(enable(who)).toMatchObject({ ok: false, reason: "not-an-approver" });
    for (const proof of ["session", "cli-login", "fresh-password", "fresh-sso", "lead-token", "remote-token", "local-owner", ""]) expect(enable("alex", {}, proof)).toMatchObject({ ok: false, reason: "proof-required" });
    expect(g.enableFlexible(store, { repo: REPO, by: "alex", proof: "password-now", shownDigest: "0".repeat(32), now: NOW })).toMatchObject({ ok: false, reason: "terms-changed" });
    const s2 = g.proposedFlexibleTerms(store, REPO, "alex"); if (!s2.ok) throw new Error(s2.message);
    expect(g.enableFlexible(store, { repo: REPO, by: "alex", proof: "password-now", choice: { max: "auto" }, shownDigest: s2.digest, now: NOW })).toMatchObject({ ok: false, reason: "terms-changed" });
    const s3 = g.proposedFlexibleTerms(store, REPO, "alex"); if (!s3.ok) throw new Error(s3.message);
    store.saveApprover("alex", "hash-a2", NOW);
    expect(g.enableFlexible(store, { repo: REPO, by: "alex", proof: "password-now", shownDigest: s3.digest, now: NOW })).toMatchObject({ ok: false, reason: "terms-changed" });
    expect(liveRows()).toEqual([]); expect(ledger()).toEqual([]);
    expect(enable("pat").ok).toBe(true); expect(store.revokeAccount("pat", "alex", NOW).ok).toBe(true); expect(enable("pat")).toMatchObject({ ok: false, reason: "not-an-approver" });
    const openShown = g.proposedFlexibleTerms(store, REPO, "alex"); if (!openShown.ok) throw new Error(openShown.message);
    expect(openShown.terms.network).toBe("open"); for (const line of g.OPEN_NETWORK_WORDS) expect(g.flexibleTermsWords(openShown.terms).join("\n")).toContain(line);
    expect(enable("alex", {}, "sso-now").ok).toBe(true);
    store.setApprovalRules(REPO, { notRequester: true, protectProject: false, protectedPaths: [] }, "alex", NOW); expect(enable("alex")).toMatchObject({ ok: false, reason: "two-person" });
    store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", NOW); expect(enable("alex")).toMatchObject({ ok: false, reason: "two-person" });
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["infra"] }, "alex", NOW);
    store.setOrgPolicy({ ...OPEN_POLICY, ceiling: "standard" }, "alex", NOW);
    expect(enable("alex", { max: "full" })).toMatchObject({ ok: false, reason: "above-ceiling" }); expect(enable("alex", { max: "auto", default: "full" })).toMatchObject({ ok: false, reason: "invalid-choice" });
    store.setOrgPolicy({ ...OPEN_POLICY, ceiling: "safe" }, "alex", NOW); expect(enable("alex")).toMatchObject({ ok: true, terms: { max: "supervised", default: "supervised" } });
    expect(enable("alex", {}, "sso-now").ok).toBe(true); expect(liveRows().map(r => r["end_reason"])).toContain("replaced");
  });

  test.each([
    ["signer-revoked", () => { store.revokeAccount("pat", "alex", NOW); }], ["signer-changed (password)", () => { store.saveApprover("pat", "hash-p2", NOW); }],
    ["signer-changed (access)", () => { store.setAccountProjects("pat", [OTHER], "alex", NOW); }],
    ["two-person", () => { store.setApprovalRules(REPO, { notRequester: true, protectProject: false, protectedPaths: [] }, "alex", NOW); }],
    ["ceiling-lowered", () => { store.setOrgPolicy({ ...OPEN_POLICY, ceiling: "standard" }, "alex", NOW); }],
  ])("lapse on %s", (reasonName, change) => {
    const done = enable("pat"); if (!done.ok) throw new Error(done.message);
    expect(at("alex", done.digest).ok).toBe(true); change();
    expect(liveRows()).toEqual([{ id: 1, end_reason: "lapsed", end_detail: expect.any(String) }]);
    expect(g.flexibleStanding(store, REPO)).toEqual({ state: "secure" }); expect(at("alex", done.digest)).toMatchObject({ ok: false, reason: "not-flexible" });
    store.handle.prepare("DELETE FROM flexible_terms").run();
    store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, 'pat', ?, 'password-now', 'pat', ?)").run(REPO, g.flexibleTermsJson(done.terms), done.digest, g.flexibleTermsJson(done.terms), done.digest, NOW.toISOString(), NOW.toISOString());
    expect(g.flexibleStanding(store, REPO)).toMatchObject({ state: "lapsed", reason: reasonName.split(" ")[0] }); expect(at("alex", done.digest)).toMatchObject({ ok: false, reason: "terms-lapsed" });
  });

  test("a standing approval that promised the old limits ends once on its next use", () => {
    const { digest } = seedFlexibleTerms(store, REPO, "alex", NOW, { version: 1, network: "confined" });
    const take = () => g.flexibleDelegationAtUse(store, { repo: REPO, starter: { name: "alex", generation: gen("alex") }, digest, level: "full", freshProof: true, now: NOW });
    if (process.platform === "win32") expect(take().ok).toBe(true);
    else {
      // The same answer every time, until someone approves again.
      const again = { ok: false, reason: "terms-lapsed", message: "Toolroll no longer limits what threads can reach. Approve them again." };
      expect(take()).toEqual(again);
      expect(liveRows()).toEqual([{ id: 1, end_reason: "lapsed", end_detail: "network-changed" }]);
      expect(take()).toEqual(again);
      expect(enable("alex").ok).toBe(true);
      expect(take()).toMatchObject({ ok: false, reason: "terms-changed" });
    }
  });

  test("unrelated changes keep terms live; lowering, turning off, transaction lock, delegation, and unreadable rows", () => {
    const done = enable("alex"); if (!done.ok) throw new Error(done.message);
    store.setApprovalRules(OTHER, { notRequester: true, protectProject: false, protectedPaths: [] }, "alex", NOW);
    store.setProjectNetwork(OTHER, { mode: "open", hosts: [], loopback: "proxy-only" }, "alex", NOW);
    store.saveApprover("lee", "hash-l2", NOW); store.setOrgPolicy({ ...OPEN_POLICY, providers: ["claude"] }, "alex", NOW);
    expect(g.flexibleStanding(store, REPO)).toMatchObject({ state: "on", digest: done.digest });
    expect(g.lowerFlexible(store, { repo: REPO, by: "vic", max: "auto", now: NOW })).toMatchObject({ ok: false, reason: "not-an-approver" });
    expect(g.lowerFlexible(store, { repo: REPO, by: "lee", max: "auto", now: NOW })).toMatchObject({ ok: false, reason: "not-an-approver" });
    const lowered = g.lowerFlexible(store, { repo: REPO, by: "pat", max: "auto", now: NOW }); if (!lowered.ok) throw new Error(lowered.message);
    expect(lowered).toMatchObject({ changed: true, terms: { max: "auto", passwordFreeUpTo: "auto", default: "auto", signer: "alex" } });
    expect(at("pat", done.digest, "auto")).toMatchObject({ ok: false, reason: "terms-changed" }); expect(at("pat", lowered.digest, "auto").ok).toBe(true);
    expect(at("pat", lowered.digest, "full")).toMatchObject({ ok: false, reason: "above-max" });
    expect(g.lowerFlexible(store, { repo: REPO, by: "pat", max: "full", now: NOW })).toMatchObject({ ok: false, reason: "not-lower" });
    expect(g.lowerFlexible(store, { repo: REPO, by: "pat", max: "auto", now: NOW })).toMatchObject({ ok: true, changed: false, digest: lowered.digest });
    let inside = false; const orig = store.handle.prepare.bind(store.handle), spy = vi.spyOn(store.handle, "prepare").mockImplementation(sql => { if (String(sql).includes("FROM flexible_terms")) inside = (store.handle as DatabaseSync).isTransaction; return orig(sql); });
    at("pat", lowered.digest); spy.mockRestore(); expect(inside).toBe(true);
    expect(g.turnFlexibleOff(store, { repo: REPO, by: "vic", now: NOW })).toMatchObject({ ok: false, reason: "not-an-approver" });
    expect(g.turnFlexibleOff(store, { repo: REPO, by: "pat", now: NOW })).toEqual({ ok: true, changed: true });
    expect(at("alex", lowered.digest)).toMatchObject({ ok: false, reason: "not-flexible" }); expect(g.lowerFlexible(store, { repo: REPO, by: "pat", max: "auto", now: NOW })).toMatchObject({ ok: false, reason: "not-flexible" });
    const { digest } = seedFlexibleTerms(store, REPO, "alex", NOW, { starters: "signer", passwordFreeUpTo: "auto", max: "full", default: "auto" });
    expect(at("alex", digest, "auto").ok).toBe(true); expect(at("alex", digest, "full")).toMatchObject({ ok: false, reason: "proof-required" });
    expect(at("alex", digest, "full", true).ok).toBe(true); expect(at("pat", digest, "supervised")).toMatchObject({ ok: false, reason: "not-a-starter" });
  });

  test("unreadable stored terms allow nothing and can be turned off and replaced", () => {
    const good: g.FlexibleTerms = { version: 1, repo: REPO, signer: "alex", signerGeneration: gen("alex"), starters: "approvers-with-access", passwordFreeUpTo: "full", max: "full", default: "full", network: g.flexibleNetworkOf(store, REPO), caps: { liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null } };
    const j = g.flexibleTermsJson(good), d = g.flexibleDigestOf(good), narrow = { ...good, max: "auto" as const, passwordFreeUpTo: "auto" as const, default: "auto" as const };
    const reshape = (fn: (o: Record<string, unknown>) => void): [string, string, string, string, string] => { const o = JSON.parse(j) as Record<string, unknown>; fn(o); const s = JSON.stringify(o), hd = g.flexibleDigestOf(JSON.parse(s) as g.FlexibleTerms); return [s, hd, s, hd, "alex"]; };
    for (const [terms, dg, signed, sdg, by] of [["{oops", d, j, d, "alex"], reshape(o => { o["max"] = "yolo"; }), reshape(o => { o["extra"] = true; }), reshape(o => { delete o["network"]; }), reshape(o => { o["version"] = 99; }), [JSON.stringify(good, null, 1), d, j, d, "alex"], [j, "0".repeat(32), j, d, "alex"], [j, d, j, "0".repeat(32), "alex"], [j, d, g.flexibleTermsJson(narrow), g.flexibleDigestOf(narrow), "alex"], [j, d, j, d, "pat"], [g.flexibleTermsJson({ ...good, repo: OTHER }), g.flexibleDigestOf({ ...good, repo: OTHER }), j, d, "alex"]] as [string, string, string, string, string][]) {
      store.handle.prepare("DELETE FROM flexible_terms").run();
      store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'password-now', 'alex', ?)").run(REPO, terms, dg, signed, sdg, by, NOW.toISOString(), NOW.toISOString());
      expect(g.flexibleStanding(store, REPO).state).toBe("unreadable"); expect(at("alex", d, "supervised")).toMatchObject({ ok: false, reason: "terms-unreadable" });
      expect(g.lowerFlexible(store, { repo: REPO, by: "alex", max: "supervised", now: NOW })).toMatchObject({ ok: false, reason: "terms-unreadable" });
      expect(g.turnFlexibleOff(store, { repo: REPO, by: "pat", now: NOW })).toEqual({ ok: true, changed: true }); expect(enable("alex").ok).toBe(true);
    }
  });
});

describe("Flexible turns (admission, caps, spend, life, runtime triggers, race)", () => {
  const T_NOW = new Date("2026-11-14T10:00:00.000Z"), LATER = new Date("2026-11-14T23:30:00.000Z"), TOMORROW = new Date("2026-11-15T00:00:01.000Z"), MIDNIGHT = "2026-11-15T00:00:00.000Z";
  const T1 = tid(1), T2 = tid(2), T3 = tid(3), T4 = tid(4), digests: Record<string, string> = {};
  let n = 0;
  const gen = (who: string) => store.accountOf(who)!.generation;
  const plant = (repo: string, caps: Partial<g.FlexibleCaps> = {}) => {
    store.handle.prepare("DELETE FROM flexible_terms WHERE repo = ?").run(repo);
    const terms: g.FlexibleTerms = { version: g.FLEXIBLE_TERMS_VERSION, repo, signer: "alex", signerGeneration: gen("alex"), starters: "approvers-with-access", passwordFreeUpTo: "full", max: "full", default: "full", network: g.flexibleNetworkOf(store, repo), caps: { liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null, ...caps } };
    const d = g.flexibleDigestOf(terms);
    store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, 'alex', ?, 'password-now', 'alex', ?)").run(repo, g.flexibleTermsJson(terms), d, g.flexibleTermsJson(terms), d, T_NOW.toISOString(), T_NOW.toISOString());
    digests[repo] = d; return d;
  };
  const thread = (id: string, by = "pat", repo = REPO) => store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready')").run(id, repo, "a".repeat(40), `refs/toolroll/threads/${id}/base`, `/state/threads/${id}`, by, T_NOW.toISOString());
  const admit = (over: Partial<g.FlexibleTurnRequest> = {}) => { const who = over.starter?.name ?? "pat", r = String(store.handle.prepare("SELECT repo FROM flexible_thread WHERE id = ?").get(over.thread ?? T1)?.["repo"] ?? REPO); return g.admitFlexibleTurn(store, { thread: T1, starter: { name: who, generation: gen(who) }, digest: digests[r]!, level: "full", freshProof: false, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: `m-${++n}`, holder: "h1", clock: () => T_NOW, ...over }); };
  const admitted = (over: Partial<g.FlexibleTurnRequest> = {}) => { const m = admit(over); if (!m.ok) throw new Error(`${m.reason}: ${m.message}`); return m.turn; };
  const turn = (over: Partial<g.FlexibleTurnRequest> = {}, usage: g.FlexibleUsage | null = { tokensIn: 10, tokensOut: 5, costUsd: null }, outcome: "finished" | "unknown" = "finished") => {
    const id = admitted(over), holder = over.holder ?? "h1", clock = over.clock ?? (() => T_NOW);
    expect(g.beginFlexibleTurn(store, { turn: id, holder, clock })).toMatchObject({ ok: true });
    expect(g.finishFlexibleTurn(store, { turn: id, holder, outcome, usage, clock })).toMatchObject({ ok: true }); return id;
  };
  const statusOf = (id: string) => g.flexibleTurn(store, id)!.status;

  beforeEach(() => {
    g.setFlexibleSetting(store, true, "alex", T_NOW); store.saveApprover("alex", "hash-a", T_NOW);
    store.saveApprover("pat", "hash-p", T_NOW); expect(store.setAccountProjects("pat", [REPO, OTHER], "alex", T_NOW)).toEqual({ ok: true });
    store.saveApprover("lee", "hash-l", T_NOW); expect(store.setAccountProjects("lee", [REPO], "alex", T_NOW)).toEqual({ ok: true });
    plant(REPO); thread(T1);
  });

  test("admission: replay, single active turn, ownership/terms/level barriers, lowering, and 30 turns", () => {
    const first = admit({ requestKey: "msg-1" }); expect(first).toEqual({ ok: true, turn: expect.stringMatching(/^[0-9a-f]{32}$/), seq: 1, replayed: false }); if (!first.ok) return;
    expect(g.flexibleTurn(store, first.turn)).toMatchObject({ thread: T1, seq: 1, repo: REPO, owner: "pat", ownerGeneration: gen("pat"), termsDigest: digests[REPO], level: "full", provider: "claude", billing: "subscription", requestKey: "msg-1", holder: "h1", status: "admitted", utcDay: "2026-11-14", costBasis: null });
    expect(admit({ requestKey: "msg-1" })).toEqual({ ok: true, turn: first.turn, seq: 1, replayed: true });
    expect(admit({ requestKey: "msg-2" })).toMatchObject({ ok: false, reason: "turn-in-progress" });
    expect(g.beginFlexibleTurn(store, { turn: first.turn, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(admit({ requestKey: "msg-1" })).toMatchObject({ ok: false, reason: "already-sent" });
    expect(g.finishFlexibleTurn(store, { turn: first.turn, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true });
    for (const [over, reason] of [[{ starter: { name: "lee", generation: gen("lee") } }, "not-owner"], [{ thread: T2 }, "thread-unknown"], [{ digest: "0".repeat(32) }, "terms-changed"], [{ starter: { name: "pat", generation: gen("pat") - 1 } }, "stale-generation"], [{ requestKey: "../x" }, "invalid-request"], [{ level: "supervised" as const }, "level-unavailable"], [{ provider: "codex" as const }, "level-unavailable"]] as const) expect(admit(over)).toMatchObject({ ok: false, reason });
    store.handle.prepare("UPDATE flexible_thread SET live_pid = ?, live_since = ? WHERE id = ?").run(fakePid(1), T_NOW.toISOString(), T1);
    insertFakeLaunch(store, { id: "e".repeat(32), thread: T1, pid: fakePid(1), now: T_NOW });
    expect(admit({ level: "auto" })).toMatchObject({ ok: false, reason: "level-pending" }); expect(admit({ provider: "codex" })).toMatchObject({ ok: false, reason: "level-pending" });
    store.handle.prepare("UPDATE flexible_thread_launch SET state = 'unresolved'").run(); expect(admit({ level: "full" })).toMatchObject({ ok: false, reason: "level-pending" });
    store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ?").run(T_NOW.toISOString());
    const wLow = admitted(); store.handle.prepare("INSERT INTO flexible_thread_level (thread, level, set_by, set_at) VALUES (?, 'auto', 'pat', ?)").run(T1, T_NOW.toISOString());
    expect(g.beginFlexibleTurn(store, { turn: wLow, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: false, reason: "level-pending" }); expect(statusOf(wLow)).toBe("withdrawn");
    store.handle.prepare("UPDATE flexible_thread_level SET level = 'supervised' WHERE thread = ?").run(T1);
    expect(admit({ level: "full", freshProof: false })).toMatchObject({ ok: false, reason: "proof-required" }); expect(admit({ level: "full", freshProof: true })).toMatchObject({ ok: true });
    const latest = store.handle.prepare("SELECT id FROM thread_turn WHERE status = 'admitted'").get()!["id"] as string;
    expect(g.beginFlexibleTurn(store, { turn: latest, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(g.finishFlexibleTurn(store, { turn: latest, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true });
    thread(T2); thread(T3); for (let k = 0; k < 10; k++) for (const o of [T1, T2, T3]) turn({ thread: o });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM thread_turn WHERE status = 'finished'").get()!["n"]).toBe(32);
    store.handle.prepare("UPDATE flexible_thread SET state = 'removing' WHERE id = ?").run(T1); expect(admit()).toMatchObject({ ok: false, reason: "thread-not-ready" });
  });

  test("caps: project/person/installation limits, mode rails, provider limits, monthly budgets, unknown cost", () => {
    plant(REPO, { liveThreads: 2, turnsPerDayProject: 4, turnsPerDayPerson: 4, measuredMicrousdPerDay: 1_000_000 }); plant(OTHER, { turnsPerDayPerson: 4 });
    thread(T2, "pat", OTHER); thread(T3); const a = admitted({ thread: T1, billing: "api-key" }); admitted({ thread: T3 }); expect(admit({ thread: T2 })).toMatchObject({ ok: true });
    const doneAdmitted = (t: string) => { const id = store.handle.prepare("SELECT id FROM thread_turn WHERE thread = ? AND status = 'admitted'").get(t)!["id"] as string; expect(g.beginFlexibleTurn(store, { turn: id, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true }); expect(g.finishFlexibleTurn(store, { turn: id, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true }); };
    doneAdmitted(T2); thread(T4); expect(admit({ thread: T4 })).toMatchObject({ ok: false, reason: "cap-reached", cap: "project-threads" });
    expect(g.beginFlexibleTurn(store, { turn: a, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(g.chargeFlexibleTurn(store, { turn: a, usage: { tokensIn: 100, tokensOut: 100, costUsd: 0.75 } })).toEqual({ ok: true, costMicrousd: 750_000, basis: "measured" });
    expect(g.chargeFlexibleTurn(store, { turn: a, usage: { tokensIn: 100, tokensOut: 100, costUsd: 0.75 } })).toEqual({ ok: true, costMicrousd: 750_000, basis: "measured" });
    expect(g.finishFlexibleTurn(store, { turn: a, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true, turn: { costMicrousd: 1_500_000, costBasis: "measured", relayCalls: 2 } });
    expect(admit({ thread: T4 })).toMatchObject({ ok: false, reason: "cap-reached", cap: "project-dollars", resetsAt: MIDNIGHT });
    expect(admit({ thread: T4, clock: () => TOMORROW })).toMatchObject({ ok: true });
  });

  test("installation caps (threads, turns, measured dollars)", () => {
    plant(REPO, { liveThreads: 2, turnsPerDayProject: 10, turnsPerDayPerson: 10, measuredMicrousdPerDay: 5_000_000 }); plant(OTHER, { turnsPerDayPerson: 10 });
    thread(T2, "pat", OTHER); thread(T3); thread(T4);
    const doneAdmitted = (t: string) => { const id = admitted({ thread: t }); expect(g.beginFlexibleTurn(store, { turn: id, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true }); expect(g.finishFlexibleTurn(store, { turn: id, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true }); };
    const a = admitted({ thread: T1, billing: "api-key" });
    expect(g.beginFlexibleTurn(store, { turn: a, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(g.chargeFlexibleTurn(store, { turn: a, usage: { tokensIn: 100, tokensOut: 100, costUsd: 0.75 } })).toEqual({ ok: true, costMicrousd: 750_000, basis: "measured" });
    expect(g.chargeFlexibleTurn(store, { turn: a, usage: { tokensIn: 100, tokensOut: 100, costUsd: 0.75 } })).toEqual({ ok: true, costMicrousd: 750_000, basis: "measured" });
    expect(g.finishFlexibleTurn(store, { turn: a, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true, turn: { costMicrousd: 1_500_000, costBasis: "measured", relayCalls: 2 } });
    expect(g.setFlexibleInstallationCaps(store, { by: "pat", caps: { liveThreads: 1, turnsPerDay: null, measuredMicrousdPerDay: null }, clock: () => T_NOW })).toMatchObject({ ok: false, reason: "not-an-operator" });
    expect(g.setFlexibleInstallationCaps(store, { by: "alex", caps: { liveThreads: 0, turnsPerDay: null, measuredMicrousdPerDay: null }, clock: () => T_NOW })).toMatchObject({ ok: false, reason: "invalid-request" });
    expect(g.setFlexibleInstallationCaps(store, { by: "alex", caps: { liveThreads: 1, turnsPerDay: 20, measuredMicrousdPerDay: 2_000_000 }, clock: () => T_NOW })).toMatchObject({ ok: true });
    const t3 = admitted({ thread: T3 });
    expect(admit({ thread: T2 })).toMatchObject({ ok: false, reason: "cap-reached", cap: "installation-threads" });
    expect(g.beginFlexibleTurn(store, { turn: t3, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true }); expect(g.finishFlexibleTurn(store, { turn: t3, holder: "h1", outcome: "finished", usage: null, clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(g.setFlexibleInstallationCaps(store, { by: "alex", caps: { liveThreads: 5, turnsPerDay: 20, measuredMicrousdPerDay: 1_000_000 }, clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(admit({ thread: T4 })).toMatchObject({ ok: false, reason: "cap-reached", cap: "installation-dollars" });
  });

  test("mode rails, plan window, monthly budget, spend items, and unknown cost holds", () => {
    expect(g.setFlexibleInstallationCaps(store, { by: "alex", caps: { liveThreads: null, turnsPerDay: null, measuredMicrousdPerDay: 50_000_000 }, clock: () => T_NOW })).toMatchObject({ ok: true });
    store.handle.prepare("INSERT INTO operating_mode (repo, name, terms_json, digest, signed_by, signed_at, absolute_expiry) VALUES (?, 'hands-off', ?, 'd', 'alex', ?, ?)").run(REPO, JSON.stringify({ dailyRunCap: 1, dailyMeasuredCapMicrousd: 1_000_000 }), T_NOW.toISOString(), TOMORROW.toISOString());
    admitted({ requestKey: "mr-1" }); expect(store.handle.prepare("SELECT reserved_starts FROM mode_rail WHERE repo = ?").get(REPO)!["reserved_starts"]).toBe(1);
    expect(g.interruptFlexibleTurnsOf(store, { holder: "h1", clock: () => T_NOW })).toEqual({ ok: true, withdrawn: 1, interrupted: 0 });
    expect(store.handle.prepare("SELECT reserved_starts FROM mode_rail WHERE repo = ?").get(REPO)!["reserved_starts"]).toBe(0);
    turn({ requestKey: "mr-2", billing: "api-key" }, { tokensIn: 1, tokensOut: 1, costUsd: 1.5 }); expect(admit()).toMatchObject({ ok: false, reason: "cap-reached" });
    store.handle.prepare("DELETE FROM operating_mode").run();
    store.recordProviderLimits({ provider: "claude", plan: null, windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: "2026-11-14T15:00:00.000Z", reached: true }] }, T_NOW);
    expect(admit({ billing: "subscription" })).toMatchObject({ ok: false, reason: "cap-reached", cap: "plan" });
    store.setBudget({ scope: "project", key: REPO, limitMicrousd: 1_000_000, hardStop: true }, "alex", T_NOW);
    expect(admit({ billing: "api-key" })).toMatchObject({ ok: false, reason: "cap-reached", cap: "budget" });
    expect(spendItems(store.handle, "2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z").filter(o => o.kind === "flexible").length).toBeGreaterThanOrEqual(1);
    plant(REPO, { measuredMicrousdPerDay: 50_000_000 }); store.setBudget({ scope: "project", key: REPO, limitMicrousd: 50_000_000, hardStop: true }, "alex", T_NOW);
    turn({ billing: "api-key" }, null, "unknown"); expect(admit({ billing: "api-key" })).toMatchObject({ ok: false, reason: "spend-unknown" });
  });

  test("turn life, triggers, lapse/restart/midnight lock wait, and runtime immutability", async () => {
    const id = admitted({ billing: "api-key" });
    expect(g.chargeFlexibleTurn(store, { turn: id, usage: { tokensIn: 1, tokensOut: 1, costUsd: 0 } })).toMatchObject({ ok: false, reason: "turn-not-running" });
    expect(g.beginFlexibleTurn(store, { turn: id, holder: "h2", clock: () => T_NOW })).toMatchObject({ ok: false, reason: "held-elsewhere" });
    expect(g.beginFlexibleTurn(store, { turn: id, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    expect(g.chargeFlexibleTurn(store, { turn: id, usage: { tokensIn: 7, tokensOut: 3, costUsd: 0.1 } })).toMatchObject({ ok: true });
    expect(g.chargeFlexibleTurn(store, { turn: id, usage: { tokensIn: 1, tokensOut: 1, costUsd: null } })).toMatchObject({ ok: true });
    expect(g.flexibleTurn(store, id)).toMatchObject({ costBasis: "unknown" });
    expect(() => store.handle.prepare("UPDATE thread_turn SET level = 'supervised' WHERE id = ?").run(id)).toThrow(/written once/);
    expect(g.finishFlexibleTurn(store, { turn: id, holder: "h1", outcome: "finished", usage: { tokensIn: 1, tokensOut: 1, costUsd: null }, clock: () => T_NOW })).toMatchObject({ ok: true, turn: { tokensIn: 8 } });
    expect(() => store.handle.prepare("UPDATE thread_turn SET cost_basis = 'measured' WHERE id = ?").run(id)).toThrow(/usage only grows/);
    expect(() => store.handle.prepare("UPDATE thread_turn SET started_at = ? WHERE id = ?").run(LATER.toISOString(), id)).toThrow(/only moves forward/);
    const w1 = admitted({ requestKey: "rk-1", level: "full" }); expect(admit({ requestKey: "rk-1", model: "claude-opus-4-1" })).toMatchObject({ ok: false, reason: "request-changed" });
    const row = store.handle.prepare("SELECT terms_json, digest FROM flexible_terms WHERE repo = ? AND ended_at IS NULL").get(REPO)!;
    store.handle.prepare("UPDATE flexible_terms SET ended_at = ?, ended_by = 'alex', end_reason = 'off' WHERE repo = ? AND ended_at IS NULL").run(T_NOW.toISOString(), REPO);
    store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, 'alex', ?, 'password-now', 'alex', ?)").run(REPO, row["terms_json"], row["digest"], row["terms_json"], row["digest"], T_NOW.toISOString(), T_NOW.toISOString());
    expect(g.beginFlexibleTurn(store, { turn: w1, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: false, reason: "terms-changed" });
    const w2 = admitted({ clock: () => LATER }), ready = join(dir, "holding"), hold = 1_200;
    const lockP = new Promise<void>((res, rej) => execFile(process.execPath, ["-e", `const{DatabaseSync}=require("node:sqlite"),fs=require("node:fs");const db=new DatabaseSync(${JSON.stringify(file)});db.exec("BEGIN IMMEDIATE");fs.writeFileSync(${JSON.stringify(ready)},"");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${hold});db.exec("COMMIT");db.close();`], { timeout: 30_000 }, e => e ? rej(e) : res()));
    while (!existsSync(ready)) await new Promise(r => setTimeout(r, 5)); // guard: bound polls for the child's ready file
    const asked = Date.now(), expired = g.beginFlexibleTurn(store, { turn: w2, holder: "h1", clock: () => (Date.now() - asked >= hold * 0.6 ? TOMORROW : LATER) }); await lockP;
    expect(expired).toMatchObject({ ok: false, reason: "turn-expired" }); expect(statusOf(w2)).toBe("withdrawn");
    const tRt = tid(9); store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, 'pat', ?, 'preparing')").run(tRt, REPO, "a".repeat(40), `refs/toolroll/threads/${tRt}/base`, `/state/threads/${tRt}`, T_NOW.toISOString());
    expect(g.flexibleRuntime(store, tRt)).toBe("stream-json"); g.recordFlexibleRuntime(store, tRt, "stream-json");
    expect(() => store.handle.prepare("UPDATE flexible_thread_runtime SET runtime = 'interactive'").run()).toThrow(/immutable/);
    expect(() => store.handle.prepare("DELETE FROM flexible_thread_runtime").run()).toThrow(/kept/);
    const rRun = admitted({ requestKey: "rk-run", billing: "api-key" }); expect(g.beginFlexibleTurn(store, { turn: rRun, holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true });
    store.recordAction({ at: T_NOW.toISOString(), actor: "toolroll", repo: null, taskId: null, runId: null, source: "policy", action: "flexible agent launched", outcome: "launched", detail: `turn ${rRun} · launch x` });
    expect(g.interruptFlexibleTurnsOf(store, { holder: "h1", clock: () => T_NOW })).toMatchObject({ ok: true, interrupted: 1 });
    expect(admit({ requestKey: "rk-run", holder: "h2" })).toMatchObject({ ok: false, reason: "already-sent" });
  });

  test("four processes, one place left: exactly one is admitted", async () => {
    plant(REPO, { liveThreads: 2 }); for (const o of [T2, T3, T4, tid(5)]) thread(o); admitted({ thread: T1 });
    const env = { file, digest: digests[REPO], starter: { name: "pat", generation: gen("pat") }, now: T_NOW.toISOString(), modules: { store: new URL("../store.ts", import.meta.url).href, guards: new URL("./guards.ts", import.meta.url).href } };
    store.close();
    const RACE = `const e=JSON.parse(process.env.FLEXIBLE_RACE);const{existsSync,writeFileSync}=await import("node:fs");const{openStore}=await import(e.modules.store);const{admitFlexibleTurn}=await import(e.modules.guards);const s=openStore(e.file);writeFileSync(e.ready,"");while(!existsSync(e.go))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);const r=admitFlexibleTurn(s,{thread:e.thread,starter:e.starter,digest:e.digest,level:"full",freshProof:false,provider:"claude",model:"claude-sonnet-4-5",billing:"subscription",requestKey:"race",holder:"h-"+e.thread,clock:()=>new Date(e.now)});s.close();process.stdout.write(JSON.stringify(r));`;
    const go = join(dir, "go");
    const passes = [T2, T3, T4, tid(5)].map(o => { const ready = join(dir, `ready-${o}`); return { ready, done: new Promise<{ ok: boolean; reason?: string; cap?: string }>((res, rej) => execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RACE], { cwd: fileURLToPath(new URL("../..", import.meta.url)), env: { ...process.env, FLEXIBLE_RACE: JSON.stringify({ ...env, thread: o, ready, go }) }, timeout: 60_000 }, (err, out, serr) => err ? rej(new Error(`${err.message}\n${serr}`)) : res(JSON.parse(out)))) }; });
    const t0 = Date.now(); while (!passes.every(p => existsSync(p.ready))) { if (Date.now() - t0 > 50_000) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); } // guard: bound polls for every ready file, failing at 50 s
    writeFileSync(go, ""); const results = await Promise.all(passes.map(p => p.done)); store = openStore(file);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.filter(r => !r.ok)).toEqual(Array(3).fill(expect.objectContaining({ ok: false, reason: "cap-reached", cap: "project-threads" })));
    expect(store.handle.prepare("SELECT COUNT(DISTINCT thread) AS n FROM thread_turn WHERE status = 'admitted'").get()!["n"]).toBe(2);
    expect(store.handle.prepare("SELECT actor, action, outcome FROM action_ledger WHERE action LIKE 'flexible%' ORDER BY id").all().length).toBeGreaterThan(0);
  }, 90_000);
});
