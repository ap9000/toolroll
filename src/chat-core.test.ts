/**
 * One chat core, four apps: pairing, approvals and notifications work the same on Telegram, Slack, Discord and Teams.
 * Each contract runs against every app through its own entry points (test/chat-providers.ts): Telegram's bridge, and
 * Slack's, Discord's and Teams' receive, process, plan and deliver. Fixture APIs only: no live account acceptance.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { privateSummary } from "../test/approval-terms.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, verifiedAuthor, type Store } from "./store.js";
import { answerAgentQuestion, attemptKeyOf, holdAgentView, ingestStatus, openAgentQuestions, recordAgentTurn, VIEW_LEASE_MS } from "./agent-board.js";
import { addApprover, approve, propose } from "./scope.js";
import { register } from "./runner.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { verifyApproverStanding } from "./principal.js";
import { assignmentOf, checkAssignmentAsOperator } from "./assignment.js";
import { ChatCore } from "./chat-core.js";
import { chatApproveMode } from "./chat-decide.js";
import { ALL_PROJECTS, setChatApproval } from "./chat-approval.js";
import { modeDigestOf, modeTermsJson, modeWords, presetTerms, type ModeTerms } from "./modes.js";
import { CHAT_PROVIDERS, type ChatProvider } from "./contracts/chat-tables.js";
import { CHAT_HARNESSES, type ChatCard, type ChatHarness, type ChatWorld } from "../test/chat-providers.js";

const T0 = new Date("2026-10-08T09:00:00.000Z");
const REPO = "/projects/alpha";
const RUNNER = "worker-1";

let dir: string;
let store: Store;
let now: Date;
let alexToken = "";
const merges: Array<{ runId: number; by: string }> = [];
let onSend: (() => void) | undefined;
const world = (): ChatWorld => ({ store, clock: () => now, evidenceRoot: dir, projects: () => [REPO], origin: "https://console.example",
  merge: async input => { merges.push(input); return { ok: true }; }, onSend: () => onSend?.() });
const later = (ms: number) => { now = new Date(now.getTime() + ms); };
const live = (provider: ChatProvider, installation: string) => new ChatCore(store, provider).liveBindings(installation);
const who = (name: string) => {
  const verified = verifyApproverStanding(store, name, store.accountOf(name)!.generation, [REPO]);
  if (!verified.ok) throw new Error("approver fixture");
  return verified.who;
};
const placed = (id: string, title: string) => {
  store.createTask({ id, title }, now);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, REPO, {}, now);
  return ref;
};
/** A built, checked result waiting to be finished (its Ready notification is the store's own). */
const readyResult = (id: string, title: string) => {
  const ref = placed(id, title);
  propose(store, { taskId: id, goal: title, touches: ["src/guard.ts"], acceptance: [{ id: "c1", statement: "The guard stays readable.", how: null, evidence: ["check"] }], now });
  expect(approve(store, id, "alex", now, store.getScope(id)!.digest, alexToken).ok).toBe(true);
  const authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route fixture");
  const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: RUNNER, branch: `so/${id}`, worktree: `/pool/${id}`, route: authority.stamp, now });
  store.stampRun(run, { scopeDigest: store.getScope(id)!.digest, baseRevision: "b".repeat(40) });
  store.recordOutcomeFacts(run, { headRevision: "a".repeat(40), handoff: "The guard reads well." });
  store.finishRun(run, { outcome: "built", committed: true, now });
  store.setTaskState(id, "done", now);
  store.saveProofVerdict(run, "verified", [], now, [{ id: "c1", statement: "The guard stays readable.", requiredEvidence: ["check"], state: "pass", detail: [], answered: [], review: null }] as never, "verified");
  store.setVerifyCommand({ repo: REPO, command: "npm test", timeoutMs: 300_000, approvedBy: "alex" }, now);
  storeEvidence(store, dir, run, "check-log", "checks.txt", Buffer.from("1 test passed"), "npm test", now, { captureStatus: "ok" });
  sealVerificationReceipt(store, dir, run, "a".repeat(40), store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: 0 }, now);
  mkdirSync(join(dir, String(run)), { recursive: true });
  const patch = Buffer.from("diff --git a/src/guard.ts b/src/guard.ts\n+guard\n", "utf8");
  writeFileSync(join(dir, String(run), "terminal-diff.patch"), patch);
  store.saveArtifact({ run, kind: "terminal-diff", key: `${run}/terminal-diff.patch`, bytesOriginal: patch.length, bytesStored: patch.length, truncated: false,
    sha256: createHash("sha256").update(patch).digest("hex"), capture: "git diff base head (exit 0)" }, now);
  return { ref, run };
};
const assignment = (id: string) => assignmentOf(store, id, now, { principal: "operator", repos: [REPO] }, dir);
/** A failed task whose attention notice asks for a person. */
const failed = (id: string, title: string) => {
  const ref = placed(id, title);
  store.setTaskState(id, "failed", now);
  store.enqueueNotification({ dedupeKey: `exhausted:${id}`, kind: "attempts-exhausted", pushClass: "attention", subject: `${id} stalled after 3 straight failures`,
    body: "The last attempt failed its checks.", source: { taskRef: ref } }, now);
  return ref;
};
const cardWith = (h: ChatHarness, member: string, label: RegExp): ChatCard => {
  const card = [...h.cards(member)].reverse().find(one => one.buttons.some(button => label.test(button.label) && button.token !== undefined));
  if (card === undefined) throw new Error(`${h.provider}: no card with ${label} in ${JSON.stringify(h.cards(member))}`);
  return card;
};
const current = (h: ChatHarness, member: string, message: string): ChatCard => h.cards(member).find(one => one.message === message)!;
const labels = (card: ChatCard) => card.buttons.map(one => one.url === undefined ? one.label : `${one.label} ↗`);
const pair = async (h: ChatHarness, person: string, member: string) => {
  h.sendPair(h.mint(person), member);
  await h.pass();
  expect(live(h.provider, h.installation).map(one => [one.approver, one.member])).toContainEqual([person, member]);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-chat-core-"));
  store = openStore(join(dir, "orders.db"));
  now = T0;
  merges.length = 0;
  const alex = addApprover(store, "alex", now);
  if (!alex.ok) throw new Error("bootstrap failed");
  alexToken = alex.token;
  expect(addApprover(store, "sam", now, { name: "alex", token: alexToken }).ok).toBe(true);
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", now);
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now, newToken: () => `tok-${RUNNER}` });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe.each(CHAT_PROVIDERS)("the shared chat core on %s", provider => {
  let h: ChatHarness;
  beforeEach(() => { h = CHAT_HARNESSES[provider](world()); });

  test("pairing: a code from settings pairs one person's own chat once; a replayed message, a spent or wrong code, or a second account never pair", async () => {
    const [m0, m1, m2] = [h.member(0), h.member(1), h.member(2)];
    const code = h.mint("alex");
    h.sendPair(code, m0);
    await h.pass();
    expect(live(provider, h.installation).map(one => [one.provider, one.approver, one.member, one.channel])).toEqual([[provider, "alex", m0, h.chatOf(m0)]]);
    expect(h.cards(m0)).toHaveLength(1);
    // The app delivering the very same message again pairs nothing twice and says nothing twice.
    h.redeliver();
    await h.pass();
    expect(live(provider, h.installation)).toHaveLength(1);
    expect(h.cards(m0)).toHaveLength(1);
    // The spent code, a code nobody minted, and a second account for the same person all get silence.
    h.sendPair(code, m1);
    h.sendPair("0".repeat(32), m1);
    h.sendPair(h.mint("alex"), m1);
    await h.pass();
    expect(live(provider, h.installation).map(one => one.member)).toEqual([m0]);
    expect(h.cards(m1)).toEqual([]);
    // A teammate pairs their own chat; a newer code replaces their older one.
    const older = h.mint("sam");
    const newer = h.mint("sam");
    h.sendPair(older, m2);
    await h.pass();
    expect(live(provider, h.installation).map(one => one.approver)).toEqual(["alex"]);
    h.sendPair(newer, m2);
    await h.pass();
    expect(live(provider, h.installation).map(one => one.approver)).toEqual(["alex", "sam"]);
  });

  test("rotation and revocation: a password change ends the pairing in every app and strands its codes; unpairing ends the chat's buttons", async () => {
    const [m0, m1] = [h.member(0), h.member(1)];
    await pair(h, "alex", m0);
    const outstanding = h.mint("alex");
    store.saveApprover("alex", "rotated-credential-hash", now);
    expect(live(provider, h.installation)).toEqual([]);
    h.sendPair(outstanding, m1);
    await h.pass();
    expect(live(provider, h.installation)).toEqual([]);
    // A fresh code after the rotation pairs again.
    await pair(h, "alex", m0);
    // A card's buttons stop working once the chat is unpaired.
    failed("payout-1", "Guard the payout path");
    await h.pass();
    const card = cardWith(h, m0, /^Retry$/);
    const chat = new ChatCore(store, provider);
    for (const binding of chat.liveBindings(h.installation)) chat.revokeBinding(binding, now, "alex");
    h.tap(card, /^Retry$/, m0);
    await h.pass();
    expect(store.getTask("payout-1")?.state).toBe("failed");
    expect(current(h, m0, card.message)).toEqual(card);
  });

  test("approvals: a Ready result accepts and finishes in two taps bound to the exact result; Cancel restores the card and a spent Yes does nothing", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    readyResult("guard-1", "Keep the guard readable");
    await h.pass();
    const card = cardWith(h, m0, /^Accept$/);
    expect(card.text).toContain("Keep the guard readable");
    expect(labels(card)).toEqual(["Accept", "Send back", "Open result ↗"]);
    // Opaque one-time tokens only: no task, run or digest rides a button.
    for (const button of card.buttons) if (button.token !== undefined) expect(button.token).toMatch(/^d:[0-9a-f]{24}$/);

    h.tap(card, /^Accept$/, m0);
    await h.pass();
    const armed = current(h, m0, card.message);
    expect(armed.text).toContain('Accept "Keep the guard readable"?');
    expect(labels(armed)).toEqual(["Yes", "Cancel"]);
    expect(assignment("guard-1")?.state).toBe("ready-to-check");

    h.tap(armed, /^Cancel$/, m0);
    await h.pass();
    const restored = current(h, m0, card.message);
    expect(labels(restored)).toEqual(["Accept", "Send back", "Open result ↗"]);
    // The Yes that Cancel replaced is spent.
    h.tap(armed, /^Yes$/, m0);
    await h.pass();
    expect(assignment("guard-1")?.state).toBe("ready-to-check");

    h.tap(restored, /^Accept$/, m0);
    await h.pass();
    const yes = current(h, m0, card.message);
    h.tap(yes, /^Yes$/, m0);
    await h.pass();
    expect(assignment("guard-1")).toMatchObject({ state: "complete", completion: { actor: "operator:alex" } });
    const finished = current(h, m0, card.message);
    expect(finished.text).toContain("✓ Accepted and finished.");
    expect(finished.buttons).toEqual([]);
    // A repeated Yes does nothing more.
    h.tap(yes, /^Yes$/, m0);
    await h.pass();
    expect(current(h, m0, card.message)).toEqual(finished);
  });

  test("approvals: a stale card says so and acts on nothing, and a button is its own person's", async () => {
    const [m0, m1] = [h.member(0), h.member(1)];
    await pair(h, "alex", m0);
    await pair(h, "sam", m1);
    readyResult("guard-2", "Keep the guard readable");
    await h.pass();
    const card = cardWith(h, m0, /^Accept$/);
    // Sam taps alex's button from sam's own chat: it isn't sam's, and nothing happens.
    const accept = card.buttons.find(one => one.label === "Accept")!;
    h.tapToken(accept.token!, card.message, m1, accept.action);
    await h.pass();
    expect(current(h, m0, card.message)).toEqual(card);
    // Armed in chat, then finished on the console: the Yes acts on nothing and the card says why.
    h.tap(card, /^Accept$/, m0);
    await h.pass();
    const armed = current(h, m0, card.message);
    expect(checkAssignmentAsOperator(store, "guard-2", assignment("guard-2")!.receipt!.digest, who("sam"), now, dir).ok).toBe(true);
    h.tap(armed, /^Yes$/, m0);
    await h.pass();
    const stale = current(h, m0, card.message);
    expect(stale.text).toContain("This task is already finished. Nothing was done.");
    expect(labels(stale)).toEqual(["Open result ↗"]);
    expect(store.settledBy(store.refFor("built-in", "guard-2").id)).toBe("sam");
  });

  test("approvals: Request changes asks what should change, and the person's next message becomes the revision's feedback", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const { run } = readyResult("guard-3", "Keep the guard readable");
    await h.pass();
    const card = cardWith(h, m0, /^Send back$/);
    h.tap(card, /^Send back$/, m0);
    await h.pass();
    expect(h.cards(m0).at(-1)!.text).toContain('What should change? Your next message is the feedback for "Keep the guard readable".');
    h.say("Rename the helper to guardPayout.", m0);
    await h.pass();
    expect(h.cards(m0).at(-1)!.text).toContain('Changes requested for "Keep the guard readable"');
    const family = store.taskFamilyOf("guard-3", [REPO], false)!;
    expect(family.current.id).not.toBe("guard-3");
    expect(store.allDiffComments(run).map(one => ({ note: one.note, author: one.author }))).toEqual([{ note: "Rename the helper to guardPayout.", author: "alex" }]);
  });

  test("notifications: an attention fact reaches the paired chat once; a failed send waits and is retried, and arrives once", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    failed("payout-2", "Guard the payout path");
    h.failSends(1);
    await h.pass();
    const first = h.cards(m0).length;
    later(10 * 60_000);
    await h.pass();
    later(10 * 60_000);
    await h.pass();
    // What failed went out on a later pass; every message went out once (a resend would be a second message).
    expect(h.cards(m0).length).toBeGreaterThan(first);
    expect(h.posted(m0)).toBe(h.cards(m0).length);
    const delivered = h.cards(m0).filter(one => one.buttons.some(button => button.label === "Retry"));
    expect(delivered).toHaveLength(1);
    // Retry is the same two taps here as anywhere.
    h.tap(delivered[0]!, /^Retry$/, m0);
    await h.pass();
    expect(current(h, m0, delivered[0]!.message).text).toContain('Retry "Guard the payout path"? It queues another attempt.');
    h.tap(current(h, m0, delivered[0]!.message), /^Yes$/, m0);
    await h.pass();
    expect(store.getTask("payout-2")?.state).toBe("queued");
  });

  test("notifications: a question planned before its person opened the agent waits at the final fence, then arrives once", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const ref = placed("form-9", "Fix the signup form");
    propose(store, { taskId: "form-9", goal: "Fix the form", touches: ["src/form.ts"], acceptance: [{ id: "c1", statement: "Works.", how: null, evidence: ["check"] }], now });
    expect(approve(store, "form-9", "alex", now, store.getScope("form-9")!.digest, alexToken).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    const run = store.startRun({ taskRef: ref, leaseId: "l-form-9", runner: RUNNER, branch: "so/form-9", worktree: `/pool/form-9`, route: authority.stamp, now });
    const key = attemptKeyOf(store, run)!;
    recordAgentTurn(store, { run, attemptKey: key, state: "busy", at: now });
    await h.pass();
    const said = () => h.cards(m0).filter(one => one.text.includes("Keep the honeypot field?"));
    // Planned with nobody watching; its first send fails, so it is still waiting to go.
    h.failSends(1);
    ingestStatus(store, run, key, { lines: [{ status: "needs-decision", key: "honeypot", question: "Keep the honeypot field?" }], nextOffset: 10 }, now);
    await h.pass();
    expect(said()).toEqual([]);
    // The person opens the agent before the retry falls due, and keeps it open through every retry: the final fence
    // holds it each time.
    const view = ["v", "9".repeat(23)].join("");
    for (let step = 0; step < 40; step++) {
      holdAgentView(store, view, "alex", run, now);
      await h.pass();
      expect(said()).toEqual([]);
      later(15_000);
    }
    // The watch ends with the question still open: it arrives, once.
    later(VIEW_LEASE_MS + 60_000);
    await h.pass();
    await h.pass();
    expect(said()).toHaveLength(1);
  });

  test("notifications: a watch opened while a message is going out never makes it go twice", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const ref = placed("menu-4", "Fix the menu");
    propose(store, { taskId: "menu-4", goal: "Fix the menu", touches: ["src/menu.ts"], acceptance: [{ id: "c1", statement: "Works.", how: null, evidence: ["check"] }], now });
    expect(approve(store, "menu-4", "alex", now, store.getScope("menu-4")!.digest, alexToken).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    const run = store.startRun({ taskRef: ref, leaseId: "l-menu-4", runner: RUNNER, branch: "so/menu-4", worktree: `/pool/menu-4`, route: authority.stamp, now });
    const key = attemptKeyOf(store, run)!;
    recordAgentTurn(store, { run, attemptKey: key, state: "busy", at: now });
    await h.pass();
    const said = () => h.cards(m0).filter(one => one.text.includes("Keep the mega menu?"));
    ingestStatus(store, run, key, { lines: [{ status: "needs-decision", key: "mega", question: "Keep the mega menu?" }], nextOffset: 10 }, now);
    // The person opens the agent at the very moment the app accepts the message.
    onSend = () => holdAgentView(store, ["v", "4".repeat(23)].join(""), "alex", run, now);
    try { await h.pass(); } finally { onSend = undefined; }
    expect(said()).toHaveLength(1);
    // What the app accepted is recorded as delivered, never released to be sent (or repainted) again.
    if (h.provider === "telegram") {
      const asked = store.listNotifications("all").find(one => one.kind === "agent-question" && one.run === run)!;
      expect(store.handle.prepare("SELECT delivered_at IS NOT NULL AS done FROM notification_delivery WHERE notification = ?").get(asked.id)).toEqual({ done: 1 });
    }
    const sends = h.posted(m0);
    later(VIEW_LEASE_MS + 60_000);
    await h.pass();
    await h.pass();
    expect(said()).toHaveLength(1);
    expect(h.posted(m0)).toBe(sends);
  });

  test("notifications: watching an old attempt never keeps a new attempt's question waiting", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const ref = placed("nav-2", "Fix the nav");
    propose(store, { taskId: "nav-2", goal: "Fix the nav", touches: ["src/nav.ts"], acceptance: [{ id: "c1", statement: "Works.", how: null, evidence: ["check"] }], now });
    expect(approve(store, "nav-2", "alex", now, store.getScope("nav-2")!.digest, alexToken).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    // The first attempt, watched and kept open, its own pings held.
    const first = store.startRun({ taskRef: ref, leaseId: "l-nav-2a", runner: RUNNER, branch: "so/nav-2", worktree: `/pool/nav-2a`, route: authority.stamp, now });
    const view = ["v", "2".repeat(23)].join("");
    holdAgentView(store, view, "alex", first, now);
    recordAgentTurn(store, { run: first, attemptKey: attemptKeyOf(store, first)!, state: "busy", at: now });
    await h.pass();
    store.finishRun(first, { outcome: "failed", reason: "agent", now });
    // A new attempt asks; the person still has the old one open.
    later(1_000);
    holdAgentView(store, view, "alex", first, now);
    const again = store.routeAuthorityFor(ref, "builder");
    if (!again?.ok) throw new Error("route fixture");
    const second = store.startRun({ taskRef: ref, leaseId: "l-nav-2b", runner: RUNNER, branch: "so/nav-2", worktree: `/pool/nav-2b`, route: again.stamp, now });
    const key = attemptKeyOf(store, second)!;
    recordAgentTurn(store, { run: second, attemptKey: key, state: "busy", at: now });
    ingestStatus(store, second, key, { lines: [{ status: "needs-decision", key: "sticky", question: "Make the nav sticky?" }], nextOffset: 10 }, now);
    await h.pass();
    later(2_000);
    holdAgentView(store, view, "alex", first, now);
    await h.pass();
    expect(h.cards(m0).filter(one => one.text.includes("Make the nav sticky?"))).toHaveLength(1);
  });

  test("notifications: a security alert about a watched run is never held, at planning or at the final fence", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const ref = placed("vault-3", "Rotate the vault key");
    propose(store, { taskId: "vault-3", goal: "Rotate", touches: ["src/vault.ts"], acceptance: [{ id: "c1", statement: "Rotated.", how: null, evidence: ["check"] }], now });
    expect(approve(store, "vault-3", "alex", now, store.getScope("vault-3")!.digest, alexToken).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    const run = store.startRun({ taskRef: ref, leaseId: "l-vault-3", runner: RUNNER, branch: "so/vault-3", worktree: `/pool/vault-3`, route: authority.stamp, now });
    holdAgentView(store, ["v", "8".repeat(23)].join(""), "alex", run, now);
    store.enqueueNotification({ source: { run }, dedupeKey: `secret:${run}`, kind: "secret-detected", pushClass: "attention", subject: "A secret was found in vault-3's changes", body: "Rotate it now." }, now);
    await h.pass();
    expect(h.cards(m0).filter(one => one.text.includes("A secret was found"))).toHaveLength(1);
  });

  test("notifications: an agent's question waits while that person watches its run, then arrives once; one answered meanwhile never does", async () => {
    const m0 = h.member(0);
    await pair(h, "alex", m0);
    const ref = placed("login-7", "Fix the login page");
    propose(store, { taskId: "login-7", goal: "Fix the login page", touches: ["src/login.ts"], acceptance: [{ id: "c1", statement: "Sign-in works.", how: null, evidence: ["check"] }], now });
    expect(approve(store, "login-7", "alex", now, store.getScope("login-7")!.digest, alexToken).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    const run = store.startRun({ taskRef: ref, leaseId: "l-login-7", runner: RUNNER, branch: "so/login-7", worktree: `/pool/login-7`, route: authority.stamp, now });
    const key = attemptKeyOf(store, run)!;
    recordAgentTurn(store, { run, attemptKey: key, state: "busy", at: now });
    const view = ["v", "7".repeat(23)].join("");
    const ask = (question: string, offset: number) => ingestStatus(store, run, key, { lines: [{ status: "needs-decision", key: question.toLowerCase().replace(/[^a-z]+/g, "-").slice(0, 20).replace(/-+$/, ""), question }], nextOffset: offset }, now);
    const said = (words: string) => h.cards(m0).filter(one => one.text.includes(words));

    holdAgentView(store, view, "alex", run, now);
    ask("Keep the old OAuth button?", 10);
    await h.pass();
    expect(said("Keep the old OAuth button?")).toEqual([]);
    // A keep-alive keeps it waiting.
    later(15_000);
    holdAgentView(store, view, "alex", run, now);
    await h.pass();
    expect(said("Keep the old OAuth button?")).toEqual([]);
    // The watch lapses with the question still open: it arrives, once.
    later(VIEW_LEASE_MS);
    await h.pass();
    expect(said("Keep the old OAuth button?")).toHaveLength(1);
    later(60_000);
    await h.pass();
    expect(said("Keep the old OAuth button?")).toHaveLength(1);

    // Asked and answered while watched: nothing to send once the watch ends.
    holdAgentView(store, view, "alex", run, now);
    ask("Which button label?", 20);
    await h.pass();
    const id = openAgentQuestions(store, ref).find(one => one.question === "Which button label?")!.id;
    expect(answerAgentQuestion(store, { question: id, answer: "Save", author: "alex", at: now, file: (task, note) => store.fileSteerNote(task, verifiedAuthor("alex"), note, now) }).ok).toBe(true);
    later(VIEW_LEASE_MS + 1_000);
    await h.pass();
    expect(said("Which button label?")).toEqual([]);
  });
});

describe.each(CHAT_PROVIDERS)("notices from before pairing on %s", provider => {
  test("an attention notice from before a person paired reaches them once they pair, a teammate pairing later too; routine history does not", async () => {
    const h = CHAT_HARNESSES[provider](world());
    const m0 = h.member(0), m1 = h.member(1);
    failed("early-1", "Guard the refund path");
    store.enqueueNotification({ dedupeKey: "early-note", kind: "merge", subject: "Merged before pairing", body: "Old news from before pairing.", recipient: "alex" }, now);
    later(60_000);
    await pair(h, "alex", m0);
    await h.pass();
    const retry = (member: string) => h.cards(member).filter(card => card.buttons.some(button => button.label === "Retry"));
    expect(retry(m0)).toHaveLength(1);
    expect(h.cards(m0).some(card => card.text.includes("Old news from before pairing"))).toBe(false);
    // Sam pairs after the worker already passed that notice for Alex: it still reaches Sam, once.
    later(60_000);
    await pair(h, "sam", m1);
    await h.pass();
    await h.pass();
    expect(retry(m1)).toHaveLength(1);
    expect(retry(m0)).toHaveLength(1);
    expect(h.posted(m1)).toBe(h.cards(m1).length);
  });
});

describe("every app at once", () => {
  test("each app pairs, delivers and retries on its own: one app failing doesn't hold the others, and nobody gets a message twice", async () => {
    const harnesses = CHAT_PROVIDERS.map(provider => CHAT_HARNESSES[provider](world()));
    for (const h of harnesses) await pair(h, "alex", h.member(0));
    // The same person, the same ids, four apps: each sees only its own pairing.
    for (const h of harnesses) expect(new ChatCore(store, h.provider).liveBindings(h.installation).map(one => one.provider)).toEqual([h.provider]);
    const slack = harnesses.find(h => h.provider === "slack")!;
    failed("payout-3", "Guard the payout path");
    slack.failSends(50);
    for (const h of harnesses) await h.pass();
    const got = (h: ChatHarness) => h.cards(h.member(0)).filter(one => one.buttons.some(button => button.label === "Retry")).length;
    expect(Object.fromEntries(harnesses.map(h => [h.provider, got(h)]))).toEqual({ telegram: 1, slack: 0, discord: 1, teams: 1 });
    slack.failSends(0);
    for (let round = 0; round < 3; round++) {
      later(10 * 60_000);
      for (const h of harnesses) await h.pass();
    }
    expect(Object.fromEntries(harnesses.map(h => [h.provider, got(h)]))).toEqual({ telegram: 1, slack: 1, discord: 1, teams: 1 });
  });

  test("a chat query that doesn't name its provider is refused before it runs", () => {
    const chat = new ChatCore(store, "slack");
    expect(() => chat.prepare("SELECT * FROM chat_binding")).toThrow("a chat query must name its provider");
    expect(chat.prepare("SELECT COUNT(*) AS n FROM chat_binding WHERE provider = :provider").get()).toEqual({ n: 0 });
  });
});

describe("c1: approving from chat follows the chat apps the signed mode names", () => {
  const sign = (terms: ModeTerms) =>
    store.signMode({ repo: REPO, name: terms.name, termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alex", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, now);
  const planWaiting = (id: string, title: string) => {
    const ref = placed(id, title);
    propose(store, { taskId: id, goal: title, touches: ["src/guard.ts"], budgetMicrousd: 2_000_000,
      acceptance: [{ id: "c1", statement: "Over-limit payouts are refused.", how: null, evidence: ["check"] }], now });
    store.enqueueNotification({ dedupeKey: `plan-ready:${id}`, kind: "plan-ready", subject: `${id}: plan ready for review`, body: "Review and approve it.", source: { taskRef: ref } }, now);
  };
  const approveButtons = (h: ChatHarness) => h.cards(h.member(0)).filter(card => card.buttons.some(button => button.label === "Review plan" && button.token !== undefined));
  const approved = (id: string) => { const scope = store.getScope(id)!; return scope.approvedDigest === scope.digest; };

  // The terms diet (Codex r2 finding f): no card carries a key or a folder on this computer, on any app. An ordinary plan
  // whose summary names a home folder (never its own words) reaches each app as its link only.
  test("an ordinary plan card that would name a folder on this computer stays in Toolroll on every app", async () => {
    const harnesses = CHAT_PROVIDERS.map(provider => CHAT_HARNESSES[provider](world()));
    for (const h of harnesses) await pair(h, "alex", h.member(0));
    if (process.platform === "win32") store.setProjectSandbox(REPO, { readDeny: ["~/.ssh"], machLookup: [] }, "alex", now);
    planWaiting("plan-private", "Refuse over-limit payouts");
    if (process.platform !== "win32") privateSummary(store, "plan-private", now);
    for (const h of harnesses) await h.pass();
    for (const h of harnesses) {
      const card = approveButtons(h).find(one => one.text.includes("Refuse over-limit payouts"))!;
      h.tap(card, /^Review plan$/, h.member(0));
      await h.pass();
      const after = current(h, h.member(0), card.message);
      expect(after.text, h.provider).toContain("name a key or a folder on this computer");
      expect(after.buttons.map(one => one.label), h.provider).not.toContain("Approve & start");
      for (const one of h.cards(h.member(0))) expect(one.text, h.provider).not.toContain("~/.ssh");
    }
    expect(approved("plan-private")).toBe(false);
  });

  // Owner's decision (56922b51): approving from chat is on for a person with the authority, unless they turn it off; a
  // mode no longer narrows which paired apps may approve. What still holds: the person's own "off" refuses on every app,
  // under any mode (3003a96a), and a yes armed before it does nothing after it.
  test("a mode naming only Telegram doesn't narrow chat: every paired app approves as the person, and their own off refuses on all of them", async () => {
    const harnesses = CHAT_PROVIDERS.map(provider => CHAT_HARNESSES[provider](world()));
    const [telegram, ...others] = harnesses;
    for (const h of harnesses) await pair(h, "alex", h.member(0));
    // The grant exactly as earlier builds signed it: chatApprove, no apps named, its words naming Telegram.
    const legacy: ModeTerms = { ...presetTerms("standard", new Date(now.getTime() + 86_400_000).toISOString()), chatApprove: true };
    expect(JSON.parse(modeTermsJson(legacy))).not.toHaveProperty("chatApproveChats");
    expect(modeWords(legacy).join("\n")).toContain("your paired Telegram chat may approve this repository's plans");
    expect(sign(legacy)).toBeGreaterThan(0);
    const authority = Object.fromEntries(CHAT_PROVIDERS.map(provider => [provider, chatApproveMode(store, REPO, "alex", now, provider)]));
    // Telegram under the mode's own limits; the others under the person's standing as an approver.
    expect(authority["telegram"]).toEqual({ ok: true, digest: store.activeMode(REPO, now)!.digest, limits: { fullAccess: false, capMicrousd: null }, source: "mode" });
    for (const provider of CHAT_PROVIDERS.filter(one => one !== "telegram")) expect(authority[provider], provider).toMatchObject({ ok: true, source: "setting" });

    planWaiting("plan-1", "Refuse over-limit payouts");
    for (const h of harnesses) await h.pass();
    expect(Object.fromEntries(harnesses.map(h => [h.provider, approveButtons(h).length]))).toEqual({ telegram: 1, slack: 1, discord: 1, teams: 1 });

    // Armed on every app, then the person turns approving from chat off: no armed yes approves, Telegram's mode included.
    const armed = harnesses.map(h => {
      const card = approveButtons(h).find(one => one.text.includes("Refuse over-limit payouts"))!;
      h.tap(card, /^Review plan$/, h.member(0));
      return { h, message: card.message };
    });
    for (const { h } of armed) await h.pass();
    expect(setChatApproval(store, { approver: "alex", scope: ALL_PROJECTS, enabled: false, via: "test" }, now).ok).toBe(true);
    for (const { h, message } of armed) {
      h.tap(current(h, h.member(0), message), /^Approve & start$/, h.member(0));
      await h.pass();
      expect(approved("plan-1"), h.provider).toBe(false);
    }
    for (const provider of CHAT_PROVIDERS) expect(chatApproveMode(store, REPO, "alex", now, provider), provider).toMatchObject({ ok: false });

    // On again: each app approves with the person's own two taps.
    expect(setChatApproval(store, { approver: "alex", scope: ALL_PROJECTS, enabled: true, limits: { fullAccess: true, capMicrousd: null }, via: "test" }, now).ok).toBe(true);
    for (const [index, h] of [telegram!, ...others].entries()) {
      later(3 * 60_000);
      const id = `plan-${2 + index}`;
      planWaiting(id, `Guard payouts ${index}`);
      for (const one of harnesses) await one.pass();
      const offer = approveButtons(h).find(one => one.text.includes(`Guard payouts ${index}`))!;
      h.tap(offer, /^Review plan$/, h.member(0));
      await h.pass();
      h.tap(current(h, h.member(0), offer.message), /^Approve & start$/, h.member(0));
      await h.pass();
      expect(approved(id), h.provider).toBe(true);
    }
  });
});
