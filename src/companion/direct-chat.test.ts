import { getPasskeyChallenge } from "./store.js";
import { phoneNeedsCount } from "./counts.js";
import { recordThreadOpening } from "../thread-opening.js";
import { phoneParams } from "./phone-policy.js";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";
import { PersonalQueue } from "../lead-queue.js";
import { createCompanionChat } from "./chat.js";
import { withActor } from "../actor.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "../agent-thread/_test-kit.js";
import { followUp } from "../agent-thread/chat-queue.js";
import { DirectChatHost, writeDirectChatLogFixture } from "../agent-thread/direct-host.js";
import { makeTurnSpec } from "../../test/claude-chat.js";
import { changeTurbo,recordStep } from "../turbo.js";
import { parkSecret } from "../agent-thread/secret-request.js";
import { dispatchDirectCard, settleInterruptedDirectCards } from "../direct-chat-card.js";
import { prepareSharedAction } from "../chat-actions.js";
import { confirmLeadProposal, dismissLeadProposal } from "../lead-doors.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { withRemote } from "../remote-run.js";
import { createDecisionServer, phoneDirectChatOf, phoneReadsOf, phoneTerminalAccessOf } from "../serve.js";
import { TerminalHost, type Pty, type PtySpawn } from "../live-terminal.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { canvasProjectId } from "../canvas-reads.js";
import { canvasIdKey } from "./canvas.js";
import type { ServerRuntime } from "../server/runtime.js";
import { addApprover } from "../scope.js";
import { openStore, recordDirectChatTools, type Store } from "../store.js";
import { createCompanionActions } from "./actions.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { createCompanionDirectChat, directThreadRoom, type CompanionDirectChat, type CompanionDirectChatSessionViews } from "./direct-chat.js";
import { TerminalRefusal } from "./terminal-access.js";
import type { SessionViewState } from "../contracts/session-view.js";
import { activePasskeyLease, phoneSecretDigest, clearPasskeyLeases, setPasskeyApprovalWindowMinutes } from "./passkey-gate.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, getDeviceIdempotency, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const dirs: string[] = [];
const now = new Date("2026-12-01T10:00:00Z");
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let store: Store, repo: string, host: DirectChatHost, who: VerifiedApprover, phone: PairedDevicePrincipal;
let direct: CompanionDirectChat, session: number, lead: number, launches: number, visible: boolean, custody: FakeCustody;
const runtime = () => ({ store, clock: () => now, visible: (r: string | null) => visible && r === repo, managedRepos: () => [repo] });
const leadChat = () => createCompanionChat({ directChat: direct, runtime: { ...runtime(), familyOf: task => store.taskFamilyOf(task, [repo], false),
  chatEnablement: () => ({ ok: false, problem: "Not connected" } as never) },
  queue: { queue: new PersonalQueue(store), kick: () => {} }, liveTurns: new Map() });
const connect = () => createCompanionDirectChat({ runtime: runtime(), host, onMutated: () => {} });
const call = (op: string, args: Record<string, unknown> = {}) => direct.call(phone, "chat.direct." + op, args);
function draft(prompt = "Check the totals", chat?: string) {
  const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread: lead, credentialKey: "cards", reservedMicrousd: 0,
    dailyTurns: 100, weeklyCeilingMicrousd: 10000000, deadlineMs: 60000 }, now);
  if (!turn.ok) throw Error(turn.reason);
  const started = store.startLeadTurn(turn.id, now);
  if (!started.ok) throw Error("start");
  const payload = chat ? prepareSharedAction(store, who, "direct_chat_reply", { repo, prompt, chat })
    : prepareSharedAction(store, who, "direct_chat_start", { repo, prompt, provider: "codex", model: "gpt-6-astra" });
  const card = store.draftLeadProposal({ thread: lead, turn: turn.id, kind: "action", payload: { ...payload }, ceilingDigest: who.ceilingDigest }, now)!;
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Ready.", activity: "" } }, now);
  const shown = direct.card(phone, store.getLeadProposal(card)!);
  return { card, stamp: shown?.stamp, idempotencyKey: key(card) };
}
async function unlock() {
  const actions = createCompanionActions({ runtime: runtime() as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  await enrollAndUnlock(actions, phone, simulatedPasskey(), derivePasskeyUserHandle(phone.workspaceId, "alex"));
}
const projects: string[] = [];
beforeAll(() => { repo = makeGitRepo(mkTempDir(projects)); });
afterAll(() => cleanTempDirs(projects));
function setupMac() {
  const root = mkTempDir(dirs);
  store = openStore(join(root, "test.db"));
  if (!addApprover(store, "alex", now).ok) throw Error("owner");
  loadOrCreateCompanionHostKeys(store.handle, now);
  const identity = store.workspaceIdentity();
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo], "personal");
  if (!verified.ok) throw Error("standing");
  who = verified.who;
  session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "cards", ceilingMicrousd: 10000000, ceilingDigest: who.ceilingDigest, termsDigest: "cards" }, now);
  lead = store.openLeadThread("alex", who, now).thread.id;
  phone = { kind: "paired-device", deviceId: "iphone", accountName: "alex", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
  savePendingDevice(store.handle, { ...phone, deviceName: "Phone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), accountGeneration: who.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
  setPasskeyApprovalWindowMinutes(store, 15);
  visible = true;
  launches = 0;
  custody = new FakeCustody();
  host = new DirectChatHost(store, { stateRoot: join(root, "state"), custody,
    cliFence: async () => ({ unfenced: true }), chatTurnCommand: () => ({ file: "/fake/turn", args: [] }),
    bootId: () => "boot-1", locateBinary: () => "/fake/codex", spawnTurn: () => {
      const pid = fakePid(200 + ++launches);
      custody.add(pid);
      return { pid, pgid: pid, startIdentity: "s1764028800" };
    } });
  direct = connect();
}
beforeEach(setupMac);
afterEach(async () => { host.close(); await host.drainPendingCleanups(); store.close(); cleanTempDirs(dirs); });

test.each(["phone", "mac"])("a %s move checks its grant and retries a lost receipt without a second run", async mode => {
  async function paired() {
    const actions = createCompanionActions({ runtime: runtime() as CompanionReadRuntime, workspaceLabel: () => "Mac" });
    const passkey = simulatedPasskey(), principal = phone, rpc = direct;
    const handle = derivePasskeyUserHandle(principal.workspaceId, "alex");
    await enrollAndUnlock(actions, principal, passkey, handle, { coverage: 1 });
    return async (act: string, params: Record<string, unknown>, sign = false) => {
      const method = "chat.direct.move." + act;
      if (!sign) return rpc.call(principal, method, params, null, () => true);
      const body = JSON.stringify(params), salt = randomBytes(24).toString("hex");
      const digest = createHash("sha256").update([salt, method, body].join("\n")).digest("hex");
      const { challenge } = await actions.approvalChallenge(principal, { verb: "policy", action: "phone", digest }) as { challenge: string };
      const assertion = assertionPayload(passkey, challenge, handle);
      return rpc.call(principal, method, phoneParams(method, { phoneAct: { body, salt, challenge, assertion } }), null, () => true);
    };
  }
  const from = mode === "phone" ? await paired() : null;
  const made = await host.createThread({ owner: who.name, localGeneration: null, accountGeneration: who.generation,
    requestId: "a".repeat(32), repo, provider: "codex", modelId: "gpt-6-astra", prompt: "Check the totals" });
  if (!made.ok) throw Error(made.error);
  const source = host, first = store, threadId = made.thread.id, project = made.thread.project;
  writeFileSync(join(made.thread.clonePath, "review.txt"), "Check the totals again.");
  custody.kill(made.turn.pid!);
  source.reconcileRunningTurns();
  setupMac();
  try {
    store.upsertProject(repo, "Payments", now);
    function desktop(projectKey: string) {
      const principal = { ...phone, deviceId: "mac_" + projectKey + "_" + randomBytes(8).toString("hex") };
      savePendingDevice(store.handle, { ...principal, deviceName: "Book", phoneStaticPub: randomBytes(32), deviceRelayPub: randomBytes(32),
        devicePsk: randomBytes(32), accountGeneration: who.generation, createdAt: now.toISOString() });
      expect(activatePendingDevice(store, principal.deviceId, now)).toBe("activated");
      return { principal, send: (act: string, params: Record<string, unknown>) =>
        direct.call(principal, "chat.direct.move." + act, params, null, () => true) };
    }
    const mac = desktop(canvasProjectId(repo, canvasIdKey(store)));
    const to = mode === "mac" ? mac.send : await paired();
    if (mode === "mac") {
      await expect(desktop("p" + "0".repeat(16)).send("target", { project })).rejects.toThrow(/authorized/);
      await expect(mac.send("seal", { threadId })).rejects.toThrow();
    }
    const { destination } = await to("target", { project });
    const preview = source.previewMove("alex", threadId, String(destination));
    const review = from ? await from("preview", { threadId, destination }) : { ...preview, ...preview.move };
    expect(review.files).toEqual(["review.txt"]);
    const { digest, base, provider, model } = review;
    const check = { project, destination, base, provider, model, source: threadId };
    await expect(to("check", { ...check, base: "0".repeat(40) })).rejects.toThrow(/base commit/);
    expect(await to("check", check)).toEqual({ ready: true });
    if (from) await expect(from("seal", { threadId, destination, digest })).rejects.toMatchObject({ code: "passkey_step_up_required" });
    expect(source.getThreadRecord("alex", threadId)?.isLegacy).toBe(false);
    const { data } = !from ? { data: source.sealMove("alex", threadId, String(destination), String(digest), () => {}) }
      : await from("seal", { threadId, destination, digest }, true);
    expect(source.getThreadRecord("alex", threadId)?.isLegacy).toBe(true);
    if (mode === "phone") await expect(to("receive", { digest, data })).rejects.toMatchObject({ code: "passkey_step_up_required" });
    const result = await to("receive", { digest, data }, true);
    expect(result).toMatchObject({ started: true });
    const received = host.getThreadRecord("alex", String(result.threadId))!;
    expect(readFileSync(join(received.clonePath, "review.txt"), "utf8")).toBe("Check the totals again.");
    expect(await call("read", { threadId: result.threadId })).toMatchObject({
      turns: [{ prompt: "Check the totals" }, { origin: "Continued on Mac" }],
    });
    expect(await to("receive", { digest, data }, true)).toEqual(result);
    if (mode === "mac") {
      const params = { project, source: threadId, snapshot: createHash("sha256").update(JSON.stringify(preview.move)).digest("hex") };
      expect(await mac.send("read", params)).toMatchObject({ arrived: true, turns: [{ prompt: "Check the totals" }, { status: "running" }] });
      const other = desktop(canvasProjectId(repo, canvasIdKey(store)));
      expect(await other.send("read", params)).toMatchObject({ arrived: false });
      const message = { ...params, request: "b".repeat(32), message: "Show the totals by month." };
      expect(await other.send("reply", message)).toMatchObject({ arrived: false });
      await expect(mac.send("reply", { ...message, message: "/ship" })).rejects.toThrow(/plain message/);
      expect(launches).toBe(1);
      custody.kill(host.getThread("alex", received.id)!.turns.at(-1)!.pid!);
      host.reconcileRunningTurns();
      expect(await mac.send("reply", message)).toMatchObject({ arrived: true, turns: [{}, {}, { prompt: message.message }] });
      expect(await mac.send("reply", message)).toMatchObject({ arrived: true });
      revokePairedDeviceRecord(store.handle, mac.principal.deviceId, now);
      await expect(to("receive", { digest, data })).rejects.toMatchObject({ code: "standing_revoked" });
    }
    expect(launches).toBe(mode === "mac" ? 2 : 1);
    expect(host.getThread("alex", String(result.threadId))?.turns.slice(0, 2).map(t => t.userPrompt)).toEqual(["Check the totals", expect.stringContaining("Continue")]);
  } finally {
    source.close();
    await source.drainPendingCleanups();
    first.close();
  }
});

test("a paired owner can deny a step, pause while locked and resume only with sending access", async () => {
  store.upsertProject(repo, "Payments", now);
  const {threadId,turnId} = makeTurnSpec({store,repo,stateRoot:mkTempDir(dirs),binary:"/fake/claude",prompt:"Review totals"});
  changeTurbo(store,repo,"alex",now,{action:"on",selected:["read"],proved:true,version:0});
  const first = await call("read",{threadId});
  const step = recordStep(store,{threadId,turnId,repo,person:"alex"},"x","Bash",{command:"git push"},{clone:repo,cwd:repo,isDirectory:() => true,resolvePath:p => p},now);
  expect(await call("read",{threadId,version:first["version"]})).toMatchObject({guardrails:{pending:[{id:step.id,digest:step.digest}]}});
  const { opening } = await call("read", { threadId });
  const before = phoneNeedsCount(store, "alex", now);
  const viewer = { name: "alex", generation: store.accountOf("alex")!.generation };
  expect(recordThreadOpening(store, viewer, "direct:" + threadId, String(opening), now, {}, r => r === repo, () => true)?.changed).toBe(true);
  expect(phoneNeedsCount(store, "alex", now)).toBe(before - 1);
  expect(await call("list", {})).toMatchObject({ chats: [expect.objectContaining({ id: threadId, seen: true })] });
  const params = {threadId,step:step.id,digest:step.digest,decision:"deny"};
  for (const kind of ["lead","token","model"]) await expect(direct.call({...phone,kind} as PairedDevicePrincipal,"chat.direct.step",params)).rejects.toThrow();
  await expect(call("step",{...params,decision:"allow"})).rejects.toMatchObject({code:"passkey_step_up_required"});
  expect(await call("read",{threadId})).toMatchObject({guardrails:{pending:[{id:step.id,digest:step.digest}]}});
  expect(await call("step",params)).toMatchObject({ok:true});
  expect(await call("steps",{threadId})).toMatchObject({steps:[{outcome:"denied"}]});
  expect(await call("turbo",{threadId,action:"pause"})).toMatchObject({ok:true});
  await expect(call("turbo",{threadId,action:"resume"})).rejects.toMatchObject({code:"passkey_step_up_required"});
  await unlock();
  expect(await call("turbo",{threadId,action:"resume"})).toMatchObject({ok:true});
});

test("a secret card is read and answered against its own turn, and its follow-up is never sent as an empty message", async () => {
  const { threadId, turnId } = makeTurnSpec({ store, repo, stateRoot: mkTempDir(dirs), binary: "/fake/claude", prompt: "Check payments" });
  const project = makeGitRepo(mkTempDir(dirs));
  writeFileSync(join(project, ".gitignore"), ".env\n");
  writeFileSync(join(project, ".env"), "PAYMENTS_KEY=''\n");
  store.handle.prepare("UPDATE direct_chat_thread SET repo=?").run(project);
  direct = createCompanionDirectChat({ host, onMutated: () => {},
    runtime: { ...runtime(), visible: r => r === project, managedRepos: () => [project] } });
  const later = "d".repeat(32);
  const ask = (turn: string, ignored: boolean) => {
    const scope = { threadId, turnId: turn, person: "alex", repo: project, agent: "claude" };
    recordDirectChatTools(store, scope, '{"tools":[]}', now);
    expect(parkSecret(store, scope, { name: "PAYMENTS_KEY", label: "Payments key" }, now, undefined, ignored)).toMatch(/^End this turn/);
    store.handle.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=? WHERE id=?").run(now.toISOString(), turn);
    store.handle.prepare("UPDATE direct_chat_custody SET settled_at=? WHERE turn_id=?").run(now.toISOString(), turn);
  };
  ask(turnId, false);
  // The read is waiting on the first card's local facts when the next turn finishes with a card of its own.
  const reading = direct.call(phone, "chat.direct.read", { threadId }, null, () => true);
  store.handle.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at)
    VALUES (?, ?, 2, 'Check refunds', '', '', 'running', ?)`).run(later, threadId, now.toISOString());
  store.handle.prepare("INSERT INTO direct_chat_custody (turn_id) VALUES (?)").run(later);
  ask(later, true);
  expect(await reading).toMatchObject({ turns: [{ secretCard: { result: "Expired" } }, { turnId: later, secretCard: { result: null, replace: true, reuse: "Project .env" } }] });

  store.handle.prepare("UPDATE direct_chat_turn SET status='failed', user_prompt='', error_text='Connection lost' WHERE id=?").run(later);
  expect(await call("read", { threadId })).toMatchObject({ turns: [{}, { prompt: "", problem: expect.any(String), retryable: false }] });

  // A slow save can outlive the approvals window. The phone still hears that its answer was taken.
  store.handle.prepare("UPDATE direct_chat_turn SET status='completed', error_text=NULL WHERE id=?").run(later);
  const actions = createCompanionActions({ runtime: runtime() as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  const passkey = simulatedPasskey(), handle = derivePasskeyUserHandle(phone.workspaceId, "alex");
  await enrollAndUnlock(actions, phone, passkey, handle);
  host.sendMessage = async () => {
    clearPasskeyLeases(store);
    return { ok: true, created: true, turn: host.getThread("alex", threadId)!.turns[1]! };
  };
  const open = await direct.call(phone, "chat.direct.read", { threadId }, null, () => true) as { turns: { secretCard: { id: string } }[] };
  const answer = { threadId, turn: later, secretCard: open.turns[1]!.secretCard.id, destination: "decline" };
  await expect(direct.call(phone, "chat.direct.secret", answer, null, () => true)).rejects.toMatchObject({ code: "passkey_step_up_required" });
  const salt = "s".repeat(32), digest = phoneSecretDigest(salt, "chat.direct.secret", answer);
  const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "secret", digest }) as { challenge: string };
  const wrong = { ...answer, secretCard: "closed" };
  const stale = await actions.approvalChallenge(phone, { verb: "policy", action: "secret", digest: phoneSecretDigest(salt, "chat.direct.secret", wrong) }) as { challenge: string };
  await direct.call(phone, "chat.direct.secret", { ...wrong, secretProof: JSON.stringify({ challenge: stale.challenge, salt, assertion: assertionPayload(passkey, stale.challenge, handle) }) }, null, () => true);
  expect(getPasskeyChallenge(store.handle, stale.challenge)?.consumedAt).toBeNull();
  const signed = { ...answer, secretProof: JSON.stringify({ challenge, salt, assertion: assertionPayload(passkey, challenge, handle) }) };
  expect(await direct.call(phone, "chat.direct.secret", signed, null, () => true)).toMatchObject({ ok: true });
  await expect(direct.call(phone, "chat.direct.secret", signed, null, () => true)).rejects.toMatchObject({ code: "passkey_step_up_required" });
  expect(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action='chat.direct.secret proved' AND outcome='passkey'").get()?.n).toBe(1);
});

test("a pasted key spends one live proof with dispatch and a lost reply replays its receipt", async () => {
  const actions = createCompanionActions({ runtime: runtime() as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  const passkey = simulatedPasskey(), handle = derivePasskeyUserHandle(phone.workspaceId, "alex");
  await enrollAndUnlock(actions, phone, passkey, handle, { coverage: 1 });
  const { threadId } = await call("start", draft());
  const method = "chat.direct.send", salt = randomBytes(24).toString("hex");
  const message = "Use " + ["sk", "live", randomBytes(14).toString("hex")].join("_");
  const params = { message, threadId, askSecrets: true, idempotencyKey: key(42) };
  const send = (fields: Record<string, unknown>) => direct.call(phone, method, fields, null, () => true);
  const warned = await send(params) as { pastedSecret: { sendAnyway: string } };
  const confirmed = { ...params, sendAnyway: warned.pastedSecret.sendAnyway };
  await expect(send(confirmed)).rejects.toMatchObject({ code: "passkey_step_up_required" });
  const digest = phoneSecretDigest(salt, method, confirmed);
  const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "secret", digest }) as { challenge: string };
  const signed = { ...confirmed, secretProof: JSON.stringify({ salt, challenge, assertion: assertionPayload(passkey, challenge, handle) }) };
  expect(await send(signed)).toMatchObject({ ok: true, threadId });
  expect(await send(signed)).toMatchObject({ ok: true, threadId, replayed: true });
  const rows = store.handle.prepare("SELECT detail FROM action_ledger WHERE action='chat.direct.send proved'").all();
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(message);
});

test("Lead returns the complete saved proposal and a dedicated action, never a plain card tap", async () => {
  const prompt = "Review export totals.\n".repeat(130).trim();
  const card = draft(prompt);
  const chat = leadChat();
  const read = () => chat.chatRead(phone, { thread: { kind: "lead" } });
  try {
    expect(read()).toMatchObject({ messages: [{ cards: [{ id: card.card, lines: [prompt, expect.anything(), expect.anything()], direct: { stamp: card.stamp } }] }] });
    await unlock();
    const result = await call("start", card);
    expect(read()).toMatchObject({ messages: [{ cards: [{ state: "confirmed", direct: { threadId: result["threadId"] } }] }] });
  } finally { chat.close(); }
});

test("a complete, unlocked card starts once, streams changes, queues replies, and stops while locked", async () => {
  const prompt = "Check totals. ".repeat(170).trim();
  const card = draft(prompt);
  expect(direct.card(phone, store.getLeadProposal(card.card)!)).toMatchObject({ lines: [prompt, expect.any(String), expect.any(String)], stamp: expect.any(String) });
  await expect(call("start", card)).rejects.toMatchObject({ code: "passkey_step_up_required" });
  await unlock();
  expect(confirmLeadProposal(store, who, card.card, now, { via: "phone", deviceId: phone.deviceId, authority: "full" }).ok).toBe(false);
  const { threadId } = await call("start", card);
  expect(await call("start", card)).toMatchObject({ threadId, replayed: true });
  expect(launches).toBe(1);
  expect(direct.card(phone, store.getLeadProposal(card.card)!)).toMatchObject({ threadId });
  const refresh = vi.spyOn(host, "refreshDiffCache");
  const first = await call("read", { threadId });
  expect(first).toMatchObject({ running: true, turns: [{ prompt }] });
  const queries = vi.spyOn(store.handle, "prepare");
  try {
    expect(await call("read", { threadId, version: first["version"] })).toEqual({ unchanged: true });
    expect(queries.mock.calls.some(([sql]) => sql.includes("FROM lead_proposal"))).toBe(false);
  } finally { queries.mockRestore(); }
  const turn = host.getThread("alex", String(threadId))!.turns[0]!;
  writeDirectChatLogFixture(turn.logPath, [JSON.stringify({ type: "item.completed", item: { type: "agent_message", id: "answer", text: "Checking /private/notes" } })]);
  host.drainRunningTurnLogs();
  const next = await call("read", { threadId, version: first["version"] });
  expect(next).toMatchObject({ turns: [{ reply: "Checking [path]" }] });
  expect(JSON.stringify(next)).not.toContain(repo);
  expect(JSON.stringify(next)).not.toContain(turn.id);
  expect(JSON.stringify(next)).not.toMatch(/pid|session|logPath|clonePath|gitDir/i);
  store.handle.prepare("UPDATE direct_chat_turn SET assistant_text=?,byte_offset=11").run("pid: 9876 · session_id=abcd · ghp_" + "a".repeat(36));
  expect(await call("read", { threadId })).toMatchObject({ turns: [{ reply: "[sensitive text hidden]" }] });
  expect(refresh).not.toHaveBeenCalled();
  const message = { threadId, message: "Check tax too", idempotencyKey: key(55) };
  await call("send", message);
  await call("send", message);
  await expect(call("send", { ...message, message: "different" })).rejects.toMatchObject({ code: "idempotency_key_conflict" });
  const reply = draft("Check fees", String(threadId));
  await call("start", reply);
  expect(direct.card(phone, store.getLeadProposal(reply.card)!)).toMatchObject({ threadId, queued: true });
  expect(await call("read", { threadId })).toMatchObject({ waiting: "Check tax too\n\nCheck fees" });
  clearPasskeyLeases(store);
  await expect(call("send", { ...message, idempotencyKey: key(56) })).rejects.toMatchObject({ code: "passkey_step_up_required" });
  await call("stop", { threadId });
  expect(custody.signaled.length).toBeGreaterThan(0);
  expect(await call("list")).toMatchObject({ chats: [{ id: threadId }] });
});

test("starting or answering a chat keeps the phone's session open while time passes", async () => {
  await unlock();
  let ms = now.getTime();
  const clock = () => new Date(ms++);
  direct = createCompanionDirectChat({ runtime: { ...runtime(), clock }, host, onMutated: () => {} });
  const open = () => activePasskeyLease(store, phone.deviceId, "alex", clock())?.id;
  const session = open();
  expect(session).toBeTruthy();
  const { threadId } = await call("start", draft());
  expect(open()).toBe(session);
  await call("start", draft("Check refunds", String(threadId)));
  expect(open()).toBe(session);
  await call("start", draft("Check taxes"));
  expect(open()).toBe(session);
});

test("a crash between confirmation and launch resumes only that tap", async () => {
  await unlock();
  const card = draft();
  vi.spyOn(host, "createThread").mockRejectedValueOnce(Error("crash"));
  await expect(call("start", card)).rejects.toThrow("crash");
  const row = store.getLeadProposal(card.card)!;
  expect(row).toMatchObject({ state: "confirming", outcome: { deviceId: phone.deviceId } });
  expect(direct.card(phone, row)?.stamp).toBe(card.stamp);
  const other = { ...phone, deviceId: "other" };
  savePendingDevice(store.handle, { ...other, deviceName: "Second phone", phoneStaticPub: Buffer.alloc(32, 4), deviceRelayPub: Buffer.alloc(32, 5),
    devicePsk: Buffer.alloc(32, 6), accountGeneration: who.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, other.deviceId, now)).toBe("activated");
  expect(direct.card(other, row)?.lines[0]).toBe("Check the totals");
  expect(direct.card(other, row)?.stamp).toBeUndefined();
  direct = connect();
  await expect(call("start", { ...card, idempotencyKey: key(99) })).rejects.toThrow();
  const result = await call("start", card);
  expect(result["threadId"]).toBeTruthy();
  expect(launches).toBe(1);
});

test("a refused host never records a successful start or returns its internal error", async () => {
  await unlock();
  const card = draft();
  vi.spyOn(host, "createThread").mockResolvedValueOnce({ ok: false, status: 409, error: repo });
  await expect(call("start", card)).rejects.toMatchObject({ code: "refused" });
  const row = store.getLeadProposal(card.card)!;
  expect(row).toMatchObject({ state: "refused", outcome: { ok: false } });
  expect(direct.card(phone, row)).not.toHaveProperty("receipt");
  expect(JSON.stringify(row.outcome)).not.toContain(repo);
});

test("ordinary session and pid instructions start and retry without revealing identifiers", async () => {
  const prompt = "Fix the session timeout, pid file and session cookie. Check session time-out handling.";
  const card = draft(prompt);
  expect(card.stamp).toBeTruthy();
  await unlock();
  const { threadId } = await call("start", card);
  // None of these can turn up by chance in a version or a chat's id, which are random hex.
  const ids = ["pid 4194303", "session_id=wxyz", "session id sess-abc", "session thr_99", "/private/notes", key(27)];
  store.handle.prepare("UPDATE direct_chat_turn SET status='failed', assistant_text=?").run([prompt, ...ids].join(" · "));
  const read = await call("read", { threadId });
  expect(read).toMatchObject({ turns: [{ prompt, retryable: true, reply: expect.stringContaining(prompt) }] });
  for (const id of ids) expect(JSON.stringify(read)).not.toContain(id.split(/[ =]/).at(-1));
  store.handle.prepare("UPDATE direct_chat_thread SET provider='claude' WHERE id=?").run(String(threadId));
  store.handle.prepare("UPDATE direct_chat_turn SET status='interrupted' WHERE thread_id=?").run(String(threadId));
  expect(await call("read", { threadId })).toMatchObject({ turns: [{ retryable: false, problem: expect.stringMatching(/safely/) }] });
});

test("Direct Chat on a paired phone keeps the interrupted Claude reply after switching agents", async () => {
  const owner = phone.accountName;
  const made = await host.createThread({ owner, localGeneration: 1, accountGeneration: who.generation, requestId: "a".repeat(32),
    repo, provider: "claude", modelId: "sonnet", prompt: "Check the rounding on refund totals" });
  if (!made.ok) throw Error(made.error);
  const threadId = made.thread.id;
  writeDirectChatLogFixture(made.turn.logPath, [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Checking refunds." }] } })]);
  custody.kill(made.turn.pid!);
  host.reconcileRunningTurns();
  const before = await call("read", { threadId });
  expect(before).toMatchObject({ turns: [{ retryable: false, problem: expect.stringMatching(/safely/) }] });
  expect(host.switchModel({ owner, threadId, provider: "codex", modelId: "gpt-6-astra" })).toMatchObject({ ok: true, queued: false });
  const live = { state: "interrupted", problem: expect.stringMatching(/safely/) };
  expect.soft(await call("list")).toMatchObject({ chats: [{ id: threadId, live }] });
  expect(await call("read", { threadId, version: before["version"] })).toMatchObject({
    chat: { live }, turns: [{ agent: "Claude", reply: "Checking refunds.", retryable: false, problem: live.problem }],
  });
  host.close();
  host = new DirectChatHost(store, { stateRoot: host.stateRoot, custody });
  direct = connect();
  expect.soft(await call("list")).toMatchObject({ chats: [{ id: threadId, live }] });
  expect(await call("read", { threadId })).toMatchObject({
    chat: { live }, turns: [{ agent: "Claude", reply: "Checking refunds.", retryable: false, problem: live.problem }],
  });
});

test("a phone cannot change a proposal, act on hidden words, or use a dismissed card", async () => {
  await unlock();
  const card = draft();
  for (const field of ["prompt", "agent", "model", "provider", "project", "repo", "threadId"]) {
    await expect(call("start", { ...card, [field]: "other" })).rejects.toMatchObject({ code: "invalid_params" });
  }
  expect(draft("Inspect /private/notes").stamp).toBeUndefined();
  expect(draft("Check the totals. ".repeat(210) + "Inspect /private/notes").stamp).toBeUndefined();
  await expect(call("start", { ...card, stamp: "other" })).rejects.toThrow();
  dismissLeadProposal(store, who, card.card, now);
  await expect(call("start", card)).rejects.toThrow();
  expect(launches).toBe(0);
});

test.each(["removed", "revoked", "viewer", "restricted", "hidden", "dismissed", "locked"])("launch checks after async preparation: %s", async change => {
  await unlock();
  const card = draft();
  const create = host.createThread.bind(host);
  vi.spyOn(host, "createThread").mockImplementationOnce(async input => {
    await Promise.resolve();
    if (change === "removed") revokePairedDeviceRecord(store.handle, phone.deviceId, now);
    if (change === "revoked") store.handle.prepare("UPDATE approver SET revoked_at=?").run(now.toISOString());
    if (change === "viewer") store.handle.prepare("UPDATE approver SET role='viewer'").run();
    if (change === "restricted") store.handle.prepare("UPDATE approver SET projects_json='[]'").run();
    if (change === "hidden") visible = false;
    if (change === "dismissed") store.casLeadProposal(card.card, "confirming", "dismissed", "alex", {}, now);
    if (change === "locked") clearPasskeyLeases(store);
    return create(input);
  });
  await expect(call("start", card)).rejects.toThrow();
  expect(launches).toBe(0);
  expect(store.getLeadProposal(card.card)?.state).toBe(change === "dismissed" ? "dismissed" : change === "locked" ? "pending" : "refused");
  if (change === "locked") {
    await unlock();
    expect(await call("start", card)).toMatchObject({ threadId: expect.any(String) });
    expect(launches).toBe(1);
  }
});

test.each(["removed", "locked"])("the launched card settles before the phone loses its answer: %s", async change => {
  await unlock();
  const card = draft();
  const create = host.createThread.bind(host);
  vi.spyOn(host, "createThread").mockImplementationOnce(async input => {
    const result = await create(input);
    if (change === "removed") revokePairedDeviceRecord(store.handle, phone.deviceId, now);
    else clearPasskeyLeases(store);
    return result;
  });
  await expect(call("start", card)).rejects.toMatchObject({ code: change === "removed" ? "standing_revoked" : "passkey_step_up_required" });
  const threadId = host.listThreads("alex")[0]!.id;
  expect(store.getLeadProposal(card.card)).toMatchObject({ state: "confirmed", outcome: { href: `/direct-chats/${threadId}` } });
  const receipt = getDeviceIdempotency(store.handle, phone.deviceId, card.idempotencyKey);
  if (change === "removed") expect(receipt).toBeNull();
  else expect(receipt?.outcomeJson).toContain(threadId);
});

test("only the paired, live solo owner can enter, never demo or automation", async () => {
  for (const kind of ["lead", "token", "model"]) await expect(direct.call({ ...phone, kind } as PairedDevicePrincipal, "chat.direct.list", {})).rejects.toThrow();
  await expect(direct.call({ ...phone, workspaceId: "other" }, "chat.direct.list", {})).rejects.toThrow();
  await expect(withActor({ account: "alex", lead: true }, () => call("list"))).rejects.toThrow();
  await expect(withActor({ account: "alex", lead: false, grok: true }, () => call("list"))).rejects.toThrow();
  await expect(withRemote({ account: "alex", tokenName: "cli", source: "api", scope: "act", secret: "", files: {},
    allows: () => true, lens: null, noteTask: () => {} }, () => call("list"))).rejects.toMatchObject({ code: "not_allowed" });
  store.saveApprover("other", "h".repeat(64), now);
  await expect(call("list")).rejects.toThrow();
  store.handle.prepare("UPDATE approver SET revoked_at=? WHERE name='other'").run(now.toISOString());
  store.recordInstallationFact("demo", "yes", now);
  await expect(call("list")).rejects.toThrow();
});

test("a private key in a changed file never reaches the phone", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  const body = "MIIEowIBAAKCAQEA" + "q7Zx2Lm9".repeat(6);
  const dashes = "-".repeat(5);
  const show = async (lines: string[], header = "") => {
    const diffText = `diff --git a/k b/k\n--- a/k\n+++ b/k\n@@ -1,9 +1,9 @@${header}\n${lines.join("\n")}\ndiff --git a/ok b/ok\n--- a/ok\n+++ b/ok\n@@ -1 +1 @@\n-old\n+plain words\n`;
    store.handle.prepare("UPDATE direct_chat_thread SET diff_cache_json=?").run(JSON.stringify({ changedFiles: ["k", "ok"], diffText }));
    return JSON.stringify(await call("diff", { threadId }));
  };
  const short = "shortLastKeyLine==";
  for (const shown of [
    await show([`+${dashes}BEGIN RSA PRIVATE KEY${dashes}`, `+${body}`, `+${short}`, `+${dashes}END RSA PRIVATE KEY${dashes}`]),
    await show(["+PuTTY-User-Key-File-2: ssh-rsa", "+Private-Lines: 2", `+${body}`, `+${short}`]),
    await show([` ${body}`, `-${short}`, ` ${dashes}END OPENSSH PRIVATE KEY${dashes}`]),
    await show([`+${body}`], ` ${dashes}BEGIN PRIVATE KEY${dashes}`),
    await show([`+${short}`], " PuTTY-User-Key-File-2: ssh-rsa"),
    await show([`+${short}`, `-${dashes}END PGP PRIVATE KEY BLOCK${dashes}`]),
    await show(["[a line was hidden]", `+${short}`]),
    await show([`+${short}`, "+" + "word ".repeat(8100), "+Private-MAC: hidden"]),
    await show([` ${body}`, `+${body}`]),
  ]) {
    expect(shown).not.toContain("MIIEowIBAAK");
    expect(shown).not.toContain("shortLastKeyLine");
    expect(shown).toContain("plain words");
  }
  // A token the 40,000-character cut lands inside isn't recognizable: that last line isn't shown.
  const lead = "diff --git a/k b/k\n--- a/k\n+++ b/k\n@@ -1,9 +1,9 @@\n".length;
  const full = Array.from({ length: 399 }, () => `+${"word ".repeat(20).slice(0, 98)}`);
  const left = 40000 - lead - full.join("\n").length - 1 - 20;
  const cut = await show([...full, `+${"x ".repeat(100).slice(0, left - 1)}ghp_${"Ab3dE5gH9".repeat(4)}`]);
  expect(cut).toContain('"truncated":true');
  expect(cut).toContain("word word");
  expect(cut).not.toContain("ghp_");

  const chat = host.getThread(who.name, String(threadId))!;
  const turn = chat.turns[0]!;
  writeFileSync(join(chat.thread.clonePath, "notes.txt"), [
    "Round once", "/private/notes", "pid 9876", ...Array(4400).fill("pid 1"),
  ].join("\n"));
  writeFileSync(join(chat.thread.clonePath, "example.txt"), [short, dashes + "END OPENSSH PRIVATE KEY" + dashes].join("\n"));
  writeFileSync(join(chat.thread.clonePath, "example.pem"), [dashes + "BEGIN PRIVATE KEY" + dashes, short, dashes + "END PRIVATE KEY" + dashes].join("\n"));
  writeDirectChatLogFixture(turn.logPath, [JSON.stringify({ type: "turn.failed", message: "Connection lost" })]);
  custody.kill(turn.pid!);
  host.reconcileRunningTurns();
  const failed = await call("read", { threadId });
  expect(failed).toMatchObject({ turns: [{ problem: expect.any(String), failedPatch: expect.stringContaining("+Round once") }] });
  expect(JSON.stringify(failed)).not.toMatch(/shortLastKeyLine|private\/notes|pid 9876/);
  expect(failed).toMatchObject({ turns: [{ truncated: true, failedPatch: expect.stringMatching(/\+\[private\]\n… \(diff truncated\)$/) }] });
});

test("cached changes, ownership, project visibility, secrets, normal send and six writes a minute", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  store.handle.prepare("UPDATE direct_chat_thread SET diff_cache_json=?").run(JSON.stringify({ changedFiles: ["file"], diffText: "diff --git a/file b/file\n@@ -1 +1 @@\n-old\n+new\n" }));
  expect(await call("diff", { threadId })).toMatchObject({ files: [{ path: "file" }] });
  await expect(call("send", { threadId, message: "ghp_" + "a".repeat(36), idempotencyKey: key(10) })).rejects.toMatchObject({ code: "secret_in_message" });
  custody.kill(fakePid(201));
  host.reconcileRunningTurns();
  for (let n = 11; n <= 15; n++) await call("send", { threadId, message: "Next", idempotencyKey: key(n) });
  expect(launches).toBe(2);
  await expect(call("send", { threadId, message: "Next", idempotencyKey: key(16) })).rejects.toMatchObject({ code: "rate_limited" });
  await expect.soft(call("step", { threadId, step: 1, digest: "stale", decision: "deny" })).rejects.toMatchObject({ code: "rate_limited" });
  await expect.soft(call("turbo", { threadId, action: "pause" })).rejects.toMatchObject({ code: "rate_limited" });
  await call("stop", { threadId });
  expect(custody.signaled.length).toBeGreaterThan(0);
  for (const condition of ["hidden", "other owner"]) {
    visible = condition !== "hidden";
    if (visible) store.handle.prepare("UPDATE direct_chat_thread SET owner='other'").run();
    expect(await call("list")).toEqual({ chats: [] });
    for (const op of ["read", "stop", "send", "diff"]) await expect(call(op, { threadId })).rejects.toMatchObject({ code: "not_found" });
  }
});

test.each(["removed", "restarted", "active", "locked", "viewer", "hidden", "owner", "archived"])("only a live phone can dispatch a waiting message: %s", async change => {
  await unlock();
  const { threadId } = await call("start", draft());
  await call("send", { threadId, message: "Check refunds", idempotencyKey: key(20) });
  if (change === "removed") revokePairedDeviceRecord(store.handle, phone.deviceId, now);
  if (change === "locked") {
    await call("start", draft("Check tax", String(threadId)));
    clearPasskeyLeases(store);
  }
  if (change === "viewer") store.handle.prepare("UPDATE approver SET role='viewer'").run();
  if (change === "hidden") visible = false;
  if (change === "owner") store.saveApprover("other", "h".repeat(64), now);
  if (change === "restarted") {
    host.close();
    host = new DirectChatHost(store, { stateRoot: host.stateRoot, custody, bootId: () => "boot-1", testOnlyInProcessLaunch: true,
      spawnTurn: () => { launches++; throw Error("unexpected launch"); }, locateBinary: () => "/fake/codex" });
  }
  store.handle.prepare("UPDATE direct_chat_turn SET assistant_text='Done'").run();
  custody.kill(fakePid(201));
  host.reconcileRunningTurns();
  if (change === "archived") store.handle.prepare("UPDATE direct_chat_thread SET archived_at=?").run(now.toISOString());
  await host.drainPendingCleanups();
  if (change === "active" || change === "locked") {
    if (change === "locked") expect(host.getThread("alex", String(threadId))?.turns[1]?.userPrompt).toBe("Check refunds\n\nCheck tax");
    expect(launches).toBe(2);
    expect(host.getThread("alex", String(threadId))?.queuedFollowUp).toBeNull();
    return;
  }
  if (change === "archived") expect(host.queuedFollowUpShown(String(threadId))?.held).toBeTruthy();
  else expect(host.getThread("alex", String(threadId))?.queuedFollowUp?.held).toBeTruthy();
  expect(launches).toBe(1);
});

test("Stop during queued dispatch holds the reply and its Lead card", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  const reply = draft("Check refunds", String(threadId));
  await call("start", reply);
  store.handle.prepare("UPDATE direct_chat_turn SET assistant_text='Done'").run();
  custody.kill(fakePid(201));
  host.reconcileRunningTurns();
  expect(host.isTurnRunning(String(threadId))).toBe(false);
  expect(host.queuedFollowUpShown(String(threadId))?.held).toBeNull();
  const chat = leadChat();
  try {
    const room = chat.liveRoomOf(phone, null)!;
    const before = room.fingerprint();
    await call("stop", { threadId });
    await host.drainPendingCleanups();
    expect(launches).toBe(1);
    expect(room.fingerprint()).not.toBe(before);
    const card = direct.card(phone, store.getLeadProposal(reply.card)!);
    expect(card?.queued).not.toBe(true);
    expect(card).toMatchObject({ threadId, receipt: "held", held: true, problem: expect.stringMatching(/stopped/i) });
    expect(await call("read", { threadId })).toMatchObject({ running: false, waiting: "Check refunds", held: true, holdReason: card?.problem });
    expect(chat.chatRead(phone, { thread: { kind: "lead" } })).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining({ cards: [expect.objectContaining({
        id: reply.card, direct: expect.objectContaining({ held: true }), note: card?.problem,
      })] })]),
    });
  } finally { chat.close(); }
});

test.each([false, true])("a lost answer after the host starts recovers the same turn and a bounded read (startup sweep: %s)", async sweep => {
  await unlock();
  const start = draft();
  const create = host.createThread.bind(host);
  vi.spyOn(host, "createThread").mockImplementationOnce(async input => {
    const created = await create(input);
    expect(created.ok).toBe(true);
    throw Error("lost answer");
  });
  await expect(call("start", start)).rejects.toThrow("lost answer");
  direct = connect();
  if (sweep) {
    settleInterruptedDirectCards(store, now);
    expect(store.getLeadProposal(start.card)).toMatchObject({ state: "confirmed", outcome: { via: "phone", href: expect.any(String) } });
  }
  const { threadId } = await call("start", start);
  expect(launches).toBe(1);
  store.handle.prepare("UPDATE direct_chat_turn SET assistant_text=?,status='failed',error_text=?").run("\u0001".repeat(100000), repo);
  const read = await call("read", { threadId });
  expect(read).toMatchObject({ turns: [{ truncated: true, problem: expect.any(String) }] });
  expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(512 * 1024);
  expect(JSON.stringify(read)).not.toContain(repo);
});

test("the web door records the same chat for the phone and a refused reply stays refused", async () => {
  const start = draft();
  const web = (id: number) => dispatchDirectCard(store, host, who, id, now, { via: "web", authority: "full", person: true }, String(id).padStart(32, "0"), null);
  const created = await web(start.card);
  if (!created.ok) throw Error(created.said);
  expect(direct.card(phone, store.getLeadProposal(start.card)!)).toMatchObject({ threadId: created.threadId });
  const reply = draft("Check refunds", created.threadId);
  expect(await web(reply.card)).toMatchObject({ ok: false });
  expect(store.getLeadProposal(reply.card)).toMatchObject({ state: "refused", outcome: { ok: false } });
  expect(launches).toBe(1);
});

test("a web card never stays on Confirming: a restart or a crash in the host frees it", async () => {
  const web = (id: number, request: string, through: DirectChatHost | null = host) =>
    dispatchDirectCard(store, through, who, id, now, { via: "web", authority: "full", person: true }, request, null);
  const first = draft(), request = "a".repeat(32);
  const thrown = Object.assign(Object.create(host) as DirectChatHost, { createThread: () => Promise.reject(Error("boom")) });
  expect(await web(first.card, request, thrown)).toMatchObject({ ok: false });
  expect(store.getLeadProposal(first.card)).toMatchObject({ state: "refused" });

  // Stopped before the turn was saved: nothing ran, so the card waits again.
  const second = draft();
  expect(store.casLeadProposal(second.card, "pending", "confirming", "alex", { via: "web", request }, now)).toBe(true);
  expect(direct.card(phone, store.getLeadProposal(second.card)!)?.stamp).toBeUndefined();
  settleInterruptedDirectCards(store, now);
  expect(store.getLeadProposal(second.card)).toMatchObject({ state: "pending" });

  // Stopped after it was saved: the card opens that chat, and a second one is never started.
  const created = await web(second.card, request);
  if (!created.ok) throw Error(created.said);
  store.handle.prepare("UPDATE lead_proposal SET state = 'confirming', outcome_json = ? WHERE id = ?").run(JSON.stringify({ via: "web", request }), second.card);
  const before = await call("read", { threadId: created.threadId });
  expect(before).toMatchObject({ turns: [{ origin: "You" }] });
  settleInterruptedDirectCards(store, now);
  expect(await call("read", { threadId: created.threadId, version: before["version"] })).toMatchObject({ turns: [{ origin: "From Lead" }] });
  expect(store.getLeadProposal(second.card)).toMatchObject({ state: "confirmed", outcome: { href: `/direct-chats/${created.threadId}` } });
  expect(launches).toBe(1);

  // A phone's card is its own saved key's to finish.
  const third = draft();
  store.casLeadProposal(third.card, "pending", "confirming", "alex", { via: "phone", deviceId: phone.deviceId, request: "b".repeat(32) }, now);
  settleInterruptedDirectCards(store, now);
  expect(store.getLeadProposal(third.card)).toMatchObject({ state: "confirming" });
  revokePairedDeviceRecord(store.handle, phone.deviceId, now);
  settleInterruptedDirectCards(store, now);
  expect(store.getLeadProposal(third.card)).toMatchObject({ state: "pending", resolvedBy: null, resolvedAt: null, outcome: null });
});

test("the owner’s room wakes on agent output without streaming any chat content", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  const server = createDecisionServer({ store, evidenceRoot: mkTempDir(dirs), repos: [repo], clock: () => now,
    directChatSeams: { custody, bootId: () => "boot-1" } });
  const records: unknown[] = [];
  const watch = phoneReadsOf(server)!.workspaceEvents!(phone, { rooms: ["threads"] }, raw => records.push(JSON.parse(raw.toString("utf8"))), () => {});
  try {
    expect(watch.ok).toBe(true);
    const change = { k: "change", room: "threads" };
    await vi.waitFor(() => expect(records).toEqual([change]));
    const first = host.getThread("alex", String(threadId))!.turns[0]!;
    writeDirectChatLogFixture(first.logPath, ['{"type":"item.completed","item":{"type":"agent_message","text":"Private chat text"}}']);
    // Lead's own turn is what usually writes: the phone keeps its updates through it.
    withActor({ account: "alex", lead: true }, () => host.drainRunningTurnLogs());
    await vi.waitFor(() => expect(records).toEqual([change, change]));
    withActor({ account: "alex", lead: true }, () => store.handle.prepare("UPDATE direct_chat_thread SET updated_at='2027-01-01T00:00:00.000Z'").run());
    await vi.waitFor(() => expect(records).toEqual([change, change, change]));
  } finally {
    if (watch.ok) watch.unsubscribe();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a single turn can carry both a phone message and a Lead proposal", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  await call("send", { threadId, message: "Check returns", idempotencyKey: key(20) });
  const reply = draft("Compare totals", String(threadId));
  await call("start", reply);
  const origin = "You, directly and through Lead";
  expect(await call("read", { threadId })).toMatchObject({ waitingOrigin: origin });
  const first = host.getThread("alex", String(threadId))!.turns[0]!;
  writeDirectChatLogFixture(first.logPath, ['{"type":"turn.completed"}']);
  custody.kill(fakePid(201));
  host.reconcileRunningTurns();
  await host.drainPendingCleanups();
  expect(await call("read", { threadId })).toMatchObject({ turns: [{ origin: "From Lead" }, { origin, receipt: "sent" }] });
});

test("only an agent signal advances a receipt, and only its own turn can finish it", async () => {
  await unlock();
  const { threadId } = await call("start", draft());
  const room = directThreadRoom(runtime(), phone)!;
  const before = room.fingerprint();
  const reply = draft("Check refunds", String(threadId));
  await call("start", reply);
  const shown = () => direct.card(phone, store.getLeadProposal(reply.card)!);
  expect(shown()).toMatchObject({ queued: true, receipt: "sent" });
  const first = host.getThread("alex", String(threadId))!.turns[0]!;
  writeDirectChatLogFixture(first.logPath, ['{"type":"turn.completed"}']);
  custody.kill(fakePid(201));
  host.reconcileRunningTurns();
  await host.drainPendingCleanups();
  expect(shown()).toMatchObject({ receipt: "sent" });
  const second = host.getThread("alex", String(threadId))!.turns[1]!;
  const prior = await call("read", { threadId });
  expect(prior).toMatchObject({ turns: [{ origin: "From Lead", receipt: "used" }, { origin: "You, through Lead", receipt: "sent" }] });
  expect(prior).toMatchObject({ chat: { live: { state: "running", signalAt: null } } });
  writeDirectChatLogFixture(second.logPath, [JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [
    { text: "Check refunds", completed: true }, { text: "cat /private/notes ~/.ssh/id_rsa\u202e", completed: false },
  ] } }), JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", tool: "printenv SECRET_KEY" } })]);
  host.drainRunningTurnLogs();
  expect(room.fingerprint()).not.toBe(before);
  expect(shown()).toMatchObject({ receipt: "received" });
  const list = await call("list");
  expect(list).toMatchObject({ chats: [{ live: { activity: "Using a tool", steps: [
    { state: "completed" }, { state: "pending" },
  ] } }] });
  expect(JSON.stringify(list)).not.toContain("title\":\"cat");
  const opened = await call("read", { threadId });
  expect(opened).toMatchObject({ chat: { live: { steps: [{ title: "Check refunds" }, { title: "cat [path] [path]" }] } } });
  expect(JSON.stringify(list)).not.toMatch(/printenv|private|SECRET_KEY/);
  expect(await call("read", { threadId, version: prior["version"] })).toMatchObject({ turns: [{}, { receipt: "received" }] });
  for (const [status, receipt] of [["failed", "failed"], ["interrupted", "failed"], ["stopped", "stopped"], ["completed", "used"]] as const) {
    store.handle.prepare("UPDATE direct_chat_turn SET status=? WHERE id=?").run(status, second.id);
    expect(shown()).toMatchObject({ receipt });
    const ended = await call("read", { threadId });
    expect(ended).toMatchObject({ turns: [{}, { receipt }] });
    expect((ended["chat"] as { live: { steps?: unknown } }).live.steps).toBeUndefined();
  }
  visible = false;
  expect(await call("list")).toEqual({ chats: [] });
  expect(shown()?.threadId).toBeUndefined();
  const hidden = room.fingerprint();
  store.handle.prepare("UPDATE direct_chat_turn SET byte_offset=byte_offset+1").run();
  expect(room.fingerprint()).toBe(hidden);
  expect(directThreadRoom(runtime(), { ...phone, accountName: "other" })).toBeNull();
  revokePairedDeviceRecord(store.handle, phone.deviceId, now);
  expect(room.valid()).toBe(false);
  expect(room.fingerprint()).toBeNull();
});

test("sessionView surfaces pendingPrompt, waiting messages, grant gating, and passkey-verified terminal start/close", async () => {
  const passkey = simulatedPasskey();
  const userHandle = derivePasskeyUserHandle(phone.workspaceId, "alex");
  const sign = (challenge: string) => assertionPayload(passkey, challenge, userHandle);
  const actions = createCompanionActions({ runtime: runtime() as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  await enrollAndUnlock(actions, phone, passkey, userHandle);
  const { threadId } = await call("start", draft("Inspect the checkout module"));
  const tid = String(threadId);
  const terminalId = "b".repeat(32);

  let svState: SessionViewState = {
    views: ["chat", "terminal"],
    driver: "chat",
    open: false,
    terminalId: null,
    terminalUnavailableReason: null,
  };
  let grantLevel: "off" | "watch" | "control" = "control";
  let mayStart = true;
  let openShouldWait = false;
  let openCalls = 0;
  let closeCalls = 0;

  const sessionViews: CompanionDirectChatSessionViews = {
    describe: (_owner, id) => (id === tid ? svState : null),
    openTerminal: async ({ threadId: reqThread, admit, waitForTurn }) => {
      const denied = admit();
      if (denied) return { ok: false, status: 403, error: denied };
      if (openShouldWait && !waitForTurn) {
        return { ok: false, status: 409, waiting: true, error: "Waiting for the current reply to finish before opening the terminal." };
      }
      openCalls += 1;
      svState = { views: ["chat", "terminal"], driver: "terminal", open: true, terminalId, terminalUnavailableReason: null };
      return { ok: true, terminalId, threadId: reqThread, alreadyOpen: false, state: svState };
    },
    closeTerminal: async () => {
      closeCalls += 1;
      svState = { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null };
      return { ok: true, closed: true };
    },
  };
  const fakeAccess = {
    read: (_p: PairedDevicePrincipal, route: string | null, id: string) => {
      if (grantLevel === "off" || route === "https://wrong.relay") throw new TerminalRefusal("not_found");
      return {
        repo, id, name: "shop", principal: "p".repeat(64), generation: who.generation,
        level: grantLevel, relay: null, approvedRelay: null, inherited: false, revision: 1, mayStart,
      };
    },
    policy: () => "policy-1",
  };
  const dual = createCompanionDirectChat({
    runtime: runtime(), host, onMutated: () => {}, sessionViews, terminalAccess: fakeAccess, workspaceLabel: () => "Studio",
  });

  // 1. Grant gating: off hides terminal even when open; watch allows viewing when open, not starting when closed.
  grantLevel = "off";
  const readOff = await dual.call(phone, "chat.direct.read", { threadId: tid });
  expect(readOff).toMatchObject({ sessionView: { views: ["chat"], open: false, terminalId: null } });
  await expect(dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid })).rejects.toMatchObject({ code: "not_found" });

  grantLevel = "watch";
  const readWatchClosed = await dual.call(phone, "chat.direct.read", { threadId: tid });
  expect(readWatchClosed).toMatchObject({ sessionView: { views: ["chat"], open: false } });
  await expect(dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid })).rejects.toMatchObject({ code: "not_found" });

  svState = { views: ["chat", "terminal"], driver: "terminal", open: true, terminalId, terminalUnavailableReason: null };
  const readWatchOpen = await dual.call(phone, "chat.direct.read", { threadId: tid });
  expect(readWatchOpen).toMatchObject({ sessionView: { views: ["chat", "terminal"], open: true, terminalId } });
  await expect(dual.call(phone, "chat.direct.terminal.close", { threadId: tid })).rejects.toMatchObject({ code: "not_found" });

  // 2. pendingPrompt surfaces as "asking" in both list and read and invalidates ETag immediately.
  svState = {
    views: ["chat", "terminal"],
    driver: "terminal",
    open: true,
    terminalId,
    terminalUnavailableReason: null,
    pendingPrompt: { kind: "permission", answerIn: "terminal", message: "Answer this in the terminal" },
  };
  const listed = await dual.call(phone, "chat.direct.list", {});
  expect(listed).toMatchObject({
    chats: [{ id: tid, live: { state: "asking", activity: "Codex is asking for permission" }, sessionView: { pendingPrompt: { kind: "permission" } } }],
  });
  const readAsking = await dual.call(phone, "chat.direct.read", { threadId: tid, version: String(readWatchOpen["version"]) });
  expect(readAsking).toMatchObject({
    chat: { live: { state: "asking", activity: "Codex is asking for permission" } },
    sessionView: { pendingPrompt: { kind: "permission", answerIn: "terminal" } },
  });
  const room = directThreadRoom(runtime(), phone, (_o, id) => (id === tid ? svState : null))!;
  const askingFp = room.fingerprint();
  svState = { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null };
  expect(room.fingerprint()).not.toBe(askingFp);

  // 3. Control grant + passkey challenge/commit starts the chat's terminal; bad proofs and lock() fail closed.
  grantLevel = "control";
  mayStart = false;
  await expect(dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid })).rejects.toMatchObject({ code: "local_confirmation" });
  mayStart = true;

  // Wrong relay route refused.
  await expect(dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid }, "https://wrong.relay")).rejects.toMatchObject({ code: "not_found" });

  // Lock invalidates pending challenge before commit.
  const lockedChallenge = await dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  dual.lock(phone.deviceId);
  await expect(dual.call(phone, "chat.direct.terminal.commit", {
    operation: lockedChallenge.binding.operation,
    scopeDigest: lockedChallenge.binding.scopeDigest,
    challenge: lockedChallenge.challenge,
    assertion: sign(lockedChallenge.challenge),
  })).rejects.toMatchObject({ code: "control_changed" });
  expect(openCalls).toBe(0);

  // Waiting-for-reply returns waiting: true without opening.
  openShouldWait = true;
  const waitChallenge = await dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  const waitRes = await dual.call(phone, "chat.direct.terminal.commit", {
    operation: waitChallenge.binding.operation,
    scopeDigest: waitChallenge.binding.scopeDigest,
    challenge: waitChallenge.challenge,
    assertion: sign(waitChallenge.challenge),
  });
  expect(waitRes).toMatchObject({ ok: false, waiting: true });
  expect(openCalls).toBe(0);

  // Replay of consumed challenge is refused.
  await expect(dual.call(phone, "chat.direct.terminal.commit", {
    operation: waitChallenge.binding.operation,
    scopeDigest: waitChallenge.binding.scopeDigest,
    challenge: waitChallenge.challenge,
    assertion: sign(waitChallenge.challenge),
  })).rejects.toMatchObject({ code: "control_changed" });

  // Valid passkey assertion opens the terminal; explicit close ends it.
  openShouldWait = false;
  const startChallenge = await dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  // Tampered scopeDigest fails closed.
  await expect(dual.call(phone, "chat.direct.terminal.commit", {
    operation: startChallenge.binding.operation,
    scopeDigest: "0".repeat(64),
    challenge: startChallenge.challenge,
    assertion: sign(startChallenge.challenge),
  })).rejects.toMatchObject({ code: "control_changed" });
  // Bad passkey signature fails closed.
  await expect(dual.call(phone, "chat.direct.terminal.commit", {
    operation: startChallenge.binding.operation,
    scopeDigest: startChallenge.binding.scopeDigest,
    challenge: startChallenge.challenge,
    assertion: { ...sign(startChallenge.challenge), signature: "AAAA" },
  })).rejects.toMatchObject({ code: "passkey_failed" });
  // Fresh challenge with valid signature succeeds.
  const okChallenge = await dual.call(phone, "chat.direct.terminal.challenge", { threadId: tid }) as {
    challenge: string; binding: { operation: string; scopeDigest: string };
  };
  const started = await dual.call(phone, "chat.direct.terminal.commit", {
    operation: okChallenge.binding.operation,
    scopeDigest: okChallenge.binding.scopeDigest,
    challenge: okChallenge.challenge,
    assertion: sign(okChallenge.challenge),
  });
  expect(started).toMatchObject({ ok: true, terminalId, threadId: tid, sessionView: { open: true, terminalId } });
  expect(openCalls).toBe(1);

  // Explicit close ends the terminal.
  const closed = await dual.call(phone, "chat.direct.terminal.close", { threadId: tid });
  expect(closed).toMatchObject({ ok: true, closed: true, sessionView: { open: false, driver: "chat" } });
  expect(closeCalls).toBe(1);
});

test("messages queued while the terminal is busy show as waiting on chat.direct.read until injected", async () => {
  await unlock();
  const { threadId } = await call("start", draft("Start work"));
  const tid = String(threadId);
  const terminalId = "c".repeat(32);
  let svState: SessionViewState = { views: ["chat", "terminal"], driver: "terminal", open: true, terminalId, terminalUnavailableReason: null };
  const fakeAccess = {
    read: (_p: PairedDevicePrincipal, _route: string | null, id: string) => ({
      repo, id, name: "shop", principal: "p".repeat(64), generation: who.generation,
      level: "control" as const, relay: null, approvedRelay: null, inherited: false, revision: 1, mayStart: true,
    }),
    policy: () => "policy-1",
  };
  const sessionViews: CompanionDirectChatSessionViews = {
    describe: (_o, id) => (id === tid ? svState : null),
    openTerminal: async () => ({ ok: true, terminalId, threadId: tid, alreadyOpen: true, state: svState }),
    closeTerminal: async () => ({ ok: true, closed: true }),
  };
  host.setSessionViewHook({
    isTerminalDriving: id => id === tid,
    sendMessage: async ({ requestId, prompt }) => ({
      ok: true,
      queued: true,
      queuedFollowUp: followUp({ owner: "alex", parts: [{ requestId, prompt, queuedAt: now.toISOString() }], held: null }),
    }),
  });
  const dual = createCompanionDirectChat({ runtime: runtime(), host, onMutated: () => {}, sessionViews, terminalAccess: fakeAccess });
  await dual.call(phone, "chat.direct.send", { threadId: tid, message: "Also check rounding", idempotencyKey: key(99) });
  const waitingRead = await dual.call(phone, "chat.direct.read", { threadId: tid });
  expect(waitingRead).toMatchObject({ waiting: "Also check rounding", held: false, running: true });

  // Once the terminal injects the message as a turn, waiting clears automatically.
  svState = { views: ["chat", "terminal"], driver: "chat", open: false, terminalId: null, terminalUnavailableReason: null };
  const clearedRead = await dual.call(phone, "chat.direct.read", { threadId: tid, version: String(waitingRead["version"]) });
  expect(clearedRead).toMatchObject({ waiting: null });
});

test("createDecisionServer wires sessionViews, terminalAccess, and workspaceLabel into phone Direct Chat and directThreadRoom", async () => {
  const srvRoot = mkTempDir(dirs);
  const srvDb = join(srvRoot, "state.db");
  const srvStore = openStore(srvDb);
  const srvRepo = makeGitRepo(join(srvRoot, "proj"));
  const fakeBinDir = join(srvRoot, "bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeClaude = join(fakeBinDir, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai"}'\n`, { mode: 0o755 });
  mkdirSync(join(srvRoot, ".claude"), { recursive: true });
  const added = addApprover(srvStore, "alex", now);
  if (!added.ok) throw Error("alex");
  loadOrCreateCompanionHostKeys(srvStore.handle, now);
  const identity = srvStore.workspaceIdentity();
  const srvPhone: PairedDevicePrincipal = {
    kind: "paired-device", deviceId: "iphone-srv", accountName: "alex",
    workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false,
  };
  const srvAccount = srvStore.accountOf("alex")!;
  savePendingDevice(srvStore.handle, {
    ...srvPhone, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8),
    devicePsk: Buffer.alloc(32, 9), accountGeneration: srvAccount.generation, createdAt: now.toISOString(),
  });
  expect(activatePendingDevice(srvStore, srvPhone.deviceId, now)).toBe("activated");
  srvStore.handle.prepare("INSERT OR REPLACE INTO companion_access VALUES (1,1,'fixture',?,NULL,NULL)").run(now.toISOString());

  let spawned = 0;
  const exits: Array<() => void> = [];
  const fakeProcs = new Map<number, { ppid: number; uid: number; tty: string; started: string }>();
  const fakeSpawn: PtySpawn = () => {
    spawned += 1;
    const pid = fakePid(700 + spawned);
    fakeProcs.set(pid, { ppid: process.pid, uid: process.getuid?.() ?? 501, tty: "ttys999", started: "Sun Dec 20 12:00:00 2026" });
    const pty: Pty = {
      pid, tty: null, pendingInput: () => 0, onData: () => undefined,
      onExit: fn => { exits.push(() => fn({ exitCode: 0 })); }, write: () => undefined, resize: () => undefined,
      kill: () => { fakeProcs.delete(pid); for (const end of exits.splice(0)) end(); },
    };
    return pty;
  };
  const termHost = new TerminalHost({
    spawn: fakeSpawn, worktreeRoot: join(srvRoot, "live-worktrees"), closeGraceMs: 50,
    processes: () => new Map(fakeProcs), programs: { claude: { file: fakeClaude, args: [] }, shell: { file: "/bin/sh", args: [] } },
    env: () => ({ PATH: `${fakeBinDir}:/usr/bin:/bin`, HOME: srvRoot, CLAUDE_CONFIG_DIR: join(srvRoot, ".claude") }),
  });
  const srvCustody = new FakeCustody();
  let turnSeq = 0;
  const server = createDecisionServer({
    store: srvStore, configDir: srvRoot, evidenceRoot: join(srvRoot, "evidence"), repos: [srvRepo],
    clock: () => now, terminalHost: termHost,
    agentCommandEnv: () => ({ PATH: `${fakeBinDir}:/usr/bin:/bin`, HOME: srvRoot, CLAUDE_CONFIG_DIR: join(srvRoot, ".claude") }),
    directChatSeams: {
      stateRoot: join(srvRoot, "dc-state"), custody: srvCustody, bootId: () => "boot-srv",
      locateBinary: () => fakeClaude, planLogin: null, testOnlyInProcessLaunch: true,
      spawnTurn: () => {
        const pid = fakePid(800 + ++turnSeq);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const loginRes = await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ name: "alex", token: added.token }), redirect: "manual",
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const pageHtml = await (await fetch(`${base}/direct-chats`, { headers: { cookie } })).text();
    const csrf = /"csrf":"([^"]+)"/.exec(pageHtml)?.[1] ?? "";
    const createdRes = await fetch(`${base}/engine/direct-chats`, {
      method: "POST", headers: { cookie, origin: base, accept: "application/json" },
      body: new URLSearchParams({ csrf, project: srvRepo, provider: "claude", model: "claude-sonnet-4-6", prompt: "Check", request: "a".repeat(32) }),
    });
    const created = await createdRes.json() as { ok: true; threadId: string; turnId: string };
    expect(created.ok).toBe(true);
    srvStore.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', finished_at = ? WHERE id = ?").run(now.toISOString(), created.turnId);

    const key = simulatedPasskey();
    const srvRuntime = {
      store: srvStore, clock: () => now, liveCeiling: () => ({ repos: [srvRepo], roots: [] }),
      consoleProjects: () => [srvRepo], managedRepos: () => [srvRepo],
      codingActorAllowed: () => true, codingProjectAllowed: () => true, visible: (r: string | null) => r === srvRepo,
    } as unknown as ServerRuntime;
    const actions = createCompanionActions({ runtime: srvRuntime as unknown as CompanionReadRuntime, workspaceLabel: () => "Studio" });
    const userHandle = derivePasskeyUserHandle(srvPhone.workspaceId, "alex");
    await enrollAndUnlock(actions, srvPhone, key, userHandle);
    const access = phoneTerminalAccessOf(server)!;
    expect(access).toBeDefined();
    const projId = canvasProjectId(srvRepo, canvasIdKey(srvStore));
    const proj = access.project(srvPhone, projId);
    access.change(srvPhone, {
      project: proj.id, principal: proj.principal, device: srvPhone.deviceId,
      revision: proj.revision, before: proj.level, previousRelay: proj.relay, level: "control", relay: null,
    }, () => true);

    const srvDirect = phoneDirectChatOf(server)!;
    expect(srvDirect).toBeDefined();

    // Unmodified server fails closed on phone terminal start (local_confirmation, matching terminal.challenge.v1).
    await expect(srvDirect.call(srvPhone, "chat.direct.terminal.challenge", { threadId: created.threadId }))
      .rejects.toMatchObject({ code: "local_confirmation" });

    // Exercise the wired signed challenge/commit/close flow with synthetic start authority (same pattern as phone-approvals.test.ts).
    const origRead = access.read;
    vi.spyOn(access, "read").mockImplementation((...args) => ({ ...origRead(...args), mayStart: true }));

    // Workspace events room (`threads`) receives a change when the chat's terminal opens.
    const events: string[] = [];
    const srvReads = phoneReadsOf(server)!;
    const sub = srvReads.workspaceEvents!(srvPhone, { rooms: ["threads"] }, chunk => events.push(chunk.toString("utf8")));
    expect(sub.ok).toBe(true);

    const challenged = await srvDirect.call(srvPhone, "chat.direct.terminal.challenge", { threadId: created.threadId }) as {
      challenge: string; binding: { operation: string; scopeDigest: string }; scope: { machine: string; threadId: string };
    };
    expect(challenged.scope.threadId).toBe(created.threadId);
    expect(challenged.scope.machine.length).toBeGreaterThan(0);

    const waitForThreadsChange = async (since: number) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const recent = events.slice(since).map(one => JSON.parse(one) as { k?: string; room?: string });
        if (recent.some(one => one.k === "change" && one.room === "threads")) return;
        await new Promise(resolve => setTimeout(resolve, 25)); // guard: bound poll step waiting for deviceThreadRooms settle window
      }
      throw new Error(`Timed out waiting for threads room change after index ${since}; saw: ${events.slice(since).join(", ")}`);
    };

    const beforeOpen = events.length;
    const committed = await srvDirect.call(srvPhone, "chat.direct.terminal.commit", {
      operation: challenged.binding.operation,
      scopeDigest: challenged.binding.scopeDigest,
      challenge: challenged.challenge,
      assertion: assertionPayload(key, challenged.challenge, userHandle),
    }) as { ok: boolean; terminalId: string; sessionView: { open: boolean; terminalId: string } };
    expect(committed).toMatchObject({ ok: true, sessionView: { open: true } });
    expect(spawned).toBe(1);
    await waitForThreadsChange(beforeOpen);

    const beforeClose = events.length;
    const closed = await srvDirect.call(srvPhone, "chat.direct.terminal.close", { threadId: created.threadId });
    expect(closed).toMatchObject({ ok: true, closed: true, sessionView: { open: false, driver: "chat" } });
    await waitForThreadsChange(beforeClose);
    if (sub.ok) sub.unsubscribe();
  } finally {
    fakeProcs.clear();
    for (const end of exits.splice(0)) end();
    await termHost.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    srvStore.close();
  }
});

test("the phone changes what waits with the same rights as its send, and never sees or loses words it can't show", async () => {
  await unlock();
  const threadId = String((await call("start", draft()))["threadId"]);
  await call("send", { threadId, message: "Check tax", idempotencyKey: key(61) });
  await call("send", { threadId, message: "Read session_id=abc123def in the log", idempotencyKey: key(62) });
  await call("start", draft("Check refunds", threadId));
  expect(await call("read", { threadId })).not.toHaveProperty("queue");
  type Queue = { revision: string; items: { id: string; text: string }[] };
  const read = async () => (await call("read", { threadId, queue: true }))["queue"] as Queue;
  const { revision, items: [tax, log, lead] } = await read();
  expect((await read()).items).toMatchObject([{ text: "Check tax", from: "person", canEdit: true }, { text: "Read [private] in the log", canEdit: false, canChange: true }, { text: "Check refunds", from: "lead", canEdit: false }]);
  expect(JSON.stringify(await read())).not.toContain("abc123def");
  expect(await call("queue", { threadId, act: "edit", id: tax!.id, text: "Check VAT", revision })).toMatchObject({ ok: true, queue: { items: [{ text: "Check VAT" }, {}, {}] } });
  expect(await call("queue", { threadId, act: "edit", id: lead!.id, text: "Mine now", revision: (await read()).revision })).toMatchObject({ ok: false, code: "not-yours" });
  expect(await call("queue", { threadId, act: "move", order: [lead!.id, tax!.id, log!.id], revision })).toMatchObject({ ok: false, code: "stale", queue: { items: [{ text: "Check VAT" }, {}, {}] } });
  const later = (await read()).revision, secret = ["sk", "live", randomBytes(14).toString("hex")].join("_"), withKey = { threadId, act: "edit", id: tax!.id, text: "Use " + secret, revision: later };
  await expect(call("queue", withKey)).rejects.toMatchObject({ code: "secret_in_message" });
  const asked = await direct.call(phone, "chat.direct.queue", { ...withKey, askSecrets: true }, null, () => true);
  expect(asked).toMatchObject({ ok: false, pastedSecret: { start: 4 } });
  expect(JSON.stringify(asked)).not.toContain(secret);

  const remove = { threadId, act: "remove", id: tax!.id, revision: later };
  for (const kind of ["lead", "token", "model"]) await expect(direct.call({ ...phone, kind } as PairedDevicePrincipal, "chat.direct.queue", remove)).rejects.toThrow();
  visible = false;
  await expect(call("queue", remove)).rejects.toMatchObject({ code: "not_found" });
  visible = true;
  clearPasskeyLeases(store);
  await expect(call("queue", remove)).rejects.toMatchObject({ code: "passkey_step_up_required" });
  await unlock();
  expect(await call("queue", remove)).toMatchObject({ ok: true, queue: { items: [{ id: log!.id }, { id: lead!.id }] } });
});

test("the phone shows a waiting message Toolroll couldn't read until the person writes again", async () => {
  await unlock();
  const threadId = String((await call("start", draft()))["threadId"]);
  host.close();
  mkdirSync(join(host.stateRoot, "direct-chat"), { recursive: true });
  writeFileSync(join(host.stateRoot, "direct-chat", "queued-follow-ups.json"), JSON.stringify({ [threadId]: { v: 99, words: "Check tax" } }));
  host = new DirectChatHost(store, { stateRoot: host.stateRoot, custody, bootId: () => "boot-1", testOnlyInProcessLaunch: true, spawnTurn: () => { throw Error("unexpected launch"); }, locateBinary: () => "/fake/codex" });
  direct = connect();
  const read = await call("read", { threadId });
  expect(read).toMatchObject({ waiting: "A message Toolroll couldn’t read", held: true, holdReason: "Toolroll couldn’t read a message, so it wasn’t sent. Write it again." });
  expect(JSON.stringify(read)).not.toContain("Check tax");
  await call("send", { threadId, message: "Check tax", idempotencyKey: key(71) });
  expect(await call("read", { threadId })).toMatchObject({ waiting: "Check tax", held: false });
});
