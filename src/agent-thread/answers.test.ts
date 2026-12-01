/** The answer state machine across the main database and the coding catalog (`answers.ts`). */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openStore, type Store } from "../store.js";
import { finishFlexibleTurn, setFlexibleSetting } from "./guards.js";
import {
  ackFlexibleAnswer, cancelFlexibleAnswer, decideFlexibleAnswer, decideFlexibleAnswerByPolicy, expireFlexibleAnswers,
  FLEXIBLE_ANSWER_ACK_MS, FLEXIBLE_ANSWER_WRITE_MS, noteFlexibleToolActivity, openFlexibleAnswerCatalog,
  recordFlexibleProviderDecision, recordFlexibleRequest, recoverFlexibleAnswersOf, revokeFlexibleAnswers,
  sendFlexibleAnswer, streamAnswerSender, type FlexibleAnswerCatalog, type FlexibleAnswerConnection,
  type FlexibleAnswerPayload, type FlexibleRequestInput,
} from "./answers.js";
import { seedFlexibleTerms, tid, until } from "../../test/flexible-thread-world.js";
// @ts-expect-error plain ESM script without declarations
import { checkedEnv, ownRoot } from "../../scripts/e2e-kit.mjs";
// @ts-expect-error plain ESM script without declarations
import { isolatedEnvironment } from "../../scripts/isolated-env.mjs";
import { admitBeginTurn, cleanTempDirs, insertFakeLaunch, mkTempDir } from "./_test-kit.js";

const NOW = new Date("2026-11-14T10:00:00.000Z"), at = (ms: number) => () => new Date(NOW.getTime() + ms);
const T1 = tid(1), L1 = tid(0xa1), L2 = tid(0xa2), tempDirs: string[] = [], children: ChildProcess[] = [];
let dir: string, file: string, catalogFile: string, REPO: string, store: Store, catalog: FlexibleAnswerCatalog, raw: DatabaseSync, turn: string, digest: string, refs = 0;
const gen = (name: string) => store.accountOf(name)!.generation;

beforeEach(() => {
  dir = mkTempDir(tempDirs, "so-flexible-answers-");
  file = join(dir, "orders.db"); catalogFile = `${file}.coding.sqlite`; REPO = join(dir, "app"); store = openStore(file);
  store.saveApprover("alex", "hash-a", NOW); store.saveApprover("pat", "hash-p", NOW); store.saveApprover("lee", "hash-l", NOW);
  expect(store.setAccountProjects("pat", [REPO], "alex", NOW)).toEqual({ ok: true });
  expect(store.setAccountProjects("lee", [REPO], "alex", NOW)).toEqual({ ok: true });
  setFlexibleSetting(store, true, "alex", NOW);
  ({ digest } = seedFlexibleTerms(store, REPO, "alex", NOW));
  store.handle.prepare(`INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, 'pat', ?, 'ready')`)
    .run(T1, REPO, "a".repeat(40), `refs/toolroll/threads/${T1}/base`, `/home/me/state/threads/${T1}`, NOW.toISOString());
  turn = admitBeginTurn(store, { thread: T1, starter: "pat", digest, clock: () => NOW });
  insertFakeLaunch(store, { id: L1, thread: T1, turn, pid: 2_000_001, now: NOW, updateThread: false });
  const opened = openFlexibleAnswerCatalog(store); if (!opened.ok) throw new Error(opened.message);
  catalog = opened.catalog; raw = new DatabaseSync(catalogFile);
});
afterEach(async () => {
  await Promise.all(children.splice(0).map(c => new Promise<void>(d => {
    if (c.exitCode !== null || c.signalCode !== null || c.pid === undefined) return d();
    c.once("exit", () => d()); try { process.kill(c.pid, "SIGKILL"); } catch { d(); }
  })));
  raw.close(); catalog.close(); store.close(); cleanTempDirs(tempDirs);
});

const exited = (id: string) => store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ? WHERE id = ?").run(NOW.toISOString(), id);
const pat = () => ({ kind: "person" as const, name: "pat", generation: gen("pat") });
function ask(over: Partial<FlexibleRequestInput> = {}) {
  const made = recordFlexibleRequest(store, catalog, { thread: T1, turn, connection: L1, holder: "h1", requestRef: `r-${++refs}`, kind: "permission",
    card: { title: "Allow this command?", detail: "npm test", tool: "Bash", input: "c".repeat(64), complete: true }, clock: () => NOW, ...over });
  if (!made.ok) throw new Error(`${made.reason}: ${made.message}`);
  return made;
}
function decided(over: Partial<Parameters<typeof decideFlexibleAnswer>[2]> = {}) {
  const asked = ask();
  const made = decideFlexibleAnswer(store, catalog, { request: asked.request, token: asked.token, shownDigest: asked.requestDigest, by: pat(), decision: "accept", clock: () => NOW, ...over });
  if (!made.ok) throw new Error(`${made.reason}: ${made.message}`);
  return { ...asked, decisionId: made.decisionId };
}
const frame = (ref: string, answer: FlexibleAnswerPayload) => Buffer.from(JSON.stringify({ ref, answer }));
const attemptOf = (req: string) => store.handle.prepare("SELECT attempt_id FROM thread_decision WHERE request = ?").get(req)?.["attempt_id"] ?? null;
function scripted(id = L1, over: Partial<FlexibleAnswerConnection> = {}) {
  const received: Buffer[] = [], writes: { ref: string; answer: FlexibleAnswerPayload }[] = [];
  const connection: FlexibleAnswerConnection = { id, frame, send: async bytes => {
    received.push(Buffer.from(bytes)); writes.push(JSON.parse(Buffer.from(bytes).toString("utf8")) as { ref: string; answer: FlexibleAnswerPayload });
    return { written: bytes.length, complete: true };
  }, ...over };
  return { connection, received, writes };
}
const send = (request: string, connection: FlexibleAnswerConnection, clock = () => NOW, writeMs?: number) =>
  sendFlexibleAnswer(store, catalog, { request, connection, holder: "h1", clock, ...(writeMs === undefined ? {} : { writeMs }) });
const catalogState = (r: string) => String(raw.prepare("SELECT state FROM thread_request WHERE id = ?").get(r)?.["state"]);
const mainState = (r: string) => store.handle.prepare("SELECT state FROM thread_decision WHERE request = ?").get(r)?.["state"];
const states = (r: string) => ({ catalog: catalogState(r), main: mainState(r) });
const ledger = () => store.handle.prepare("SELECT outcome, actor, source FROM action_ledger WHERE action = 'flexible answer' ORDER BY id").all().map(r => ({ ...r }));

describe("the answer's road & state machine transitions", () => {
  test("pending -> decided -> sending -> sent -> delivered with write-once ids, ledger, and question shapes/transitions", async () => {
    const asked = ask({ requestRef: "rpc-7" }); expect(states(asked.request)).toEqual({ catalog: "pending", main: undefined });
    const made = decideFlexibleAnswer(store, catalog, { request: asked.request, token: asked.token, shownDigest: asked.requestDigest, by: pat(), decision: "accept", clock: () => NOW });
    expect(made).toMatchObject({ ok: true, state: "decided" }); if (!made.ok) return;
    expect(states(asked.request)).toEqual({ catalog: "decided", main: "decided" });
    expect(raw.prepare("SELECT decision_id FROM thread_request WHERE id = ?").get(asked.request)!["decision_id"]).toBe(made.decisionId);
    expect(store.handle.prepare("SELECT decision_id, source, by, by_generation FROM thread_decision WHERE request = ?").get(asked.request)).toMatchObject({ decision_id: made.decisionId, source: "person", by: "pat", by_generation: gen("pat") });
    expect(() => raw.prepare("UPDATE thread_request SET decision_id = ? WHERE id = ?").run(tid(0xdead), asked.request)).toThrow(/written once/);
    expect(() => store.handle.prepare("UPDATE thread_decision SET decision_id = ? WHERE request = ?").run(tid(0xdead), asked.request)).toThrow(/written once/);
    const { connection, writes } = scripted(L1, { ready: async () => { expect(states(asked.request)).toEqual({ catalog: "sending", main: "sending" }); } });
    expect(await send(asked.request, connection)).toEqual({ ok: true, state: "sent", decisionId: made.decisionId });
    expect(writes).toEqual([{ ref: "rpc-7", answer: { decision: "accept" } }]);
    expect(ackFlexibleAnswer(store, catalog, { connection: L1, requestRef: "rpc-7", clock: () => NOW })).toEqual({ ok: true, delivered: true });
    expect(states(asked.request)).toEqual({ catalog: "delivered", main: "delivered" });
    expect(ledger()).toEqual([{ outcome: "intended", actor: "pat", source: "work" }, { outcome: "attempt", actor: "pat", source: "work" }, { outcome: "sent", actor: "pat", source: "work" }, { outcome: "delivered", actor: "toolroll", source: "work" }]);
    const m0 = raw.prepare("SELECT attempt_id, write_started_at FROM thread_request WHERE id = ?").get(asked.request)!;
    const m1 = store.handle.prepare("SELECT attempt_id, write_started_at FROM thread_decision WHERE request = ?").get(asked.request)!;
    expect(m0["attempt_id"]).toMatch(/^[0-9a-f]{32}$/); expect({ ...m1 }).toEqual({ ...m0 });

    const q = ask({ kind: "question", card: { title: "Need answer", questions: [{ id: "q1", question: "Which branch?" }] } });
    const qBase = { request: q.request, token: q.token, shownDigest: q.requestDigest, by: pat(), decision: "answer" as const, clock: () => NOW };
    for (const id of ["__proto__", "constructor", "prototype"]) {
      expect(recordFlexibleRequest(store, catalog, { thread: T1, turn, connection: L1, holder: "h1", requestRef: `p-${id}`, kind: "question",
        card: JSON.parse(`{"title":"W?","questions":[{"id":"${id}","question":"Branch?"}]}`), clock: () => NOW })).toMatchObject({ ok: false, reason: "invalid-request" });
    }
    for (const answers of [{ q1: { answers: [] } }, { q1: { answers: ["main"] }, q2: { answers: ["x"] } }, JSON.parse('{"__proto__":{"answers":["x"]},"q1":{"answers":["main"]}}'), Object.create({ q1: { answers: ["main"] } }), { q1: Object.create({ answers: ["main"] }) }]) {
      expect(decideFlexibleAnswer(store, catalog, { ...qBase, answers: answers as never })).toMatchObject({ ok: false, reason: "invalid-request" });
    }
    Object.defineProperty(Object.prototype, "q1", { value: { answers: ["polluted"] }, configurable: true, enumerable: false });
    try { expect(decideFlexibleAnswer(store, catalog, { ...qBase, answers: {} })).toMatchObject({ ok: false, reason: "invalid-request" }); } finally { delete (Object.prototype as Record<string, unknown>)["q1"]; }
    const dict = Object.assign(Object.create(null) as Record<string, unknown>, { q1: { answers: ["main"] } });
    expect(decideFlexibleAnswer(store, catalog, { ...qBase, answers: dict as never })).toMatchObject({ ok: true });
    expect(JSON.parse(String(raw.prepare("SELECT answer FROM thread_request WHERE id = ?").get(q.request)!["answer"]))).toEqual({ answers: { q1: { answers: ["main"] } } });
    const perm = ask();
    expect(decideFlexibleAnswer(store, catalog, { request: perm.request, token: perm.token, shownDigest: perm.requestDigest, by: pat(), decision: "answer", answers: {}, clock: () => NOW })).toMatchObject({ ok: false, reason: "invalid-request" });

    const allowed: Record<string, string[]> = { pending: ["decided", "withdrawn"], decided: ["sending", "not-sent", "uncertain"], sending: ["not-sent", "uncertain"], "sending*": ["sent", "uncertain"], sent: ["delivered", "uncertain"], delivered: [], "not-sent": [], uncertain: [], withdrawn: [] };
    const targets = ["pending", "decided", "sending", "sent", "delivered", "not-sent", "uncertain", "withdrawn"];
    const fin = (s: string) => !["pending", "decided", "sending", "sending*", "sent"].includes(s), att = (s: string) => ["sending*", "sent", "delivered"].includes(s);
    for (const from of Object.keys(allowed)) for (const to of targets.filter(o => o !== from.replace("*", ""))) {
      const id = tid(0x5000 + ++refs), s = from.replace("*", ""), dec = s === "pending" || s === "withdrawn" ? null : tid(0x6000 + refs);
      raw.prepare(`INSERT INTO thread_request (id, thread, turn, connection_id, holder, owner, owner_generation, request_ref, kind, card, request_digest, token_digest, state, decision_id, source, decision, answer, payload_digest, decided_by, decided_at, attempt_id, write_started_at, created_at, sent_at, ended_at) VALUES (?, ?, ?, ?, 'h1', 'pat', 1, ?, 'permission', '{"title":"x"}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, T1, turn, L1, `m-${id}`, "1".repeat(64), id.padEnd(64, "0"), s, ...(dec === null ? [null, null, null, null, null, null, null] : [dec, "person", "accept", '{"decision":"accept"}', "2".repeat(64), "pat", NOW.toISOString()]), att(from) ? tid(0x7000 + refs) : null, att(from) ? NOW.toISOString() : null, NOW.toISOString(), s === "sent" || s === "delivered" ? NOW.toISOString() : null, fin(s) ? NOW.toISOString() : null);
      const move = () => to === "decided"
        ? raw.prepare(`UPDATE thread_request SET state = 'decided', decision_id = ?, source = 'person', decision = 'accept', answer = '{"decision":"accept"}', payload_digest = ?, decided_by = 'pat', decided_at = ? WHERE id = ?`).run(dec ?? tid(0x8000 + refs), "2".repeat(64), NOW.toISOString(), id)
        : raw.prepare("UPDATE thread_request SET state = ?, ended_at = ?, sent_at = COALESCE(sent_at, ?) WHERE id = ?").run(to, fin(to) ? NOW.toISOString() : null, to === "sent" || to === "delivered" ? NOW.toISOString() : null, id);
      if (allowed[from]!.includes(to)) expect(move, `${from}->${to}`).not.toThrow(); else expect(move, `${from}->${to}`).toThrow();
    }
    for (const from of Object.keys(allowed).filter(o => o !== "pending" && o !== "withdrawn")) {
      for (const to of targets.filter(o => o !== from.replace("*", "") && o !== "pending" && o !== "withdrawn")) {
        const r = tid(0x9000 + ++refs);
        store.handle.prepare(`INSERT INTO thread_decision (decision_id, thread, turn, request, request_ref, source, decision, request_digest, payload_digest, connection_id, state, at, by, by_generation, state_at) VALUES (?, ?, ?, ?, 'r', 'person', 'accept', ?, ?, ?, 'decided', ?, 'pat', 1, ?)`).run(r, T1, turn, r, "1".repeat(64), "2".repeat(64), L1, NOW.toISOString(), NOW.toISOString());
        for (const step of ({ decided: [], sending: ["sending"], "sending*": ["sending", "!"], sent: ["sending", "!", "sent"], delivered: ["sending", "!", "sent", "delivered"], "not-sent": ["not-sent"], uncertain: ["uncertain"] } as Record<string, string[]>)[from]!) {
          if (step === "!") store.handle.prepare("UPDATE thread_decision SET attempt_id = ?, write_started_at = ? WHERE request = ?").run(tid(0xa000 + refs), NOW.toISOString(), r);
          else store.handle.prepare("UPDATE thread_decision SET state = ? WHERE request = ?").run(step, r);
        }
        const move = () => store.handle.prepare("UPDATE thread_decision SET state = ? WHERE request = ?").run(to, r);
        if (allowed[from]!.includes(to)) expect(move).not.toThrow(); else expect(move).toThrow();
      }
    }
    const d1 = decided();
    expect(() => raw.prepare("UPDATE thread_request SET attempt_id = ?, write_started_at = ? WHERE id = ?").run(tid(0xb001), NOW.toISOString(), d1.request)).toThrow(/only moves forward/);
    expect(() => store.handle.prepare("UPDATE thread_decision SET attempt_id = ?, write_started_at = ? WHERE request = ?").run(tid(0xb001), NOW.toISOString(), d1.request)).toThrow(/only moves forward/);
  });
});

describe("token replay, bindings, cancellation, ack/recovery, crashes & catalog safety", () => {
  test("single-use token, card digest, non-person, scope completeness, policy/provider, and wrong owner/connection/holder", async () => {
    const asked = ask(), ans = { request: asked.request, token: asked.token, shownDigest: asked.requestDigest, by: pat(), decision: "accept" as const, clock: () => NOW };
    expect(decideFlexibleAnswer(store, catalog, { ...ans, shownDigest: "3".repeat(64) })).toMatchObject({ ok: false, reason: "card-changed" });
    for (const kind of ["model", "lead", "agent", "policy"]) expect(decideFlexibleAnswer(store, catalog, { ...ans, by: { ...pat(), kind } as never })).toMatchObject({ ok: false, reason: "not-a-person" });
    expect(decideFlexibleAnswer(store, catalog, ans)).toMatchObject({ ok: true });
    expect(decideFlexibleAnswer(store, catalog, ans)).toMatchObject({ ok: false, reason: "already-answered", state: "decided" });
    const other = ask();
    expect(decideFlexibleAnswer(store, catalog, { ...ans, request: other.request })).toMatchObject({ ok: false, reason: "token-mismatch" });
    expect(decideFlexibleAnswer(store, catalog, { ...ans, request: other.request, token: "0".repeat(64), shownDigest: other.requestDigest })).toMatchObject({ ok: false, reason: "token-mismatch" });
    const { connection, writes } = scripted();
    expect(await send(asked.request, connection)).toMatchObject({ ok: true, state: "sent" });
    expect(await send(asked.request, connection)).toMatchObject({ ok: false, reason: "already-answered", state: "sent" });
    expect(writes).toHaveLength(1); expect(Number(store.handle.prepare("SELECT COUNT(*) AS n FROM thread_decision").get()!["n"])).toBe(1);
    expect(JSON.stringify(raw.prepare("SELECT * FROM thread_request").all())).not.toContain(asked.token);

    for (const complete of [false, undefined]) {
      const inc = ask({ card: { title: "Cmd?", detail: "echo 0 …", tool: "Bash", input: "c".repeat(64), ...(complete === undefined ? {} : { complete }) } });
      expect(decideFlexibleAnswer(store, catalog, { request: inc.request, token: inc.token, shownDigest: inc.requestDigest, by: pat(), decision: "accept", clock: () => NOW })).toMatchObject({ ok: false, reason: "scope-unshown" });
      expect(decideFlexibleAnswer(store, catalog, { request: inc.request, token: inc.token, shownDigest: inc.requestDigest, by: pat(), decision: "decline", clock: () => NOW })).toMatchObject({ ok: true });
    }
    const baseReq = { thread: T1, turn, connection: L1, holder: "h1", requestRef: "s", kind: "permission" as const, clock: () => NOW };
    for (const card of [{ title: "Allow?" }, { title: "Allow?", tool: "Bash" }, { title: "Allow?", input: "c".repeat(64) }, { title: "Allow?", tool: "Bash", input: "short" }]) {
      expect(recordFlexibleRequest(store, catalog, { ...baseReq, card })).toMatchObject({ ok: false, reason: "invalid-request" });
    }
    expect(recordFlexibleRequest(store, catalog, { ...baseReq, holder: "h2", card: { title: "Allow?", tool: "Bash", input: "c".repeat(64), complete: true } })).toMatchObject({ ok: false, reason: "turn-changed" });
    expect(recordFlexibleRequest(store, catalog, { ...baseReq, connection: L2, card: { title: "Allow?", tool: "Bash", input: "c".repeat(64), complete: true } })).toMatchObject({ ok: false, reason: "connection-changed" });

    const pol = ask();
    expect(decideFlexibleAnswerByPolicy(store, catalog, { request: pol.request, rule: "allow-all" as never, clock: () => NOW })).toMatchObject({ ok: false, reason: "invalid-request" });
    expect(decideFlexibleAnswerByPolicy(store, catalog, { request: pol.request, rule: "no-channel", clock: () => NOW })).toMatchObject({ ok: true });
    expect((await send(pol.request, scripted().connection)).ok).toBe(true);
    expect(recordFlexibleProviderDecision(store, { thread: T1, turn, connection: L1, holder: "h1", requestRef: "toolu_5", decision: "accept", provider: "claude", clock: () => NOW })).toMatchObject({ ok: true });
    expect(recordFlexibleProviderDecision(store, { thread: T1, turn, connection: L2, holder: "h1", requestRef: "toolu_6", decision: "accept", provider: "claude", clock: () => NOW })).toMatchObject({ ok: false, reason: "connection-changed" });

    const a = ask(), d1 = decided(), d2 = decided(), aQueued = decided();
    expect(decideFlexibleAnswer(store, catalog, { request: a.request, token: a.token, shownDigest: a.requestDigest, by: { kind: "person", name: "lee", generation: gen("lee") }, decision: "accept", clock: () => NOW })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(decideFlexibleAnswer(store, catalog, { request: a.request, token: a.token, shownDigest: a.requestDigest, by: { kind: "person", name: "pat", generation: gen("pat") - 1 }, decision: "accept", clock: () => NOW })).toMatchObject({ ok: false, reason: "stale-generation" });
    expect(await send(d1.request, scripted(L2).connection)).toMatchObject({ ok: false, reason: "connection-changed", state: "not-sent" });
    expect(await sendFlexibleAnswer(store, catalog, { request: d2.request, connection: scripted().connection, holder: "h2", clock: () => NOW })).toMatchObject({ ok: false, reason: "connection-changed" });
    const sQ = scripted(L1, { ready: async () => { exited(L1); } });
    expect(await send(aQueued.request, sQ.connection)).toMatchObject({ ok: false, reason: "connection-changed", state: "not-sent" });
    expect(sQ.writes).toEqual([]);
  });

  test.each([
    ["generation", () => { store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'pat'").run(); }, "stale-generation"],
    ["turn", () => { finishFlexibleTurn(store, { turn, holder: "h1", outcome: "finished", usage: null, clock: () => NOW }); }, "turn-changed"],
    ["connection", () => { exited(L1); }, "connection-changed"],
    ["access", () => { expect(store.setAccountProjects("pat", [join(dir, "other")], "alex", NOW)).toEqual({ ok: true }); }, "turn-changed"],
    ["terms", () => { store.handle.prepare("UPDATE flexible_terms SET ended_at = ?, ended_by = 'alex', end_reason = 'off' WHERE ended_at IS NULL").run(NOW.toISOString()); }, "authority-changed"],
    ["level", () => { store.handle.prepare("INSERT INTO flexible_thread_level (thread, level, set_by, set_at) VALUES (?, 'auto', 'pat', ?)").run(T1, NOW.toISOString()); }, "authority-changed"],
    ["thread", () => { store.handle.prepare("UPDATE flexible_thread SET state = 'removing' WHERE id = ?").run(T1); }, "thread-changed"],
  ] as [string, () => void, string][])("binding re-checked before decision, before write, and while queued: %s", async (_w, change, reason) => {
    const a1 = ask(), genPat = gen("pat"), a2 = decided(), a3 = decided(); change();
    expect(decideFlexibleAnswer(store, catalog, { request: a1.request, token: a1.token, shownDigest: a1.requestDigest, by: { kind: "person", name: "pat", generation: genPat }, decision: "accept", clock: () => NOW })).toMatchObject({ ok: false, reason });
    const s2 = scripted(); expect(await send(a2.request, s2.connection)).toMatchObject({ ok: false, reason, state: "not-sent" });
    expect(s2.writes).toEqual([]); expect(states(a2.request)).toEqual({ catalog: "not-sent", main: "not-sent" });
    const s3 = scripted(L1, { ready: async () => {} }); expect(await send(a3.request, s3.connection)).toMatchObject({ ok: false, reason, state: "not-sent" });
    expect(s3.writes).toEqual([]);
  });

  test("cancel, racing cancel, revocation, ack timeout, exit uncertainty, tool correlation, recovery & failure modes", async () => {
    const c1 = decided();
    expect(cancelFlexibleAnswer(store, catalog, { request: c1.request, by: { kind: "person", name: "lee", generation: gen("lee") }, clock: () => NOW })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(cancelFlexibleAnswer(store, catalog, { request: c1.request, by: pat(), clock: () => NOW })).toEqual({ ok: true, state: "not-sent" });
    expect(await send(c1.request, scripted().connection)).toMatchObject({ ok: false, state: "not-sent" });

    const c2 = decided(); let raced: unknown;
    expect(await send(c2.request, scripted(L1, { ready: async () => { raced = cancelFlexibleAnswer(store, catalog, { request: c2.request, by: pat(), clock: () => NOW }); } }).connection)).toMatchObject({ ok: false, reason: "not-sent", state: "not-sent" });
    expect(raced).toEqual({ ok: true, state: "not-sent" });

    const c3 = decided(); let lost: unknown;
    expect(await send(c3.request, scripted(L1, { send: async bytes => { lost = cancelFlexibleAnswer(store, catalog, { request: c3.request, by: pat(), clock: () => NOW }); return { written: bytes.length, complete: true }; } }).connection)).toMatchObject({ ok: true, state: "sent" });
    expect(lost).toMatchObject({ ok: false, reason: "too-late", state: "sending" });
    ackFlexibleAnswer(store, catalog, { connection: L1, requestRef: String(raw.prepare("SELECT request_ref FROM thread_request WHERE id = ?").get(c3.request)!["request_ref"]), clock: () => NOW });

    const pending = ask(), waiting = decided(), sent = decided();
    expect(await send(sent.request, scripted().connection)).toMatchObject({ ok: true });
    expect(revokeFlexibleAnswers(store, catalog, { thread: T1, turn, reason: "the turn ended", clock: () => NOW })).toEqual({ ok: true, withdrawn: 1, notSent: 1 });
    expect(states(pending.request)).toEqual({ catalog: "withdrawn", main: undefined }); expect(states(waiting.request)).toEqual({ catalog: "not-sent", main: "not-sent" });

    expect(expireFlexibleAnswers(store, catalog, { clock: at(FLEXIBLE_ANSWER_ACK_MS - 1) })).toEqual({ ok: true, uncertain: 0 });
    expect(expireFlexibleAnswers(store, catalog, { clock: at(FLEXIBLE_ANSWER_ACK_MS) })).toEqual({ ok: true, uncertain: 1 });
    expect(states(sent.request)).toEqual({ catalog: "uncertain", main: "uncertain" });
    expect(ackFlexibleAnswer(store, catalog, { connection: L1, requestRef: String(raw.prepare("SELECT request_ref FROM thread_request WHERE id = ?").get(sent.request)!["request_ref"]), clock: at(FLEXIBLE_ANSWER_ACK_MS + 1) })).toEqual({ ok: true, delivered: false });

    const a1 = ask({ correlation: "toolu_1" }), a2 = ask({ correlation: "toolu_1" });
    for (const o of [a1, a2]) { decideFlexibleAnswer(store, catalog, { request: o.request, token: o.token, shownDigest: o.requestDigest, by: pat(), decision: "accept", clock: () => NOW }); await send(o.request, scripted().connection); }
    expect(noteFlexibleToolActivity(store, catalog, { connection: L1, turn, correlation: "toolu_1", clock: () => NOW })).toEqual({ ok: true, delivered: null, matched: 2 });
    const only = ask({ correlation: "toolu_9" });
    decideFlexibleAnswer(store, catalog, { request: only.request, token: only.token, shownDigest: only.requestDigest, by: pat(), decision: "accept", clock: () => NOW });
    await send(only.request, scripted().connection);
    expect(noteFlexibleToolActivity(store, catalog, { connection: L1, turn, correlation: "toolu_9", clock: () => NOW })).toEqual({ ok: true, delivered: only.request, matched: 1 });
    expect(states(only.request)).toEqual({ catalog: "delivered", main: "delivered" });
    exited(L1);
    expect(expireFlexibleAnswers(store, catalog, { clock: at(1) })).toEqual({ ok: true, uncertain: 2 });
  });

  test("recovery, partial writes, deadline timeouts, and cross-store disagreement", async () => {
    void send(decided().request, scripted(L1, { ready: () => new Promise<void>(() => {}) }).connection);
    await Promise.resolve();
    const pend = ask(), orphan = ask();
    store.handle.prepare(`INSERT INTO thread_decision (decision_id, thread, turn, request, request_ref, source, decision, request_digest, payload_digest, connection_id, state, at, by, by_generation, state_at) VALUES (?, ?, ?, ?, 'o', 'person', 'accept', ?, ?, ?, 'decided', ?, 'pat', ?, ?)`).run(tid(0xc0ffee), T1, turn, orphan.request, orphan.requestDigest, "2".repeat(64), L1, NOW.toISOString(), gen("pat"), NOW.toISOString());
    expect(recoverFlexibleAnswersOf(store, catalog, { holder: "h1", clock: at(5) })).toEqual({ ok: true, withdrawn: 2, uncertain: 1, notSent: 1 });
    expect(states(pend.request)).toEqual({ catalog: "withdrawn", main: undefined });
    expect(states(orphan.request)).toEqual({ catalog: "withdrawn", main: "not-sent" });

    expect(await send(decided().request, { id: L1, frame, send: async bytes => { if (bytes.length > 0) throw new Error("EPIPE"); return { written: 0, complete: false }; } })).toMatchObject({ ok: false, reason: "uncertain", state: "uncertain" });
    expect(await send(decided().request, { id: L1, frame, send: async () => ({ written: 0, complete: false }) })).toMatchObject({ ok: false, state: "uncertain" });
    expect(await send(decided().request, { id: L1, frame: () => { throw new Error("bad"); }, send: async b => ({ written: b.length, complete: true }) })).toMatchObject({ ok: false, state: "not-sent" });
    let aborted = false;
    expect(await send(decided().request, { id: L1, frame, send: (_b, { signal }) => { signal.addEventListener("abort", () => { aborted = true; }); return new Promise(() => {}); } }, () => NOW, 120)).toMatchObject({ ok: false, state: "uncertain" });
    expect(aborted).toBe(true);

    const disagreed = decided();
    raw.exec("DROP TRIGGER thread_request_moves");
    raw.prepare(`UPDATE thread_request SET answer = '{"decision":"decline"}' WHERE id = ?`).run(disagreed.request);
    expect(await send(disagreed.request, scripted().connection)).toMatchObject({ ok: false, reason: "stores-disagree", state: "not-sent" });
    expect(mainState(disagreed.request)).toBe("not-sent");
  });

  test.each([
    ["after catalog attempt, before main", "frame", "UPDATE thread_decision SET attempt_id", 1, 0],
    ["after catalog attempt, all main failing", "frame", "UPDATE thread_decision", Infinity, 0],
    ["after bytes, before catalog outcome", "send", "UPDATE thread_request SET state = 'sent'", 1, 1],
    ["after bytes, all catalog failing", "send", "UPDATE thread_request", Infinity, 1],
    ["between catalog and main outcome", "send", "UPDATE thread_decision SET state = ?, state_at = ?, detail = ? WHERE id = ? AND attempt_id", 1, 1],
    ["between catalog and main outcome, all failing", "send", "UPDATE thread_decision", Infinity, 1],
  ] as const)("DB failure %s ends uncertain without resend", async (_w, armAt, match, times, bytes) => {
    const asked = decided(), real = DatabaseSync.prototype.prepare; let armed = false, left: number = times, sentCount = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (armed && left > 0 && sql.includes(match)) { left--; throw new Error("injected"); }
      return real.call(this, sql);
    } as never);
    let res: unknown;
    try { res = await send(asked.request, { id: L1, frame: (r, a) => { if (armAt === "frame") armed = true; return frame(r, a); }, send: async s => { sentCount++; if (armAt === "send") armed = true; return { written: s.length, complete: true }; } }); } finally { spy.mockRestore(); }
    expect(res).toMatchObject({ ok: false, state: "uncertain" }); expect(sentCount).toBe(bytes);
    expireFlexibleAnswers(store, catalog, { clock: at(FLEXIBLE_ANSWER_WRITE_MS + 1) });
    expect(states(asked.request)).toEqual({ catalog: "uncertain", main: "uncertain" });
    expect(cancelFlexibleAnswer(store, catalog, { request: asked.request, by: pat(), clock: () => NOW })).toMatchObject({ ok: false, reason: "too-late" });
    const again = scripted(); expect(await send(asked.request, again.connection)).toMatchObject({ ok: false }); expect(again.received).toEqual([]);
  });

  test.each([["after-bytes", 1], ["before-bytes", 0]] as const)("killed child (%s) recovers to uncertain without resend", async (mode, bytes) => {
    const asked = decided(), receiver = join(dir, `recv-${mode}.bin`), root = join(dir, `w-${mode}`); mkdirSync(root); const world = isolatedEnvironment({ root, outer: process.env }); ownRoot(root);
    const job = { file, request: asked.request, connection: L1, now: NOW.toISOString(), receiver, mode, modules: { store: new URL("../store.ts", import.meta.url).href, answers: new URL("./answers.ts", import.meta.url).href } };
    const code = await new Promise<number | null>((resolve, reject) => execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CRASH, JSON.stringify(job)], { cwd: fileURLToPath(new URL("../..", import.meta.url)), env: checkedEnv(world.env), timeout: 60_000 }, (e, _o, err) => e === null ? reject(new Error(`not killed: ${err}`)) : resolve(typeof e.code === "number" ? e.code : null)));
    expect(code).toBe(9);
    expect(existsSync(receiver) ? JSON.parse(readFileSync(receiver, "utf8")) : null).toEqual(bytes === 1 ? { ref: expect.any(String), answer: { decision: "accept" } } : null);
    expect(recoverFlexibleAnswersOf(store, catalog, { holder: "h1", clock: at(5) })).toMatchObject({ ok: true, uncertain: 1 });
    expect(states(asked.request)).toEqual({ catalog: "uncertain", main: "uncertain" });
    const again = scripted(); expect(await send(asked.request, again.connection)).toMatchObject({ ok: false, state: "uncertain" }); expect(again.received).toEqual([]);
  }, 90_000);

  test("two processes racing send + blocked pipe + catalog path safety", async () => {
    const asked = decided(), root = join(dir, "race"); mkdirSync(root); const world = isolatedEnvironment({ root, outer: process.env }), go = join(dir, "go"); ownRoot(root);
    const runs = ["one", "two"].map(name => {
      const job = { file, request: asked.request, connection: L1, now: NOW.toISOString(), receiver: join(dir, `r-${name}.bin`), ready: join(dir, `ready-${name}`), go, modules: { store: new URL("../store.ts", import.meta.url).href, answers: new URL("./answers.ts", import.meta.url).href } };
      let child: ChildProcess | undefined;
      const done = new Promise<{ result: { ok: boolean; reason?: string; state?: string } } | { error: Error }>(resolve => {
        child = execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", RACE_SEND, JSON.stringify(job)], { cwd: fileURLToPath(new URL("../..", import.meta.url)), env: checkedEnv(world.env), timeout: 60_000 },
          (e, out, err) => resolve(e === null ? { result: JSON.parse(out) as { ok: boolean; reason?: string; state?: string } } : { error: new Error(`${e.message}\n${err}`) }));
      });
      children.push(child!); return { job, done };
    });
    await until(() => runs.every(o => existsSync(o.job.ready)), "both ready", 75_000); writeFileSync(go, "");
    const results = (await Promise.all(runs.map(o => o.done))).map(o => { if ("error" in o) throw o.error; return o.result; });
    expect(results.filter(o => o.ok)).toEqual([{ ok: true, state: "sent", decisionId: asked.decisionId }]);
    expect(results.filter(o => !o.ok)).toEqual([expect.objectContaining({ ok: false, reason: "already-answered" })]);

    const reader = spawn("/bin/sleep", ["30"], { stdio: ["pipe", "ignore", "ignore"], env: {} }); children.push(reader); reader.stdin!.on("error", () => {});
    const pipeAsked = decided(), other = ask(), sender = streamAnswerSender(reader.stdin!); if (typeof sender !== "function") throw new Error(sender.message);
    const sending = send(pipeAsked.request, { id: L1, frame: () => Buffer.alloc(1_000_000, 0x61), send: sender }, () => NOW, 1200);
    await until(() => attemptOf(pipeAsked.request) !== null, "attempt committed");
    const second = openStore(file), secondCat = openFlexibleAnswerCatalog(second); if (!secondCat.ok) throw new Error(secondCat.message);
    try { expect(revokeFlexibleAnswers(second, secondCat.catalog, { thread: T1, turn, reason: "ended", clock: () => NOW })).toEqual({ ok: true, withdrawn: 1, notSent: 0 }); expect(catalogState(other.request)).toBe("withdrawn"); } finally { secondCat.catalog.close(); second.close(); }
    expect(await sending).toMatchObject({ ok: false, reason: "uncertain", state: "uncertain" });

    expect(catalog.file).toBe(catalogFile);
    const mem = openStore(":memory:"); expect(openFlexibleAnswerCatalog(mem)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); mem.close();
    const mk = () => { const f = join(dir, `o-${++refs}`); mkdirSync(f); return { store: openStore(join(f, "orders.db")), cat: join(f, "orders.db.coding.sqlite"), f }; };
    for (const plant of [
      (a: { cat: string; f: string }) => symlinkSync(join(a.f, "elsewhere.sqlite"), a.cat),
      (a: { cat: string; f: string }) => symlinkSync(join(a.f, "elsewhere-wal"), `${a.cat}-wal`),
      (a: { cat: string; f: string }) => { writeFileSync(join(a.f, "twin"), "", { mode: 0o600 }); linkSync(join(a.f, "twin"), a.cat); },
      (a: { cat: string }) => { writeFileSync(a.cat, ""); chmodSync(a.cat, 0o644); },
      (a: { f: string }) => chmodSync(a.f, 0o770),
    ]) { const a = mk(); plant(a); expect(openFlexibleAnswerCatalog(a.store)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); chmodSync(a.f, 0o700); a.store.close(); }
    const me = process.getuid!(), pretend = vi.spyOn(process, "getuid").mockReturnValue(me + 1000);
    const aUid = mk(); try { expect(openFlexibleAnswerCatalog(aUid.store)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); } finally { pretend.mockRestore(); aUid.store.close(); }
    const aSwap = mk(); renameSync(aSwap.f, `${aSwap.f}-m`); symlinkSync(`${aSwap.f}-m`, aSwap.f); expect(openFlexibleAnswerCatalog(aSwap.store)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); aSwap.store.close();
    const inTh = join(dir, "threads", "c".repeat(32), "state"); mkdirSync(inTh, { recursive: true, mode: 0o700 });
    const sTh = openStore(join(inTh, "orders.db")); expect(openFlexibleAnswerCatalog(sTh)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); sTh.close();
    if (process.platform === "darwin") {
      const aAcl = mk(); expect(spawnSync("/bin/chmod", ["+a", "group:everyone allow add_file,write", aAcl.f]).status).toBe(0);
      try { expect(openFlexibleAnswerCatalog(aAcl.store)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); } finally { spawnSync("/bin/chmod", ["-N", aAcl.f]); aAcl.store.close(); }
    }
    const aWal = mk(), realExec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      const r = realExec.call(this, sql);
      if (sql.startsWith("PRAGMA journal_mode=WAL") && !existsSync(`${aWal.cat}-journal`)) symlinkSync(join(aWal.f, "elsewhere-journal"), `${aWal.cat}-journal`);
      return r;
    } as never);
    try { expect(openFlexibleAnswerCatalog(aWal.store)).toMatchObject({ ok: false, reason: "catalog-unsafe" }); } finally { spy.mockRestore(); aWal.store.close(); }
  }, 90_000);
});

const RACE_SEND = `const j=JSON.parse(process.argv.at(-1));const{existsSync,writeFileSync}=await import("node:fs");const{openStore}=await import(j.modules.store);const{openFlexibleAnswerCatalog,sendFlexibleAnswer}=await import(j.modules.answers);const store=openStore(j.file),o=openFlexibleAnswerCatalog(store);writeFileSync(j.ready,"");while(!existsSync(j.go))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);const r=await sendFlexibleAnswer(store,o.catalog,{request:j.request,holder:"h1",clock:()=>new Date(j.now),connection:{id:j.connection,frame:(ref,answer)=>Buffer.from(JSON.stringify({ref,answer})),send:async b=>{writeFileSync(j.receiver,b);return{written:b.length,complete:true};}}});o.catalog.close();store.close();process.stdout.write(JSON.stringify(r));`;
const CRASH = `const j=JSON.parse(process.argv.at(-1));const{writeFileSync}=await import("node:fs");const{openStore}=await import(j.modules.store);const{openFlexibleAnswerCatalog,sendFlexibleAnswer}=await import(j.modules.answers);const store=openStore(j.file),o=openFlexibleAnswerCatalog(store);await sendFlexibleAnswer(store,o.catalog,{request:j.request,holder:"h1",clock:()=>new Date(j.now),connection:{id:j.connection,frame:(ref,answer)=>Buffer.from(JSON.stringify({ref,answer})),send:async b=>{if(j.mode==="after-bytes")writeFileSync(j.receiver,b);process.exit(9);}}});`;
