/** Each person's own Claude sign-in for threads (`sign-in.ts`), live token-count check, CLI config, and leak sweep. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, type Store } from "../store.js";
import { recordFlexibleRuntime, setFlexibleSetting } from "./guards.js";
import { prepareFlexibleThread } from "./git-workspace.js";
import { startFlexibleRelay } from "./relay.js";
import { flexibleReadiness } from "./session.js";
import { addApprover, freshFacts, hashPassword, type FreshFacts } from "../scope.js";
import { chooseSecretStore, createSignInSecret, readHeldSecret, readSignInSecret, SecretStoreError, writeHeldSecret, type SecretBackend } from "../tool-secret-store.js";
import {
  SIGN_IN_STAGE_MS, activateSignIn, checkSignInToken, flexibleSignInBilling, flexibleSignInStatus,
  recheckFlexibleSignIn, removeFlexibleSignIn, saveFlexibleSignIn, setupTokenFromPaste, signInCheckWords,
  signInEpochOf, signInForInteractiveStands, signInForTurn, stageSignIn, statusCheck, threadsStatusNote,
  tidyFlexibleSignIns, type StagedSignIn,
} from "./sign-in.js";
import { onlineCopy, restoreDatabase } from "../backup.js";
import { standInSignIn, standInToken } from "../../test/flexible-sign-in-kit.js";
import { seedFlexibleTerms, threadWorld } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";
import { PASSWORDLESS_ACTION } from "../passwordless.js";
import { mintApiToken } from "../api-tokens.js";
import { runOperate, EXIT, writeLoginFileDurably } from "../operate.js";
import { savedLoginFile } from "../login-secrets.js";
import { buildExport } from "../export.js";
import { admitBeginTurn, cleanTempDirs, insertFakeLaunch, listenLocal, mkTempDir } from "./_test-kit.js";

const forced = vi.hoisted(() => ({ slot: null as string | null }));
const scripted = vi.hoisted(() => ({ origin: null as string | null, calls: 0 }));

vi.mock("../names.js", async orig => { const real = await orig<typeof import("../names.js")>(); return { ...real, signInSlot: (p: string) => forced.slot ?? real.signInSlot(p) }; });
vi.mock("./guards.js", async orig => {
  const real = await orig<typeof import("./guards.js")>();
  return { ...real, FLEXIBLE_RELAY_UPSTREAMS: { claude: { ...real.FLEXIBLE_RELAY_UPSTREAMS.claude, get origin() { return scripted.origin ?? real.FLEXIBLE_RELAY_UPSTREAMS.claude.origin; } } } };
});

describe("core sign-in lifecycle, R2, R3, R4, R5, readiness, and interactive standing", () => {
  const NOW = new Date("2026-11-17T12:00:00.000Z"), PASSWORD = "alex-password-1", BOB = "bob-password-22", tempDirs: string[] = [];
  let dir: string, state: string, file: string, store: Store;
  beforeEach(() => {
    dir = mkTempDir(tempDirs, "so-sign-in-"); state = join(dir, "toolroll"); mkdirSync(state); file = join(state, "orders.db");
    store = openStore(file); store.saveApprover("alex", hashPassword(PASSWORD), NOW); store.saveApprover("bob", hashPassword(BOB), NOW);
    setFlexibleSetting(store, true, "alex", NOW);
  });
  afterEach(() => { forced.slot = null; scripted.origin = null; chooseSecretStore(null); try { store.close(); } catch {} cleanTempDirs(tempDirs); });

  const rows = (p = "alex") => store.handle.prepare("SELECT generation, state, save_op, proof FROM flexible_sign_in WHERE person = ? ORDER BY staged_at, generation").all(p).map(r => ({ ...r }));
  const active = (p = "alex") => store.handle.prepare("SELECT generation FROM flexible_sign_in WHERE person = ? AND state = 'active'").get(p)?.["generation"] as string | undefined;
  const ledger = () => store.handle.prepare("SELECT actor, outcome FROM action_ledger WHERE action = 'claude sign-in for threads' ORDER BY id").all().map(r => ({ ...r }));
  const files = () => { const at = join(state, "tool-secrets", "flexible-sign-in"); return existsSync(at) ? readdirSync(at).sort() : []; };
  const gen = (p = "alex") => store.accountOf(p)!.generation;
  const save = (person: string, password: string, token: string, seams = {}) => saveFlexibleSignIn(store, { state, person, password, token, check: false, clock: () => NOW, seams });

  function memoryKeychain(): SecretBackend & { items: Map<string, string>; failing: boolean } {
    const items = new Map<string, string>(), k = (i: { service: string; account: string }) => `${i.service}/${i.account}`;
    const b = { kind: "macos-keychain" as const, limit: 3000, items, failing: false,
      get(i: { service: string; account: string }) { if (b.failing) throw new SecretStoreError("Keychain refused"); return items.get(k(i)) ?? null; },
      set(i: { service: string; account: string }, v: string, o: { create?: boolean } = {}) {
        if (b.failing) throw new SecretStoreError("Keychain refused");
        if (o.create === true && items.has(k(i))) return "exists" as const; items.set(k(i), v); return "ok" as const;
      },
      remove(i: { service: string; account: string }) { if (b.failing) throw new SecretStoreError("Keychain refused"); items.delete(k(i)); },
    };
    return b;
  }
  function ssoFacts(actor: string, live: { on: boolean }): FreshFacts & { consumed: number } {
    let waiting: number | null = Date.now();
    const facts = { actor, local: true, allowlisted: false, consumed: 0, live: () => live.on, passwordAt: () => null, ssoReauthAt: () => null, ssoNow: () => waiting,
      consumeSsoNow: () => { facts.consumed++; const w = waiting; waiting = null; return () => { waiting = w; }; }, floor: () => 0, stamp: () => {} };
    return facts;
  }

  test("save, replace, WHO/shape gates, fault recovery, keychain retry, R2 removal, and R3 SSO", async () => {
    const first = standInToken(), second = standInToken();
    expect(await save("alex", PASSWORD, first)).toMatchObject({ ok: true, replaced: false });
    const g1 = active()!;
    expect(rows()).toEqual([{ generation: g1, state: "active", save_op: null, proof: "password-now" }]);
    expect(readSignInSecret(state, "alex", g1)?.value).toBe(first);
    expect(flexibleSignInBilling(store, { name: "alex", generation: gen() })).toEqual({ ok: true, billing: "subscription" });
    expect(await save("alex", PASSWORD, second)).toMatchObject({ ok: true, replaced: true });
    const g2 = active()!; expect(g2).not.toBe(g1); expect(readSignInSecret(state, "alex", g1)).toBeNull();
    expect(ledger()).toEqual([{ actor: "alex", outcome: "saved" }, { actor: "alex", outcome: "replaced" }, { actor: "upkeep", outcome: "retired" }]);

    const kc = memoryKeychain(); kc.failing = true; chooseSecretStore(kc);
    expect(await save("alex", PASSWORD, standInToken())).toMatchObject({ ok: false, reason: "not-saved" });
    chooseSecretStore(null); expect(active()).toBe(g2);
    await expect(save("alex", PASSWORD, standInToken(), { afterStage: () => { throw new Error("gone"); } })).rejects.toThrow("gone");
    await save("alex", PASSWORD, standInToken(), { afterPlace: () => { throw new Error("gone"); } }).catch(() => null);
    await tidyFlexibleSignIns(store, state, { now: new Date(NOW.getTime() + SIGN_IN_STAGE_MS + 1) });
    expect(rows()).toEqual([{ generation: g2, state: "active", save_op: null, proof: "password-now" }]);

    for (const name of files()) rmSync(join(state, "tool-secrets", "flexible-sign-in", name));
    expect(flexibleSignInBilling(store, { name: "alex", generation: gen() })).toEqual({ ok: true, billing: "subscription" });
    expect(signInForTurn(store, state, { owner: "alex", ownerGeneration: gen() })).toEqual({ ok: false, reason: "no-sign-in" });

    expect(await save("alex", "not-it", first)).toMatchObject({ ok: false, reason: "not-proved" });
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'bob'").run();
    expect(await save("bob", BOB, first)).toMatchObject({ ok: false, reason: "not-proved" });
    setFlexibleSetting(store, false, "alex", NOW); expect(await save("alex", PASSWORD, first)).toMatchObject({ ok: false, reason: "not-available" });
    setFlexibleSetting(store, true, "alex", NOW);
    expect(await save("alex", PASSWORD, ["sk", "ant", "api03", "k".repeat(40)].join("-"))).toMatchObject({ ok: false, reason: "api-key" });
    expect(await save("alex", PASSWORD, "garbage-garbage-garbage")).toMatchObject({ ok: false, reason: "shape" });
    expect(setupTokenFromPaste(`${first.slice(0, 20)}\n  ${first.slice(20)}\r\n`)).toEqual({ ok: true, token: first });
    store.recordAction({ at: NOW.toISOString(), actor: "alex", repo: null, taskId: null, runId: null, action: PASSWORDLESS_ACTION, outcome: "on", source: "policy" });
    expect(freshFacts.run(ssoFacts("alex", { on: true }), () => { freshFacts.getStore()!.consumeSsoNow(); return stageSignIn(store, { person: "alex", password: "", now: NOW }); }))
      .toMatchObject({ ok: false, reason: "not-proved" });

    const kc2 = memoryKeychain(); chooseSecretStore(kc2); await save("alex", PASSWORD, standInToken());
    removeFlexibleSignIn(store, { person: "alex", by: "alex", now: NOW });
    kc2.failing = true; expect(await tidyFlexibleSignIns(store, state, { now: NOW })).toMatchObject({ deleted: 0 });
    kc2.failing = false; expect(await tidyFlexibleSignIns(store, state, { now: NOW })).toMatchObject({ deleted: 1 });
    expect([...kc2.items.keys()].some(k => k.includes("flexible-sign-in"))).toBe(false);

    // R2 removal retires active+staged atomically; saves racing removal abort cleanly
    await save("alex", PASSWORD, standInToken());
    expect(stageSignIn(store, { person: "alex", password: PASSWORD, now: NOW }).ok).toBe(true);
    const kcFail = memoryKeychain(); kcFail.failing = true; chooseSecretStore(kcFail);
    expect(removeFlexibleSignIn(store, { person: "alex", by: "alex", now: NOW })).toMatchObject({ removed: true });
    expect(rows().map(r => r["state"])).toEqual(["retiring", "retiring"]); expect(signInEpochOf(store, "alex")).toBe(2);
    chooseSecretStore(null);
    for (const withActive of [true, false]) {
      if (withActive) await save("alex", PASSWORD, standInToken());
      expect(await save("alex", PASSWORD, standInToken(), { afterPlace: () => { removeFlexibleSignIn(store, { person: "alex", by: "alex", now: NOW }); } })).toMatchObject({ ok: false, reason: "save-ended" });
      await tidyFlexibleSignIns(store, state, { now: NOW }); expect(rows()).toEqual([]);
    }

    // R3 SSO one-use capability & password check at stage+activate
    const stageSso = (f: FreshFacts) => freshFacts.run(f, () => stageSignIn(store, { person: "alex", password: "", now: NOW }));
    const actSso = (f: FreshFacts, s: StagedSignIn) => freshFacts.run(f, () => activateSignIn(store, { staged: s, password: "", now: NOW }));
    const live = { on: true }, f1 = ssoFacts("alex", live), st1 = stageSso(f1); if (!st1.ok) throw new Error(st1.message);
    expect(f1.consumed).toBe(1); expect(stageSso(f1)).toMatchObject({ ok: false, reason: "not-proved" });
    expect(actSso(ssoFacts("alex", { on: true }), st1.staged)).toMatchObject({ ok: false, reason: "not-proved" });
    live.on = false; expect(actSso(f1, st1.staged)).toMatchObject({ ok: false, reason: "not-proved" }); live.on = true;
    expect(actSso(f1, st1.staged)).toEqual({ ok: true, replaced: false });
    expect(actSso(f1, st1.staged)).toMatchObject({ ok: false, reason: "save-ended" });

    const f2 = ssoFacts("alex", { on: true }), a = stageSso(f2), b = stageSignIn(store, { person: "alex", password: PASSWORD, now: NOW });
    if (!a.ok || !b.ok) throw new Error("stage");
    expect(actSso(f2, { ...a.staged, generation: b.staged.generation })).toMatchObject({ ok: false, reason: "save-ended" });
    expect(actSso(f2, { ...a.staged, op: b.staged.op })).toMatchObject({ ok: false, reason: "save-ended" });
    expect(activateSignIn(store, { staged: b.staged, password: "wrong", now: NOW })).toMatchObject({ ok: false, reason: "not-proved" });
    expect(activateSignIn(store, { staged: b.staged, password: PASSWORD, now: new Date(NOW.getTime() + SIGN_IN_STAGE_MS) })).toMatchObject({ ok: false, reason: "save-ended" });
    expect(activateSignIn(store, { staged: b.staged, password: PASSWORD, now: NOW })).toEqual({ ok: true, replaced: true });
  });

  test("R4 secret isolation/immutability/locking, R5 restore retirement, pins, readiness & interactive standing", async () => {
    const g = "a".repeat(32), tok = standInToken(); chooseSecretStore(memoryKeychain());
    expect(() => readHeldSecret(state, `flexible-sign-in.${"0".repeat(16)}.${g}`, ["x.json"])).toThrow(/address can't be used/);
    expect(() => writeHeldSecret(state, `flexible-sign-in.${"0".repeat(16)}.${g}`, ["x.json"], tok)).toThrow(/address can't be used/);
    chooseSecretStore(null);
    for (const [p, gn] of [["", g], ["alex", "A".repeat(32)], ["alex", "../../etc"]] as const) expect(() => createSignInSecret(state, { person: p, generation: gn, kind: "setup-token", value: tok })).toThrow(SecretStoreError);

    forced.slot = "0".repeat(16); vi.resetModules();
    const tss = await import("../tool-secret-store.js"), iso = join(dir, "iso"); mkdirSync(iso, { mode: 0o700 });
    for (const bk of [null, memoryKeychain()] as const) {
      tss.chooseSecretStore(bk ?? "files");
      expect(tss.createSignInSecret(iso, { person: "alex", generation: g, kind: "setup-token", value: tok })).toBe("ok");
      expect(tss.createSignInSecret(iso, { person: "bob", generation: g, kind: "setup-token", value: standInToken() })).toBe("exists");
      expect(() => tss.readSignInSecret(iso, "bob", g)).toThrow(/isn't the one its record names/);
      expect(tss.removeSignInSecret(iso, "bob", g)).toBe("not-theirs");
      expect(tss.removeSignInSecret(iso, "alex", g)).toBe("removed");
    }
    forced.slot = null;

    await save("alex", PASSWORD, standInToken()); const backup = join(dir, "backup.db"); await onlineCopy(file, backup);
    await save("bob", BOB, standInToken()); const oldBackup = join(dir, "v190.db"); await onlineCopy(file, oldBackup);
    const oldDb = new DatabaseSync(oldBackup);
    oldDb.exec("DROP TABLE IF EXISTS chat_attachment; DROP TABLE IF EXISTS companion_upload; DROP TABLE IF EXISTS phone_approval_policy; UPDATE schema_version SET version = 190;"); oldDb.close();
    store.close();
    await expect(restoreDatabase({ databaseFile: file, file: backup, dryRun: false, now: NOW, afterPublish: () => { throw new Error("stopped"); } })).rejects.toThrow("stopped");
    const chk = new DatabaseSync(file, { readOnly: true }); expect(chk.prepare("SELECT COUNT(*) AS n FROM flexible_sign_in WHERE state <> 'retiring'").get()!["n"]).toBe(0); chk.close();
    expect(await restoreDatabase({ databaseFile: file, file: oldBackup, dryRun: false, now: NOW })).toMatchObject({ ok: true, schemaVersion: 190 });
    store = openStore(file); await tidyFlexibleSignIns(store, state, { now: NOW }); expect(rows()).toEqual([]); expect(files()).toEqual([]);

    const product = (readdirSync("src", { recursive: true }) as string[]).filter(p => p.endsWith(".ts") && !p.endsWith(".test.ts")).map(p => ({ p, t: readFileSync(join("src", p), "utf8") }));
    for (const one of product) expect(one.t, one.p).not.toMatch(/FLEXIBLE_RELAY_CREDENTIAL|flexible-claude-relay|claude-relay\.json|flexibleRelayBilling/);
    expect(product.filter(one => /\breadSignInSecret\(/.test(one.t)).map(one => one.p).sort()).toEqual(["agent-thread/sign-in.ts", "tool-secret-store.ts"]);
    expect(readFileSync("src/agent-thread/relay.ts", "utf8")).toMatch(/const found = signInForTurn\(store, state, turn\);/);

    expect(store.setAccountProjects("bob", ["/nowhere"], "alex", NOW)).toEqual({ ok: true });
    setFlexibleSetting(store, false, "alex", NOW);
    expect(flexibleReadiness(store, { name: "alex", generation: gen() }, "/nowhere")).toBe("turn-on");
    expect(flexibleReadiness(store, { name: "bob", generation: gen("bob") }, "/nowhere")).toBe("ask-operator");
    setFlexibleSetting(store, true, "alex", NOW);
    expect(flexibleReadiness(store, { name: "alex", generation: gen() }, "/nowhere")).toBe("sign-in");
    await save("alex", PASSWORD, standInToken());
    expect(flexibleReadiness(store, { name: "alex", generation: gen() }, "/nowhere")).toBe("project-terms");
    expect(threadsStatusNote(store, "bob")).toContain("claude setup-token");

    const thread = "a".repeat(32), sess = "b".repeat(32);
    store.handle.prepare(`INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, '/fixture', ?, ?, '/fixture/t', 'alex', ?, 'preparing')`).run(thread, "1".repeat(40), `refs/toolroll/threads/${thread}/base`, NOW.toISOString());
    recordFlexibleRuntime(store, thread, "interactive"); store.handle.prepare("UPDATE flexible_thread SET state = 'ready' WHERE id = ?").run(thread);
    store.handle.prepare(`INSERT INTO flexible_thread_launch (id, thread, provider, level, fence_digest, holder, host, marker, state, started_at) VALUES (?, ?, 'claude', 'full', ?, 'f', 'h', ?, 'spawning', ?)`).run("c".repeat(32), thread, "f".repeat(32), "d".repeat(32), NOW.toISOString());
    store.handle.prepare(`INSERT INTO flexible_interactive_session (id, thread, launch, holder, owner, account_generation, runtime, provider, billing, terms_id, terms_digest, start_key, message, level, model, helper_models, fence_digest, network_digest, sign_in_epoch, state, prepared_at) VALUES (?, ?, ?, 'f', 'alex', ?, 'interactive', 'claude', 'subscription', 1, ?, ?, 'Inspect', 'full', 'claude-sonnet-4-5', '[]', ?, ?, ?, 'prepared', ?)`).run(sess, thread, "c".repeat(32), gen(), "d".repeat(32), "e".repeat(32), "f".repeat(32), "9".repeat(32), signInEpochOf(store, "alex"), NOW.toISOString());
    expect(signInForInteractiveStands(store, sess)).toBe(true);
    removeFlexibleSignIn(store, { person: "alex", by: "alex", now: NOW }); standInSignIn(store, state, "alex");
    expect(signInForInteractiveStands(store, sess)).toBe(false);
  });
});

describe("live token-count check, CLI config, and leak sweep", () => {
  const NOW = new Date("2026-11-17T12:00:00.000Z"), PASSWORD = "alex-password-1", tempDirs: string[] = [], servers: Server[] = [];
  type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
  let dir: string, state: string, file: string, store: Store, upstream: Server, seen: Seen[], actToken: string, script: (req: IncomingMessage, res: ServerResponse) => void;

  beforeEach(async () => {
    scripted.calls = 0; seen = [];
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 3 })); };
    upstream = createServer((q, s) => { const p: Buffer[] = []; q.on("data", c => p.push(c)); q.on("end", () => { scripted.calls++; seen.push({ method: q.method ?? "", url: q.url ?? "", headers: q.headers, body: Buffer.concat(p).toString("utf8") }); script(q, s); }); });
    scripted.origin = `http://127.0.0.1:${await listenLocal(upstream, servers)}`;
    dir = mkTempDir(tempDirs, "so-sign-in-cli-"); state = join(dir, "toolroll"); mkdirSync(state); file = join(state, "orders.db");
    store = openStore(file); store.saveApprover("alex", hashPassword(PASSWORD), NOW); store.saveApprover("vic", hashPassword("vic-password-1"), NOW);
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vic'").run(); setFlexibleSetting(store, true, "alex", NOW);
    const minted = mintApiToken(); store.createApiToken({ id: minted.id, account: "alex", name: "act", secretHash: minted.hash, access: "act", expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), by: "alex" }, NOW);
    actToken = minted.token;
  });
  afterEach(async () => {
    scripted.origin = null; try { store.close(); } catch {} cleanTempDirs(tempDirs);
    for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise(d => s.close(d)); }
  });

  const save = (tok: string, pw = PASSWORD, check = true) => saveFlexibleSignIn(store, { state, person: "alex", password: pw, token: tok, check, clock: () => NOW });
  async function cli(args: string[], paste: string | null, env: Record<string, string> = {}, raw = false) {
    const lines: string[] = [], asked: string[] = [], at = args.indexOf("--token"), typed = !raw && args[0] === "set" && at >= 0 ? args[at + 1] ?? "" : "";
    if (!raw && args[0] === "set" && at >= 0) args = args.filter((_, i) => i !== at && i !== at + 1);
    const saved = Object.fromEntries(Object.keys(env).map(n => [n, process.env[n]])); Object.assign(process.env, env);
    try {
      const code = await runOperate("config", [...args, "--json"], l => lines.push(l), { databaseFile: file, ...(paste === null ? {} : { easySeams: { askHidden: async q => { asked.push(q); return q === "password: " ? typed : paste; } } }) });
      return { code, out: JSON.parse(lines.join("\n")) as Record<string, unknown>, asked, raw: lines.join("\n") };
    } finally { for (const [n, v] of Object.entries(saved)) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
  }
  const as = (n = "alex", pw = PASSWORD) => ["--as", n, "--token", pw];

  test("live token-count check outcomes, bounds, authority-first, recheck, CLI set/show/clear, and leak sweep", async () => {
    for (const [st, body, hdrs, outcome, words] of [
      [200, JSON.stringify({ input_tokens: 7 }), undefined, "accepted", "Token-count check accepted."],
      [403, JSON.stringify({ type: "error", error: { type: "permission_error", message: "no" } }), undefined, "inconclusive", "Check inconclusive (HTTP 403)."],
      [400, "{}", undefined, "inconclusive", "Check inconclusive (HTTP 400)."], [200, "not json", undefined, "inconclusive", "Check inconclusive (HTTP 200)."],
      [302, "", { location: `${scripted.origin}/x` }, "inconclusive", "Check inconclusive (redirect refused)."],
    ] as [number, string, Record<string, string> | undefined, string, string][]) {
      script = (_q, s) => { s.writeHead(st, hdrs ?? { "content-type": "application/json" }).end(body); };
      const saved = await save(standInToken()); expect(saved).toMatchObject({ ok: true, check: { outcome, status: st } });
      if (saved.ok) expect(signInCheckWords(saved.check!)).toBe(words);
      expect(signInCheckWords(statusCheck(flexibleSignInStatus(store, "alex")))).toBe(words);
    }
    for (const st of [401, 403] as const) {
      script = (_q, s) => { s.writeHead(st, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad" } })); };
      expect(await save(standInToken())).toMatchObject({ ok: false, reason: "check-refused" });
    }
    script = () => {}; expect(await checkSignInToken(standInToken(), { connectMs: 5_000, totalMs: 250, bodyBytes: 4096 })).toEqual({ outcome: "unreachable", status: null });
    expect(await save(standInToken(), "not-it")).toMatchObject({ ok: false, reason: "not-proved" });
    expect(await save(standInToken(), PASSWORD, false)).toMatchObject({ ok: true, check: null });
    const s1 = standInSignIn(store, state, "alex");
    store.handle.prepare("INSERT INTO thread_relay_call (thread, turn, launch, upstream, at, ended_at, route, streamed, status, http_status, cost_basis, sign_in_person, sign_in_generation, sign_in_refused) VALUES (?, ?, ?, 'claude', 't', 't', 'messages', 0, 'upstream-error', 401, 'estimated', 'alex', ?, 1)").run("a".repeat(32), "b".repeat(32), "c".repeat(32), s1.generation);
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 1 })); };
    expect(await recheckFlexibleSignIn(store, state, { person: "alex", clock: () => NOW })).toEqual({ ok: true, check: { outcome: "accepted", status: 200 } });

    const t1 = standInToken(), t2 = standInToken();
    for (const args of [["set", "flexible-sign-in", t1, ...as()], ["set", "flexible-sign-in", ...as("alex", t1)], ["set", "flexible-sign-in", "--as", t1]]) {
      const r = await cli(args, standInToken(), {}, true);
      expect(r.code).toBe(EXIT.usage); expect(r.out).toMatchObject({ reason: "argument" }); expect(r.raw).not.toContain(t1.slice(14, 30));
    }
    for (const [args, env] of [[as(), { TOOLROLL_LEAD_TOKEN: "lt_x" }], [as(), { TOOLROLL_REMOTE_TOKEN: actToken }], [as("alex", actToken), {}], [as("alex", "wrong"), {}], [as("vic", "vic-password-1"), {}]] as [string[], Record<string, string>][]) {
      expect((await cli(["set", "flexible-sign-in", ...args], t1, env)).code).toBe(EXIT.refused);
    }
    mkdirSync(dirname(savedLoginFile(state)), { recursive: true, mode: 0o700 }); writeLoginFileDurably(savedLoginFile(state), "alex", PASSWORD);
    store.recordAction({ at: NOW.toISOString(), actor: "alex", repo: null, taskId: null, runId: null, action: PASSWORDLESS_ACTION, outcome: "on", source: "policy" });
    expect((await cli(["set", "flexible-sign-in", "--no-check", "--as", "alex"], t1)).code).toBe(EXIT.usage);

    expect(await cli(["set", "flexible-sign-in", "--no-check", ...as()], `${t1.slice(0, 30)}\n${t1.slice(30)}`)).toMatchObject({ code: EXIT.ok, out: { saved: true, check: "not-checked" } });
    expect(await cli(["set", "flexible-sign-in", ...as()], t2)).toMatchObject({ code: EXIT.ok, out: { replaced: true, check: "accepted" } });
    expect(await cli(["show", "flexible-sign-in", "--check", ...as()], null)).toMatchObject({ code: EXIT.ok, out: { check: "accepted" } });
    expect(await cli(["clear", "flexible-sign-in", ...as()], null)).toMatchObject({ code: EXIT.ok, out: { removed: true } });
    expect(await cli(["show", "flexible-sign-in", ...as()], null)).toMatchObject({ code: EXIT.ok, out: { signIn: { state: "none" } } });

    const world = threadWorld();
    try {
      const alex = addApprover(world.store, "alex", NOW); if (!alex.ok) throw new Error("alex");
      setFlexibleSetting(world.store, true, "alex", NOW);
      const A = standInToken(), rejected = ["sk", "ant", "api03", randomBytes(24).toString("hex")].join("-"), tokens = [A, rejected], out: string[] = [];
      const frags = (t: string) => { const b = t.replace(/^sk-ant-[a-z]{2,8}\d{0,3}-/, ""); return Array.from({ length: b.length - 7 }, (_, i) => b.slice(i, i + 8)); };
      const leaked = (txt: string) => tokens.flatMap(t => frags(t).filter(p => txt.includes(p)));
      const runCli = (args: string[], paste: string) => {
        const at = args.indexOf("--token"), typed = at >= 0 ? args[at + 1] ?? "" : "", sent = at >= 0 ? args.filter((_, i) => i !== at && i !== at + 1) : args;
        return runOperate("config", [...sent, "--json"], l => out.push(l), { databaseFile: world.databaseFile, easySeams: { askHidden: async q => q === "password: " ? typed : paste } });
      };
      script = (q, s) => { const auth = String(q.headers.authorization ?? ""); s.writeHead(200, { "content-type": "application/json", "x-echo": auth }).end(JSON.stringify({ input_tokens: 2, echoed: auth })); };
      await runCli(["set", "flexible-sign-in", "--as", "alex", "--token", alex.token], A);
      const { digest } = seedFlexibleTerms(world.store, world.project, "alex", NOW);
      const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW }); if (!made.ok) throw new Error(made.message);
      const lines: string[] = [], started = await startFlexibleRelay(world.store, { thread: made.thread.id, log: l => lines.push(l) });
      if ("ok" in started) throw new Error(started.message);
      const turn = admitBeginTurn(world.store, { thread: made.thread.id, starter: "alex", digest, clock: () => NOW });
      const launch = insertFakeLaunch(world.store, { thread: made.thread.id, pid: fakePid(1), now: NOW, updateThread: false });
      const tok = started.issue({ thread: made.thread.id, turn, launch }).token, answers: string[] = [];
      script = (q, s) => { const auth = String(q.headers.authorization ?? ""); s.writeHead(401, { "content-type": "application/json", "x-echo": auth }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `bad ${auth}` } })); };
      const ans = await fetch(`${started.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${tok}` }, body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }) });
      answers.push(JSON.stringify([...ans.headers.entries()]), await ans.text());
      await started.close();
      expect(leaked(readFileSync(`${world.databaseFile}-wal`).toString("latin1"))).toEqual([]);
      expect(leaked(readFileSync(world.databaseFile).toString("latin1"))).toEqual([]);
      const exported = buildExport(world.store, { who: "alex", now: NOW, evidenceRoot: join(world.dir, "evidence"), configDir: null });
      const backup = join(world.dir, "backup.db"); await onlineCopy(world.databaseFile, backup); world.store.close();
      expect(await restoreDatabase({ databaseFile: world.databaseFile, file: backup, dryRun: false, now: NOW })).toMatchObject({ ok: true });
      for (const txt of [readFileSync(world.databaseFile).toString("latin1"), readFileSync(backup).toString("latin1"), out.join("\n"), lines.join("\n"), answers.join("\n"), exported.files.map(f => f.data.toString("utf8")).join("\n")]) {
        expect(leaked(txt)).toEqual([]);
      }
    } finally { try { world.store.close(); } catch {} rmSync(world.dir, { recursive: true, force: true }); }
  });
});
