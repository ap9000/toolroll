import { stagePlanEdit } from "../test/approval-terms.js";
/**
 * Decisions finish in the chat app (chat-decide.ts), against a scripted Bot API: a pushed Ready card accepts and
 * finishes, requests changes or retries in place with a two-tap confirm bound to the exact result; under a signed
 * chatApprove term a plan or a ready pull request approves in chat, and outside the mode's terms the card keeps its
 * link; an agent's question pushes with its options as buttons and a tap answers it. Stale cards say so and act on
 * nothing. Fixture transport, not a phone: nothing here is a live Telegram proof.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { accessLine, computerAccess, privateSummary, usualSettingsLine } from "../test/approval-terms.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { planApprovalFor } from "./plan-approval.js";
import { addApprover, APPROVAL_PROOF, approvalProofOf, approvalWindowCovers, approve, personApprovalOf, propose } from "./scope.js";
import { register } from "./runner.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { verifyApproverStanding } from "./principal.js";
import { endedCheckout } from "../test/ended-checkout.js";
import { assignmentOf, checkAssignmentAsOperator } from "./assignment.js";
import { bridgePass, hashPairingCode, mintPairingCode, PAIRING_TTL_MS, type TelegramTransport } from "./telegram.js";
import { modeDigestOf, modeTermsJson, modeWords, presetTerms, type ModeTerms } from "./modes.js";
import { mergeInChat, planInChat } from "./chat-decide.js";
import { runOperate } from "./operate.js";
import { ALL_PROJECTS, setChatApproval } from "./chat-approval.js";
import { readYouiyouxRequest } from "./contracts/youiyoux-request.js";
import { fileYouiyouxRequest, noteYouiyouxFiled } from "./youiyoux-intake.js";
import { cardTermsDigest, scopeTermsText } from "./chat-terms.js";
import { setPasskeyRequiredForApprovals } from "./companion/passkey-gate.js";

const T0 = new Date("2026-10-03T09:00:00.000Z");
const BOT = "777000";
const ALEX = 4242;
const BOB = 5353;
const REPO = "/projects/alpha";
const ORIGIN = "https://console.example";
const RUNNER = "worker-1";

type Button = { text: string; callback_data?: string; url?: string };
type Call = { method: string; params: Record<string, unknown>; messageId: number | null };

function scriptedTelegram() {
  const calls: Call[] = [];
  const updates: unknown[][] = [];
  let next = 100;
  /** Telegram refuses the next edit in a chat, with these words. */
  const editFailures: Array<{ chat: number; description: string }> = [];
  const transport: TelegramTransport = async (method, params) => {
    if (method === "getUpdates") {
      calls.push({ method, params, messageId: null });
      const offset = Number(params["offset"] ?? 0);
      return { ok: true, result: (updates.shift() ?? []).filter(one => Number((one as { update_id: number }).update_id) >= offset) };
    }
    if (method === "sendMessage") {
      const messageId = next++;
      calls.push({ method, params, messageId });
      return { ok: true, result: { message_id: messageId } };
    }
    const refusal = method === "editMessageText" ? editFailures.findIndex(one => String(one.chat) === String(params["chat_id"])) : -1;
    if (refusal >= 0) {
      calls.push({ method: "editMessageText (refused)", params, messageId: null });
      return { ok: false, description: editFailures.splice(refusal, 1)[0]!.description };
    }
    calls.push({ method, params, messageId: method === "editMessageText" ? Number(params["message_id"]) : null });
    if (method === "editMessageText") return { ok: true, result: { message_id: params["message_id"] } };
    if (method === "getMyName") return { ok: true, result: { name: "Toolroll" } };
    return { ok: true, result: true };
  };
  const inChat = (chat: number) => calls.filter(call => String(call.params["chat_id"]) === String(chat));
  const buttons = (call: Call | undefined): Button[] => ((call?.params["reply_markup"] as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard ?? []).flat();
  /** The newest message in a chat carrying a button with this label: its id, words and buttons now (its last edit wins). */
  const cardWith = (chat: number, label: RegExp) => {
    const sent = [...inChat(chat)].reverse().find(call => call.method === "sendMessage" && buttons(call).some(one => label.test(one.text)));
    if (sent === undefined) throw new Error(`no message in ${chat} with ${label}`);
    return current(chat, sent.messageId!);
  };
  const current = (chat: number, messageId: number) => {
    const last = [...inChat(chat)].reverse().find(call => (call.method === "sendMessage" || call.method === "editMessageText") && call.messageId === messageId)!;
    const rows = buttons(last);
    const token = (label: RegExp): string => {
      const found = rows.find(one => label.test(one.text) && one.callback_data !== undefined);
      if (found === undefined) throw new Error(`no ${label} button: ${JSON.stringify(rows)}`);
      return found.callback_data!;
    };
    return { messageId, text: String(last.params["text"]), rows, token, labels: rows.map(one => one.url === undefined ? one.text : `${one.text} ↗`) };
  };
  const acks = () => calls.filter(call => call.method === "answerCallbackQuery").map(call => String(call.params["text"] ?? ""));
  return { transport, calls, updates, inChat, cardWith, current, acks, buttons, editFailures };
}

describe("decisions finish in the chat app", () => {
  let dir: string;
  let store: Store;
  let now: Date;
  let alexToken = "", bobToken = "";
  let script: ReturnType<typeof scriptedTelegram>;
  let nextUpdate = 10;
  const merges: Array<{ runId: number; by: string }> = [];
  let mergeAnswer: { ok: true } | { ok: false; message: string } = { ok: true };

  const pairAs = (who: string, chat: number, updateId: number) => {
    const code = mintPairingCode();
    store.createTelegramPairing({ codeHash: hashPairingCode(code), approver: who, by: who, ttlMs: PAIRING_TTL_MS }, now);
    expect(store.consumeTelegramPairing({ codeHash: hashPairingCode(code), botId: BOT, chatId: String(chat), userId: String(chat), updateId }, now).ok).toBe(true);
  };
  const pass = () => bridgePass(store, { botId: BOT, transport: script.transport, clock: () => now, readProjects: async () => [REPO],
    conversation: { evidenceRoot: dir, phoneOrigin: () => ORIGIN, merge: async input => { merges.push(input); return mergeAnswer; } } });
  const tapIn = async (chat: number, data: string, messageId: number, text = script.current(chat, messageId).text) => {
    script.updates.push([{ update_id: nextUpdate++, callback_query: { id: `cb-${nextUpdate}`, data, from: { id: chat }, message: { message_id: messageId, chat: { id: chat }, text } } }]);
    return pass();
  };
  const sayIn = async (chat: number, text: string, extra: Record<string, unknown> = {}) => {
    script.updates.push([{ update_id: nextUpdate++, message: { message_id: 2000 + nextUpdate, chat: { id: chat, type: "private" }, from: { id: chat }, text, ...extra } }]);
    return pass();
  };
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
  /** A built, checked result waiting to be finished, with a saved diff a revision can name. */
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
    const patch = Buffer.from(`diff --git a/src/guard.ts b/src/guard.ts\n+guard\n`, "utf8");
    writeFileSync(join(dir, String(run), "terminal-diff.patch"), patch);
    store.saveArtifact({ run, kind: "terminal-diff", key: `${run}/terminal-diff.patch`, bytesOriginal: patch.length, bytesStored: patch.length, truncated: false,
      sha256: createHash("sha256").update(patch).digest("hex"), capture: "git diff base head (exit 0)" }, now);
    return { ref, run };
  };
  const assignment = (id: string) => assignmentOf(store, id, now, { principal: "operator", repos: [REPO] }, dir);
  /** A plan written and waiting for approval, filed by alex, with the scope's own limits. */
  const planWaiting = (id: string, title: string, extra: Partial<Parameters<typeof propose>[1]> = {}) => {
    const ref = placed(id, title);
    propose(store, { taskId: id, goal: `${title}.\nKeep the public API unchanged.\nA third line the card once left out.`, touches: ["src/guard.ts"], budgetMicrousd: 2_000_000,
      acceptance: [{ id: "c1", statement: "Over-limit payouts are refused.", how: null, evidence: ["check"] }], now, ...extra });
    return ref;
  };
  const sign = (by: string, change: Partial<ModeTerms> = {}) => {
    const terms: ModeTerms = { ...presetTerms("standard", new Date(now.getTime() + 86_400_000).toISOString()), chatApprove: true, ...change };
    store.signMode({ repo: REPO, name: terms.name, termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: by, absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, now);
    return terms;
  };
  /** A ready result with an open pull request at its commit, and a way to push "Ready to merge". */
  const readyPullRequest = (id: string) => {
    const { ref, run } = readyResult(id, "Keep the guard readable");
    const head = "a".repeat(40);
    const publication = store.createPublicationIntent({ run, taskRef: ref, githubRepo: "o/r", remote: "origin", base: "main", head: `so/${id}`, headSha: head, bodyHash: "h", draft: false }, now);
    store.handle.prepare("UPDATE publication SET state = 'opened', pr_number = 3 WHERE id = ?").run(publication);
    store.handle.prepare("INSERT INTO pull_request_follow (publication, ready_head, created_at, updated_at) VALUES (?, ?, ?, ?)").run(publication, head, now.toISOString(), now.toISOString());
    const ready = () => store.enqueueNotification({ dedupeKey: `pull-request:${publication}:ready:${head}:${now.getTime()}`, kind: "pull-request-ready", pushClass: "merge",
      subject: `Ready to merge: ${id} (PR #3)`, body: `Checks passed on ${head.slice(0, 12)}. Merge it from the task.`, link: `/t/${id}#merge`, source: { run } }, now);
    store.resolveEpisodes("life", now);
    return { run, head, publication, ready };
  };
  const planReady = (ref: number, id: string) =>
    store.enqueueNotification({ dedupeKey: `plan-ready:${id}`, kind: "plan-ready", subject: `${id}: plan ready for review`, body: "Review, edit, and approve the scope — nothing builds until you do.", source: { taskRef: ref } }, now);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "so-chat-decide-"));
    store = openStore(join(dir, "orders.db"));
    now = T0;
    nextUpdate = 10;
    merges.length = 0;
    mergeAnswer = { ok: true };
    const alex = addApprover(store, "alex", now);
    if (!alex.ok) throw new Error("bootstrap failed");
    alexToken = alex.token;
    const bob = addApprover(store, "bob", now, { name: "alex", token: alexToken });
    if (!bob.ok) throw new Error("bob");
    bobToken = bob.token;
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", now);
    register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now, newToken: () => `tok-${RUNNER}` });
    pairAs("alex", ALEX, 1);
    pairAs("bob", BOB, 2);
    script = scriptedTelegram();
    await pass();
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

  test("c1: the pushed Ready card accepts and finishes in two taps, bound to the exact result; Cancel restores it and a spent Yes does nothing", async () => {
    const { run } = readyResult("guard-1", "Keep the guard readable");
    endedCheckout(store, run, dir);
    await pass();
    const card = script.cardWith(BOB, /^Accept$/);
    expect(card.text).toBe("Keep the guard readable is ready. Your tests passed. Accept it?");
    expect(card.labels).toEqual(["Accept", "Send back", "Open result ↗"]);
    expect(card.rows.find(one => one.text === "Open result")!.url).toBe(`${ORIGIN}/t/guard-1?tab=result&run=${run}&section=changes`);
    // Opaque tokens only: no task, run or digest rides the button.
    expect(card.token(/^Accept$/)).toMatch(/^d:[0-9a-f]{24}$/);

    await tapIn(BOB, card.token(/^Accept$/), card.messageId);
    const armed = script.current(BOB, card.messageId);
    expect(armed.text).toBe(`${card.text}\n\nAccept "Keep the guard readable"?`);
    expect(armed.labels).toEqual(["Yes", "Cancel"]);
    expect(assignment("guard-1")?.state).toBe("ready-to-check");

    await tapIn(BOB, armed.token(/^Cancel$/), card.messageId);
    const restored = script.current(BOB, card.messageId);
    expect(restored.text).toBe(card.text);
    expect(restored.labels).toEqual(["Accept", "Send back", "Open result ↗"]);
    // The Yes the Cancel replaced is spent.
    await tapIn(BOB, armed.token(/^Yes$/), card.messageId);
    expect(script.acks().at(-1)).toBe("That button was already used or has expired.");
    expect(assignment("guard-1")?.state).toBe("ready-to-check");

    await tapIn(BOB, restored.token(/^Accept$/), card.messageId);
    const yes = script.current(BOB, card.messageId).token(/^Yes$/);
    await tapIn(BOB, yes, card.messageId);
    expect(assignment("guard-1")).toMatchObject({ state: "complete", completion: { actor: "operator:bob" } });
    const finished = script.current(BOB, card.messageId);
    expect(finished.text).toBe(`${card.text}\n\n✓ Accepted and finished. The recorded checks are unchanged.`);
    expect(finished.labels).toEqual([]);
    // A repeated Yes is spent; the record is unchanged.
    await tapIn(BOB, yes, card.messageId);
    expect(script.acks().at(-1)).toBe("That button was already used or has expired.");
  });

  test("c1: a stale card says so and acts on nothing — the task finished elsewhere, before the first tap or between the two", async () => {
    readyResult("guard-2", "Keep the guard readable");
    await pass();
    const card = script.cardWith(BOB, /^Accept$/);
    // Armed on the phone, then finished on the console: the Yes acts on nothing.
    await tapIn(BOB, card.token(/^Accept$/), card.messageId);
    const yes = script.current(BOB, card.messageId).token(/^Yes$/);
    expect(checkAssignmentAsOperator(store, "guard-2", assignment("guard-2")!.receipt!.digest, who("alex"), now, dir).ok).toBe(true);
    await tapIn(BOB, yes, card.messageId);
    const stale = script.current(BOB, card.messageId);
    expect(stale.text).toBe(`${card.text}\n\nThis task is already finished. Nothing was done.`);
    expect(stale.labels).toEqual(["Open result ↗"]);
    expect(store.settledBy(store.refFor("built-in", "guard-2").id)).toBe("alex");

    // Another person's card for the same result: its first tap says so too.
    const other = script.cardWith(ALEX, /^Accept$/);
    await tapIn(ALEX, other.token(/^Send back$/), other.messageId);
    expect(script.current(ALEX, other.messageId).text).toContain("This task is already finished. Nothing was done.");
    // A button is the person's own: bob's token from alex's chat does nothing.
    await tapIn(ALEX, card.token(/^Send back$/), card.messageId, card.text);
    expect(script.acks().at(-1)).toBe("That button isn't for this chat.");
  });

  test("terms diet: a card whose words would name a folder on this computer goes as its safe version, opens no prompt, and the next message answers nothing", async () => {
    const { run } = readyResult("guard-private", "Copy the guard from ~/notes/guard.ts");
    await pass();
    // Every message to the chat app passes the outbound privacy guard (outbound-privacy.ts): the card says only the
    // project and where to look, with its link and no button that acts; the folder is in no call.
    expect(JSON.stringify(script.calls)).not.toContain("~/notes");
    const card = script.current(BOB, script.inChat(BOB).filter(call => call.method === "sendMessage").at(-1)!.messageId!);
    expect(card.text).toBe("An update is ready in alpha. Open it in Toolroll.");
    expect(card.rows.length).toBeGreaterThan(0);
    expect(card.rows.every(one => one.callback_data === undefined && one.url?.startsWith(ORIGIN) === true)).toBe(true);
    expect(script.inChat(BOB).filter(call => call.method === "sendMessage").some(call => String(call.params["text"]).startsWith("What should change?"))).toBe(false);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM chat_decide_prompt WHERE consumed_at IS NULL").get()?.["n"]).toBe(0);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM chat_decide_action WHERE consumed_at IS NULL AND phase <> 'offer'").get()?.["n"]).toBe(0);
    // A typed reply now is ordinary chat: no revision, no feedback recorded, nothing approved.
    await sayIn(BOB, "Rename the helper to guardPayout.");
    expect(store.taskFamilyOf("guard-private", [REPO], false)!.current.id).toBe("guard-private");
    expect(store.allDiffComments(run)).toEqual([]);
  });

  test("c1: Request changes asks what should change, and the next message becomes the revision's feedback", async () => {
    const { run } = readyResult("guard-3", "Keep the guard readable");
    endedCheckout(store, run, dir);
    await pass();
    const card = script.cardWith(BOB, /^Send back$/);
    await tapIn(BOB, card.token(/^Send back$/), card.messageId);
    expect(script.acks().at(-1)).toBe("What should change?");
    const prompt = script.inChat(BOB).filter(call => call.method === "sendMessage").at(-1)!;
    expect(String(prompt.params["text"])).toBe('What should change? Your next message is the feedback for "Keep the guard readable".');
    expect(prompt.params["reply_markup"]).toMatchObject({ force_reply: true });

    // A reply to some other message keeps its own meaning: it is not the feedback.
    await sayIn(BOB, "Ship it as is.", { reply_to_message: { message_id: card.messageId } });
    expect(store.taskFamilyOf("guard-3", [REPO], false)!.current.id).toBe("guard-3");
    await sayIn(BOB, "Rename the helper to guardPayout.", { reply_to_message: { message_id: prompt.messageId } });
    const said = script.inChat(BOB).filter(call => call.method === "sendMessage").at(-1)!;
    expect(String(said.params["text"])).toBe('Changes requested for "Keep the guard readable":\n| Rename the helper to guardPayout.\n\nThe revision waits for your approval.');
    expect(script.buttons(said).map(one => one.text)).toEqual(["Review & start"]);
    const family = store.taskFamilyOf("guard-3", [REPO], false)!;
    expect(family.current.id).not.toBe("guard-3");
    expect(store.allDiffComments(run).map(one => ({ note: one.note, author: one.author, consumedBy: one.consumedBy })))
      .toEqual([{ note: "Rename the helper to guardPayout.", author: "bob", consumedBy: family.current.id }]);
    // The prompt is spent: the next message is ordinary chat again, and the old card is out of date.
    await sayIn(BOB, "Thanks");
    expect(store.taskFamilyOf("guard-3", [REPO], false)!.current.id).toBe(family.current.id);
    await tapIn(BOB, card.token(/^Accept$/), card.messageId);
    expect(script.current(BOB, card.messageId).text).toContain("A newer result is current. Nothing was done.");
  });

  test("c1: a Yes left past its ten minutes says it expired, keeps the card's link and acts on nothing", async () => {
    readyResult("guard-11", "Keep the guard readable");
    await pass();
    const card = script.cardWith(BOB, /^Accept$/);
    await tapIn(BOB, card.token(/^Accept$/), card.messageId);
    const yes = script.current(BOB, card.messageId).token(/^Yes$/);
    now = new Date(now.getTime() + 11 * 60_000);
    await tapIn(BOB, yes, card.messageId);
    expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\nThat button expired. Nothing was done.`);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Open result ↗"]);
    expect(assignment("guard-11")?.state).toBe("ready-to-check");
  });

  test("c1: a failed task gets Retry, two taps", async () => {
    const ref = placed("payout-4", "Guard the payout path");
    store.setTaskState("payout-4", "failed", now);
    store.enqueueNotification({ dedupeKey: "exhausted:payout-4", kind: "attempts-exhausted", pushClass: "attention", subject: "payout-4 stalled after 3 straight failures",
      body: "The last attempt failed its checks.", source: { taskRef: ref } }, now);
    await pass();
    const card = script.cardWith(BOB, /^Retry$/);
    expect(card.labels).toEqual(["Retry", "Look first ↗"]);
    await tapIn(BOB, card.token(/^Retry$/), card.messageId);
    expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\nRetry "Guard the payout path"? It queues another attempt.`);
    expect(store.getTask("payout-4")?.state).toBe("failed");
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
    expect(store.getTask("payout-4")?.state).toBe("queued");
    expect(script.current(BOB, card.messageId).text).toContain("✓ Queued again.");
  });

  test("c2: the chatApprove term is signed with the password and said plainly; legacy modes never carry it", async () => {
    const lines: string[] = [];
    const code = await runOperate("mode", ["set", "--repo", REPO, "--chat-approve", "--as", "alex", "--token", alexToken], line => lines.push(line), { databaseFile: join(dir, "orders.db") });
    expect(code).toBe(0);
    // A new signature names every chat app it covers, in its words and in its signed terms.
    expect(lines.join("\n")).toContain("your paired Telegram, Slack, Discord or Teams chat may approve this repository's plans and merge its ready pull requests, two taps each, without your password");
    expect(JSON.parse(store.activeMode(REPO, new Date())!.termsJson)).toMatchObject({ chatApprove: true, chatApproveChats: ["telegram", "slack", "discord", "teams"] });
    const plain = presetTerms("standard", now.toISOString());
    expect(plain.chatApprove).toBe(false);
    expect(modeWords(plain).join("\n")).not.toContain("paired");
    // A grant signed before the term named its apps said Telegram, and still says (and means) only that.
    expect(modeWords({ ...plain, chatApprove: true }).join("\n")).toContain("your paired Telegram chat may approve this repository's plans");
  });

  test("c2: under a signed chatApprove term a plan approves in chat with two taps, ledgered via telegram with the binding", async () => {
    sign("bob");
    const ref = planWaiting("plan-5", "Refuse over-limit payouts");
    planReady(ref, "plan-5");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    // One line, one button and Details; Review plan shows the full terms, with the yes's terms right under the title.
    expect(card.text).toBe(`#${ref}: plan ready · Refuse over-limit payouts`);
    expect(card.labels).toEqual(["Review plan", "Details ↗"]);
    await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
    expect(script.current(BOB, card.messageId).text).toBe(`${[
      "Plan ready: Refuse over-limit payouts",
      // The approval summary: the signed goal whole (no line left out), then the decisions and the usual settings.
      "",
      "Refuse over-limit payouts.", "Keep the public API unchanged.", "A third line the card once left out.", "",
      "Done when:", "• Over-limit payouts are refused. (runs automatically)", "",
      "Agent: Claude Sonnet plans, builds, fixes and reviews",
      "Files: only src/guard.ts", accessLine, "Tools: file edits and routine commands; anything risky stops",
      "May cost: up to $2.00 per attempt; the agent is stopped there",
      usualSettingsLine,
    ].join("\n")}\n\nApprove and start "Refuse over-limit payouts"? This approves exactly this plan.`);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Approve & start", "Edit ↗", "Not now"]);
    expect(store.getScope("plan-5")!.approvedDigest).toBeNull();
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Approve & start$/), card.messageId);
    const scope = store.getScope("plan-5")!;
    expect(scope).toMatchObject({ approvedBy: "bob", approvedDigest: scope.digest, approvalBasis: "chat" });
    expect(script.current(BOB, card.messageId).text).toContain("✓ Approved. Work starts when a worker is free.");
    const binding = store.liveTelegramBindingFor(BOT, String(BOB))!;
    const ledger = store.handle.prepare("SELECT actor, task_id, action, outcome, detail FROM action_ledger WHERE action = 'plan approved in chat'").all();
    expect(ledger).toEqual([{ actor: "bob", task_id: "plan-5", action: "plan approved in chat", outcome: "approved",
      detail: `via telegram · chat binding #${binding.id} · mode ${store.activeMode(REPO, now)!.digest}` }]);
    // Approval policy §1.2: the tap's own person proof, bound to these exact words, so release and deploy count it.
    expect(approvalProofOf(store, "plan-5", "bob", scope.digest)).toMatchObject({ method: "chat" });
    expect(personApprovalOf(store, "plan-5")).toMatchObject({ ok: true, by: "bob", method: "chat" });
  });

  test("terms diet: a card whose whole text can't fit one Telegram message offers no Approve, only Toolroll", async () => {
    sign("bob");
    const ref = planWaiting("plan-long", "Refuse over-limit payouts", { goal: `Refuse over-limit payouts. ${"Every word of this goal is signed. ".repeat(150)}` });
    expect(store.getScope("plan-long")!.goal.length).toBeGreaterThan(5_000);
    planReady(ref, "plan-long");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
    const after = script.current(BOB, card.messageId);
    // Through the real bridge and the scripted Bot API: no live Approve under a cut card, the reason said, a link kept.
    expect(after.labels).not.toContain("Approve & start");
    expect(after.text).toContain("full terms don't fit in one chat message");
    expect(after.text.length).toBeLessThanOrEqual(4_000);
    expect(store.getScope("plan-long")!.approvedAt).toBeNull();
  });

  test("terms diet: a machine-written plan's card shows its words whole and the summary, and a usual setting changed before the yes refuses", async () => {
    sign("bob");
    const ref = planWaiting("plan-scout", "Refuse over-limit payouts", { proposedVia: "scout" });
    planReady(ref, "plan-scout");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
    const armed = script.current(BOB, card.messageId);
    // Every word (scopeTermsText), then the summary's other rows: who builds, what it may touch, the usual settings.
    expect(armed.text).toContain("Goal:\nRefuse over-limit payouts.");
    expect(armed.text).toMatch(/\nAgent: Claude [^\n]+ builds/);
    expect(armed.text).toContain(`\nFiles: only src/guard.ts\n${accessLine}`);
    expect(armed.text).toContain("Your usual project settings: checks Default");
    expect(armed.labels).toContain("Approve & start");
    // The card must still describe the usual settings at the second tap.
    if (process.platform === "win32") store.setProjectWrites(REPO, "anywhere", "alex", now);
    else store.setQualityDefault("strict", "alex", now);
    await tapIn(BOB, armed.token(/^Approve & start$/), card.messageId);
    expect(store.getScope("plan-scout")!.approvedAt).toBeNull();
    expect(script.current(BOB, card.messageId).text).toMatch(/changed/);
  });

  describe("a task from outside: its chat card takes a yes only where the full approval page does", () => {
    const ID = "plan-outside";
    const waiting = (title = "Refuse over-limit payouts") => {
      const ref = planWaiting(ID, title);
      store.recordTaskSource(ID, { flow: 0, card: 0, entry: 0 }, "{}", now);
      return ref;
    };
    const opened = async (ref: number) => {
      planReady(ref, ID);
      await pass();
      const card = script.cardWith(BOB, /^Review plan$/);
      await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
      return { messageId: card.messageId, armed: script.current(BOB, card.messageId) };
    };
    const written = () => ({ approved: store.getScope(ID)!.approvedAt, votes: store.handle.prepare("SELECT COUNT(*) AS n FROM scope_approval_vote WHERE task_id = ?").get(ID)!["n"] });
    /** One yes, on a copy of the state that is then taken back: what it answered and what it wrote. */
    const tried = (yes: () => ReturnType<typeof approve>) => {
      let answered: unknown;
      try {
        store.transact(() => {
          const result = yes();
          const basis = store.getScope(ID)!.approvalBasis;
          answered = { ...(result.ok ? { ok: true } : { ok: false, reason: result.reason }), ...written(), ...(result.ok ? { basis } : {}) };
          throw new Error("take it back");
        });
      } catch (error) { if ((error as Error).message !== "take it back") throw error; }
      return answered;
    };
    const binding = () => planApprovalFor(store, undefined, ID, now)?.binding;
    const page = (digest = store.getScope(ID)!.digest) => tried(() => approve(store, ID, "bob", now, digest, bobToken, {}, undefined, undefined, undefined, binding()));
    const chat = (terms = scopeTermsText(store.getScope(ID)!), expect = cardTermsDigest(terms), digest = store.getScope(ID)!.digest) =>
      tried(() => approve(store, ID, "bob", now, digest, "", {}, undefined, { modeDigest: "d", shown: { expect, terms } }, undefined, binding()));

    test("every word is on the card, and the yes seals exactly them, as this person's own", async () => {
      sign("bob");
      const { armed, messageId } = await opened(waiting());
      expect(armed.text).toContain(scopeTermsText(store.getScope(ID)!));
      await tapIn(BOB, armed.token(/^Approve & start$/), messageId);
      const scope = store.getScope(ID)!;
      expect(scope).toMatchObject({ approvedBy: "bob", approvedDigest: scope.digest, approvalBasis: "chat" });
      expect(approvalProofOf(store, ID, "bob", scope.digest)).toMatchObject({ method: "chat" });
      expect(personApprovalOf(store, ID)).toMatchObject({ ok: true });
    });

    test.each<[string, () => void, Record<string, unknown>]>([
      ["nothing in the way", () => {}, { ok: true }],
      ["they asked for it themselves", () => {
        store.setApprovalRules(REPO, { notRequester: true, protectProject: false, protectedPaths: [] }, "alex", now);
        store.handle.prepare("UPDATE task_ref SET filed_by = 'bob', filed_by_kind = 'person' WHERE external_id = ?").run(ID);
      }, { ok: false, reason: "requester", votes: 0 }],
      ["protected work: one vote of two", () => store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", now), { ok: false, reason: "second-approver", votes: 1 }],
      ["the organisation's policy", () => { store.setOrgPolicy({ providers: ["codex"], models: null, tools: null, ceiling: "escalated" }, "alex", now); }, { ok: false, reason: "policy", votes: 0 }],
      ["a cancelled task", () => store.setTaskState(ID, "cancelled", now), { ok: false, reason: "cancelled", votes: 0 }],
      ["no access to the project", () => { store.setAccountProjects("bob", ["/projects/other"], "alex", now); }, { ok: false, reason: "not-an-approver", votes: 0 }],
      ["no longer an approver", () => { store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'bob'").run(); }, { ok: false, reason: "not-an-approver", votes: 0 }],
    ])("the same answer as the page: %s", (_name, change, answer) => {
      waiting();
      change();
      expect(page()).toMatchObject(answer);
      expect(chat()).toMatchObject(answer);
    });

    test.each<[string, () => void]>([
      ["wider permissions", () => propose(store, { taskId: ID, goal: "Refuse over-limit payouts.", touches: ["src/guard.ts"], posture: "escalated", acceptance: [{ id: "c1", statement: "It works.", how: null, evidence: ["check"] }], now })],
      ["protected work", () => store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", now)],
      ["a protected path", () => store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/"] }, "alex", now)],
      ["another machine's terms", () => { store.handle.prepare("UPDATE task_scope SET proposed_via = 'scout' WHERE task_id = ?").run(ID); }],
    ])("%s needs a passkey or password now on the page, so an open card refuses it too", async (_name, change) => {
      const { armed, messageId } = await opened(waiting());
      change();
      // The page's own rule for a phone's approvals window and for a password it still remembers.
      expect(approvalWindowCovers(store, ID, "bob")).toBe(false);
      expect(planInChat(store, ID, "bob", now, "telegram", dir)).toEqual({ ok: false, why: "This plan needs your passkey or password now, so you approve it in Toolroll." });
      await tapIn(BOB, armed.token(/^Approve & start$/), messageId);
      expect(written()).toEqual({ approved: null, votes: 0 });
    });

    test("a project that asks for a passkey takes no yes from a card, not even one already open", async () => {
      const { armed, messageId } = await opened(waiting());
      setPasskeyRequiredForApprovals(store, true, REPO);
      await tapIn(BOB, armed.token(/^Approve & start$/), messageId);
      expect(written()).toEqual({ approved: null, votes: 0 });
      expect(chat()).toMatchObject({ ok: false, reason: "policy" });
    });

    test("words changed after the card was made, or other words than the task's, are refused", async () => {
      sign("bob");
      const { armed, messageId } = await opened(waiting());
      const before = store.getScope(ID)!, words = scopeTermsText(before);
      expect(chat(words.replace("over-limit", "all"))).toMatchObject({ ok: false, reason: "changed" });
      expect(chat(words, cardTermsDigest(`${words} `))).toMatchObject({ ok: false, reason: "changed" });
      propose(store, { taskId: ID, goal: "Pay everyone.", touches: ["src/guard.ts"], acceptance: [{ id: "c1", statement: "It pays.", how: null, evidence: ["check"] }], now });
      expect(chat(words, cardTermsDigest(words), before.digest)).toMatchObject({ ok: false, reason: "changed" });
      expect(chat(words, cardTermsDigest(words))).toMatchObject({ ok: false, reason: "changed" });
      await tapIn(BOB, armed.token(/^Approve & start$/), messageId);
      expect(written()).toEqual({ approved: null, votes: 0 });
      expect(script.current(BOB, messageId).text).toMatch(/changed/);
    });
  });

  test("terms diet: a machine-written plan whose summary names a folder on this computer offers no Approve in chat", async () => {
    sign("bob");
    if (process.platform === "win32") store.setProjectSandbox(REPO, { readDeny: ["~/.ssh"], machLookup: [] }, "alex", now);
    const ref = planWaiting("plan-private", "Refuse over-limit payouts", { proposedVia: "scout" });
    if (process.platform !== "win32") privateSummary(store, "plan-private", now);
    expect(scopeTermsText(store.getScope("plan-private")!)).not.toContain("~/.ssh");
    planReady(ref, "plan-private");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
    const after = script.current(BOB, card.messageId);
    expect(after.text).not.toContain("~/.ssh");
    expect(after.text).toContain("name a key or a folder on this computer");
    expect(after.labels).not.toContain("Approve & start");
  });

  test("c2: Not now leaves the plan waiting; a plan that changed after the card was sent acts on nothing", async () => {
    sign("bob");
    const ref = planWaiting("plan-6", "Refuse over-limit payouts");
    planReady(ref, "plan-6");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, card.token(/^Review plan$/), card.messageId);
    const terms = script.current(BOB, card.messageId).text.replace(/\n\nApprove and start .*$/, "");
    const yes = script.current(BOB, card.messageId).token(/^Approve & start$/);
    propose(store, { taskId: "plan-6", goal: "Refuse over-limit payouts, and log each refusal.", touches: ["src/guard.ts"], budgetMicrousd: 2_000_000,
      acceptance: [{ id: "c1", statement: "Over-limit payouts are refused.", how: null, evidence: ["check"] }], now });
    await tapIn(BOB, yes, card.messageId);
    expect(script.current(BOB, card.messageId).text).toBe(`${terms}\n\nThe plan changed since this card was sent. Nothing was done.`);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Review & start ↗"]);
    expect(store.getScope("plan-6")!.approvedDigest).toBeNull();

    // Past the two-minute batch: the next plan is its own message.
    now = new Date(now.getTime() + 3 * 60_000);
    const other = planWaiting("plan-edit", "Log refused payouts");
    const apply = stagePlanEdit(store, dir, "plan-edit", now);
    planReady(other, "plan-edit");
    await pass();
    const editCard = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, editCard.token(/^Review plan$/), editCard.messageId);
    const approveEdit = script.current(BOB, editCard.messageId).token(/^Approve & start$/);
    apply();
    await tapIn(BOB, approveEdit, editCard.messageId);
    expect(script.current(BOB, editCard.messageId).text).toContain("The plan changed");
    expect(store.getScope("plan-edit")!.approvedDigest).toBeNull();
    now = new Date(now.getTime() + 3 * 60_000);
    const later = planWaiting("plan-7", "Log refused payouts");
    planReady(later, "plan-7");
    await pass();
    const next = script.cardWith(BOB, /^Review plan$/);
    await tapIn(BOB, next.token(/^Review plan$/), next.messageId);
    const nextTerms = script.current(BOB, next.messageId).text.replace(/\n\nApprove and start .*$/, "");
    await tapIn(BOB, script.current(BOB, next.messageId).token(/^Not now$/), next.messageId);
    expect(script.current(BOB, next.messageId).text).toBe(`${nextTerms}\n\nNot now. It waits for you in Work.`);
    expect(script.current(BOB, next.messageId).labels).toEqual(["Edit ↗"]);
    expect(store.getScope("plan-7")!.approvedDigest).toBeNull();
  });

  test("c2: a person's standing approves in chat; their own mode's limits still hold, and protected work takes a vote each", async () => {
    const id = "plan-8";
    planWaiting(id, "Refuse over-limit payouts");
    const why = () => { const plan = planInChat(store, id, "bob", now, "telegram"); return plan.ok ? "in chat" : plan.why; };
    expect(why()).toBe("in chat");
    sign("bob", { chatApprove: false });
    expect(why()).toBe("in chat");
    sign("alex");
    expect(why()).toBe("in chat");
    sign("bob", { perAttemptBudgetMicrousd: 1_000_000 });
    expect(why()).toBe("This plan has a $2.00 attempt limit, more than your mode's $1.00.");
    sign("bob");
    expect(why()).toBe("in chat");
    propose(store, { taskId: id, goal: "Refuse over-limit payouts.", touches: ["src/guard.ts"], budgetMicrousd: 2_000_000, posture: "escalated",
      acceptance: [{ id: "c1", statement: "Over-limit payouts are refused.", how: null, evidence: ["check"] }], now });
    expect(why()).toBe("This plan asks for more access than your mode allows.");
    sign("bob", { permissionDefault: "escalated" });
    expect(why()).toBe("in chat");
    // A saved plan that can't be read back is never approved unseen.
    const planRoute = store.routeAuthorityFor(store.refFor("built-in", id).id, "planner");
    if (!planRoute?.ok) throw new Error("plan route fixture");
    const plannerRun = store.startRun({ taskRef: store.refFor("built-in", id).id, leaseId: "l-plan", runner: RUNNER, role: "planner", branch: "so/p", worktree: "/pool/p", route: planRoute.stamp, now });
    store.saveArtifact({ run: plannerRun, kind: "plan", key: `${plannerRun}/plan.json`, bytesOriginal: 2, bytesStored: 2, truncated: false, sha256: "0".repeat(64), capture: "planner" }, now);
    expect(planInChat(store, id, "bob", now, "telegram", dir)).toEqual({ ok: false, why: "The saved plan could not be verified. Ask for a new plan." });
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/"] }, "alex", now);
    expect(why()).toBe("The saved plan could not be verified. Ask for a new plan.");

    // Pushed, it keeps the card's ordinary link: no act rides it.
    planReady(store.refFor("built-in", id).id, id);
    await pass();
    const pushed = [...script.inChat(BOB)].reverse().find(call => call.method === "sendMessage" && String(call.params["text"]).includes("plan ready"))!;
    expect(script.buttons(pushed).map(one => [one.text, one.url])).toEqual([["Review & start", `${ORIGIN}/t/${id}?decide=1`]]);
  });

  test("c2: a ready pull request merges in chat with two taps under the term, bound to its commit; otherwise a link", async () => {
    const { run, head, publication, ready } = readyPullRequest("merge-9");

    // Turned off by the person: the link.
    setChatApproval(store, { approver: "bob", scope: ALL_PROJECTS, enabled: false, via: "test" }, now);
    ready();
    await pass();
    const linked = [...script.inChat(BOB)].reverse().find(call => call.method === "sendMessage" && String(call.params["text"]).includes("Ready to merge"))!;
    expect(script.buttons(linked).map(one => [one.text, one.callback_data === undefined])).toEqual([["Merge", true]]);
    expect(mergeInChat(store, "merge-9", run, "bob", now, "telegram")).toEqual({ ok: false, why: "You turned off approving from chat for this project." });
    // Their own signed mode doesn't reopen what they turned off. Only with nothing saved does the mode count.
    sign("bob");
    expect(mergeInChat(store, "merge-9", run, "bob", now, "telegram")).toEqual({ ok: false, why: "You turned off approving from chat for this project." });
    store.handle.prepare("DELETE FROM chat_approval_setting WHERE approver = 'bob'").run();
    now = new Date(now.getTime() + 60_000);
    ready();
    await pass();
    const card = script.cardWith(BOB, /^Merge$/);
    expect(card.labels).toEqual(["Merge", "Open result ↗"]);
    await tapIn(BOB, card.token(/^Merge$/), card.messageId);
    expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\nMerge "Keep the guard readable"?`);
    expect(merges).toEqual([]);
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
    expect(merges).toEqual([{ runId: run, by: "bob" }]);
    expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\n✓ Merged.`);
    // The approval is ledgered with the tap; what GitHub did is its own line.
    const via = `via telegram · chat binding #${store.liveTelegramBindingFor(BOT, String(BOB))!.id} · mode ${store.activeMode(REPO, now)!.digest} · ${head.slice(0, 12)}`;
    expect(store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = 'merge approved in chat'").all()).toEqual([{ outcome: "approved", detail: via }]);
    expect(store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = 'merge from chat'").all()).toEqual([{ outcome: "merged", detail: via }]);
    // A commit pushed after the card: the next card's Yes acts on nothing.
    store.handle.prepare("UPDATE pull_request_follow SET ready_head = ? WHERE publication = ?").run("c".repeat(40), publication);
    expect(mergeInChat(store, "merge-9", run, "bob", now, "telegram")).toEqual({ ok: false, why: "This pull request changed since this card was sent." });
  });

  test("c2: a chat merge GitHub refuses is ledgered as failed, with why, and the card keeps a way to the task", async () => {
    const { run, head, ready } = readyPullRequest("merge-12");
    sign("bob");
    ready();
    await pass();
    const card = script.cardWith(BOB, /^Merge$/);
    await tapIn(BOB, card.token(/^Merge$/), card.messageId);
    // Nothing is ledgered before the Yes.
    mergeAnswer = { ok: false, message: "Checks are failing, so it can't merge." };
    expect(store.handle.prepare("SELECT 1 FROM action_ledger WHERE action = 'merge approved in chat'").all()).toEqual([]);
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
    expect(merges).toEqual([{ runId: run, by: "bob" }]);
    expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\n✗ Not merged: Checks are failing, so it can't merge.`);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Open task ↗"]);
    const via = `via telegram · chat binding #${store.liveTelegramBindingFor(BOT, String(BOB))!.id} · mode ${store.activeMode(REPO, now)!.digest} · ${head.slice(0, 12)}`;
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = 'merge approved in chat'").all()).toEqual([{ outcome: "approved" }]);
    expect(store.handle.prepare("SELECT actor, task_id, run_id, outcome, detail FROM action_ledger WHERE action = 'merge from chat'").all())
      .toEqual([{ actor: "bob", task_id: "merge-12", run_id: run, outcome: "failed", detail: `${via} · Checks are failing, so it can't merge.` }]);
  });

  test("c2: a repaint Telegram refuses keeps the card's old buttons working; after Not now a later card for the plan gets fresh ones", async () => {
    sign("bob");
    const ref = planWaiting("plan-13", "Refuse over-limit payouts");
    planReady(ref, "plan-13");
    await pass();
    const card = script.cardWith(BOB, /^Review plan$/);
    const first = card.token(/^Review plan$/);

    // A second notice for the plan within the batch window repaints the card; Telegram refuses the edit.
    now = new Date(now.getTime() + 20_000);
    script.editFailures.push({ chat: BOB, description: "Bad Request: too many edits" });
    store.enqueueNotification({ dedupeKey: "plan-ready:plan-13:again", kind: "plan-ready", subject: "plan-13: plan ready for review", body: "Still waiting for you.", source: { taskRef: ref } }, now);
    await pass();
    expect(script.inChat(BOB).some(call => call.method === "editMessageText (refused)")).toBe(true);
    expect(script.current(BOB, card.messageId).token(/^Review plan$/)).toBe(first);
    // The buttons still showing still work.
    await tapIn(BOB, first, card.messageId);
    expect(script.current(BOB, card.messageId).text).toMatch(/\n\nApprove and start "Refuse over-limit payouts"\? This approves exactly this plan\.$/);
    // The next notice repaints it, and only the new buttons act.
    const before = script.current(BOB, card.messageId).token(/^Approve & start$/);
    now = new Date(now.getTime() + 20_000);
    store.enqueueNotification({ dedupeKey: "plan-ready:plan-13:again-2", kind: "plan-ready", subject: "plan-13: plan ready for review", body: "Still waiting for you.", source: { taskRef: ref } }, now);
    await pass();
    expect(script.current(BOB, card.messageId).labels).toEqual(["Review plan", "Details ↗"]);
    await tapIn(BOB, before, card.messageId);
    expect(script.acks().at(-1)).toBe("That button was already used or has expired.");

    // Not now spends this card's buttons.
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Review plan$/), card.messageId);
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Not now$/), card.messageId);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Edit ↗"]);
    // A later notice in the same window repaints the card with fresh buttons, not the spent ones.
    now = new Date(now.getTime() + 20_000);
    store.enqueueNotification({ dedupeKey: "plan-ready:plan-13:later", kind: "plan-ready", subject: "plan-13: plan ready for review", body: "Still waiting for you.", source: { taskRef: ref } }, now);
    await pass();
    const repainted = script.current(BOB, card.messageId);
    expect(repainted.labels).toEqual(["Review plan", "Details ↗"]);
    expect(repainted.token(/^Review plan$/)).not.toBe(first);
    await tapIn(BOB, repainted.token(/^Review plan$/), card.messageId);
    expect(script.current(BOB, card.messageId).labels).toEqual(["Approve & start", "Edit ↗", "Not now"]);
    await tapIn(BOB, script.current(BOB, card.messageId).token(/^Not now$/), card.messageId);

    // And past the window, a new message with fresh buttons that act.
    now = new Date(now.getTime() + 3 * 60_000);
    store.enqueueNotification({ dedupeKey: "plan-ready:plan-13:tomorrow", kind: "plan-ready", subject: "plan-13: plan ready for review", body: "Still waiting for you.", source: { taskRef: ref } }, now);
    await pass();
    const fresh = script.cardWith(BOB, /^Review plan$/);
    expect(fresh.messageId).not.toBe(card.messageId);
    await tapIn(BOB, fresh.token(/^Review plan$/), fresh.messageId);
    await tapIn(BOB, script.current(BOB, fresh.messageId).token(/^Approve & start$/), fresh.messageId);
    expect(store.getScope("plan-13")).toMatchObject({ approvedBy: "bob", approvalBasis: "chat" });
  });

  test("c1: a decide button tapped from another chat is answered with why, and does nothing", async () => {
    readyResult("guard-14", "Keep the guard readable");
    await pass();
    const card = script.cardWith(BOB, /^Accept$/);
    const before = script.acks().length;
    const tap = (from: number, chat: { id: number; type: string }) => {
      script.updates.push([{ update_id: nextUpdate++, callback_query: { id: `cb-${nextUpdate}`, data: card.token(/^Accept$/), from: { id: from },
        message: { message_id: card.messageId, chat, text: card.text } } }]);
      return pass();
    };
    // Bob, from a group chat; a stranger, from their own.
    await tap(BOB, { id: -900, type: "group" });
    await tap(9191, { id: 9191, type: "private" });
    expect(script.acks().slice(before)).toEqual([
      "These buttons work only in your own chat with the bot. Nothing was done.",
      "These buttons work only for the person they were sent to. Nothing was done.",
    ]);
    expect(assignment("guard-14")?.state).toBe("ready-to-check");
    expect(script.current(BOB, card.messageId).labels).toEqual(["Accept", "Send back", "Open result ↗"]);
  });

  test("c3: an agent's question pushes with its options as buttons, and a tap answers it", async () => {
    const ref = placed("payout-10", "Guard the payout path");
    const authority = store.routeAuthorityFor(ref, "builder");
    const run = store.startRun({ taskRef: ref, leaseId: "l-q", runner: RUNNER, branch: "so/q", worktree: "/pool/q",
      ...(authority?.ok ? { route: authority.stamp } : { route: { routeDigest: "legacy", phase: "build" as const, provider: "claude", model: null, chosen: "legacy" as const } }), now });
    const decision = store.saveDecision({ run, urgency: "blocking", recap: "The payout guard needs a policy call.", question: "Fail open or fail closed?",
      options: [{ id: "open", label: "Fail open", consequence: "Bad payouts slip through.", reversible: true }, { id: "closed", label: "Fail closed", consequence: "Payouts pause.", reversible: true }],
      recommendation: "closed" }, now);
    store.enqueueNotification({ source: { run }, dedupeKey: `decision:${decision}`, kind: "decision", subject: "payout-10 parked a decision", body: "q" }, now);
    await pass();
    const card = script.cardWith(BOB, /^Fail closed/);
    expect(card.text).toContain("Decide: Fail open or fail closed?\n• Fail open: Bad payouts slip through.\n• Fail closed (recommended): Payouts pause.");
    expect(card.labels).toEqual(["Fail open", "Fail closed ✓"]);
    await tapIn(BOB, card.token(/^Fail closed/), card.messageId);
    expect(store.getDecision(decision)).toMatchObject({ state: "answered", choice: "closed", answeredBy: "bob", answeredVia: "telegram" });
  });

  describe("a youiyoux pass's card", () => {
    /** One youiyoux change request filed as a task, as the intake files it (youiyoux-intake.ts). */
    const fileRequest = (id: string, title: string, task: Record<string, unknown> = {}, kind: "change" | "options" = "change"): string => {
      const read = readYouiyouxRequest({ schema: "youi.request/v1", id, project: "alpha", kind, status: "open", body: title,
        author: { kind: "person", name: "Rosa" }, createdAt: now.toISOString(), updatedAt: now.toISOString(), target: { route: "/flows", scope: "element", name: "Button" },
        task: { title, goal: `Make ${title.toLowerCase()} on /flows.`, touches: ["src/button.tsx"], touchesKnown: true, not: ["New dependencies"],
          acceptance: [{ statement: `${title} is done`, evidence: ["screenshot"] }], ...task }, thread: [] });
      if (!read.ok) throw new Error("request fixture");
      const made = fileYouiyouxRequest(store, REPO, read.value, now);
      if (made.made !== "filed") throw new Error(`request not filed: ${JSON.stringify(made)}`);
      return made.taskId;
    };
    const chatApprovalOn = () => expect(setChatApproval(store, { approver: "bob", scope: REPO, enabled: true, via: "test" }, now).ok).toBe(true);
    const proofs = (taskId: string) => store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = ? AND task_id = ?").all(APPROVAL_PROOF, taskId).length;

    test("y1: one card per pass shows every word of each task, and Approve all approves exactly them, each with its own proof", async () => {
      chatApprovalOn();
      const calm = fileRequest("r-0000000001", "Calmer button");
      const wide = fileRequest("r-0000000002", "Wider page", { touches: [], touchesKnown: false, why: "Every page" });
      noteYouiyouxFiled(store, [calm, wide], now);
      await pass();
      const card = script.cardWith(BOB, /^Approve all \(2\)$/);
      // Task sizing is off by default: neither request is clearly tiny, so each plans first, and its terms say why.
      const agent = "Planned first: task sizing is off (Settings → General)\n\nAgent: Claude Sonnet plans, builds, fixes and reviews (medium change: everyday agents)";
      const starting = [...(process.platform === "win32" ? [] : [computerAccess]), "Starting allows: file edits and routine commands; anything risky stops · no attempt limit"];
      // One card for the pass, not one per request.
      expect(script.inChat(BOB).filter(call => call.method === "sendMessage" && String(call.params["text"]).includes("youiyoux change requests"))).toHaveLength(1);
      expect(card.text).toBe([
        "2 youiyoux change requests wait for you · alpha", "",
        "1. Calmer button", "Goal:", "From youiyoux request r-0000000001 on /flows.", "", "Make calmer button on /flows.", "", "Not this:", "- New dependencies", "",
        "Files: src/button.tsx", "", "Done when:", "• Calmer button is done (screenshot)", "", ...starting, "",
        // Then the approval summary's other rows, bound with the words (approval-summary.ts).
        agent, "Files: only src/button.tsx", accessLine, "Tools: file edits and routine commands; anything risky stops", "May cost: No spend cap · stops at its time limit (20 min without progress)", "", usualSettingsLine, "",
        "2. Wider page", "Goal:", "From youiyoux request r-0000000002 on /flows.", "", "Make wider page on /flows.", "", "Not this:", "- New dependencies", "",
        "Files: any file (no file list)", "", "Done when:", "• Wider page is done (screenshot)", "", ...starting, "",
        agent, "Files: any file in the project", accessLine, "Tools: file edits and routine commands; anything risky stops", "May cost: No spend cap · stops at its time limit (20 min without progress)", "", usualSettingsLine,
      ].join("\n"));
      expect(card.labels).toEqual(["Approve all (2)", "Approve 1", "Open 1 ↗", "Approve 2", "Open 2 ↗"]);
      // A plain plan card never approves a change request: only its own card, which shows every word.
      expect(planInChat(store, calm, "bob", now, "telegram", dir)).toMatchObject({ ok: false });

      await tapIn(BOB, card.token(/^Approve all/), card.messageId);
      expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\nApprove 2 tasks?`);
      expect(store.getScope(calm)!.approvedAt).toBeNull();
      await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
      for (const id of [calm, wide]) {
        expect(store.getScope(id)).toMatchObject({ approvedBy: "bob", approvalBasis: "chat", approvedDigest: store.getScope(id)!.digest });
        expect(proofs(id)).toBe(1);
      }
      expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\n✓ Approved "Calmer button", "Wider page". Work starts when a worker is free.`);
    });

    test("y1b: an options request comes on the same card, every word shown, and approves the same way", async () => {
      chatApprovalOn();
      const file = ".youi/proposals/p-0000000007.json";
      const looks = fileRequest("r-0000000007", "Options for the button", { touches: [file], offer: { proposal: "p-0000000007", file, choices: {}, text: true } }, "options");
      const calm = fileRequest("r-0000000008", "Calmer button");
      noteYouiyouxFiled(store, [looks, calm], now);
      await pass();
      const card = script.cardWith(BOB, /^Approve all \(2\)$/);
      expect(card.text.split("\n").slice(0, 8)).toEqual(["2 youiyoux requests wait for you · alpha", "", "1. Options for the button", "Goal:", "From youiyoux request r-0000000007 on /flows.", "",
        "Make options for the button on /flows.", ""]);
      expect(card.text).toContain(`Files: ${file}\n`);
      await tapIn(BOB, card.token(/^Approve 1$/), card.messageId);
      await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
      expect(store.getScope(looks)).toMatchObject({ approvedBy: "bob", approvalBasis: "chat" });
      expect(proofs(looks)).toBe(1);
      expect(store.getScope(calm)!.approvedAt).toBeNull();
      // Its own card only: a plain plan card never approves it either.
      expect(planInChat(store, looks, "bob", now, "telegram", dir)).toMatchObject({ ok: false });
    });

    test("y2: a task whose terms changed after the card was sent is named and left out, never approved on the old words", async () => {
      chatApprovalOn();
      const calm = fileRequest("r-0000000003", "Calmer button");
      const wide = fileRequest("r-0000000004", "Wider page");
      noteYouiyouxFiled(store, [calm, wide], now);
      await pass();
      const card = script.cardWith(BOB, /^Approve all \(2\)$/);
      await tapIn(BOB, card.token(/^Approve all/), card.messageId);
      const scope = store.getScope(wide)!;
      propose(store, { taskId: wide, goal: `${scope.goal}\nAlso delete the tests.`, outOfScope: scope.outOfScope, touches: scope.touches, acceptance: scope.acceptance, now });
      await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
      expect(store.getScope(calm)!.approvedBy).toBe("bob");
      expect(store.getScope(wide)!.approvedAt).toBeNull();
      expect(proofs(wide)).toBe(0);
      // The card names it, then shows what still waits as it reads now, every word, with its own Approve.
      const after = script.current(BOB, card.messageId);
      expect(after.text).toMatch(/^✓ Approved "Calmer button"\. Work starts when a worker is free\.\n✗ Not approved: "Wider page": its terms changed since this card was sent\n\nA youiyoux change request waits for you · alpha\n\n1\. Wider page\n/);
      expect(after.text).toContain("Also delete the tests.");
      expect(after.labels).toEqual(["Approve & start", "Open in Toolroll ↗"]);
    });

    test("terms diet: a usual setting changed after a youiyoux card was sent leaves its tasks out, never approved on the old summary", async () => {
      chatApprovalOn();
      const calm = fileRequest("r-0000000011", "Calmer button");
      noteYouiyouxFiled(store, [calm], now);
      await pass();
      const card = script.cardWith(BOB, /^Approve & start$/);
      // Each task's words whole, then its summary rows.
      expect(card.text).toContain("\nAgent: ");
      expect(card.text).toContain("Your usual project settings: ");
      await tapIn(BOB, card.token(/^Approve & start$/), card.messageId);
      store.setQualityDefault("strict", "alex", now);
      await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
      expect(store.getScope(calm)!.approvedAt).toBeNull();
      expect(proofs(calm)).toBe(0);
      expect(script.current(BOB, card.messageId).text).toContain("its terms changed since this card was sent");
    });

    test("terms diet: a folder named only in the summary beside the words keeps that task in Toolroll", async () => {
      chatApprovalOn();
      if (process.platform === "win32") store.setProjectSandbox(REPO, { readDeny: ["~/.ssh"], machLookup: [] }, "alex", now);
      const calm = fileRequest("r-0000000012", "Calmer button");
      if (process.platform !== "win32") privateSummary(store, calm, now);
      expect(scopeTermsText(store.getScope(calm)!)).not.toContain("~/.ssh");
      noteYouiyouxFiled(store, [calm], now);
      await pass();
      const card = script.cardWith(BOB, /^Open in Toolroll$/);
      expect(card.text).not.toContain("~/.ssh");
      expect(card.text).toContain("Calmer button: its terms name a key or a folder on this computer");
      expect(card.labels).toEqual(["Open in Toolroll ↗"]);
    });

    test("y3: a task whose full terms don't fit in one message, or would show a private folder, is named with its link, and Approve never covers it", async () => {
      chatApprovalOn();
      const calm = fileRequest("r-0000000005", "Calmer button");
      const long = fileRequest("r-0000000006", "Long page", { goal: `Rework the page. ${"Every paragraph keeps its words. ".repeat(110)}` });
      const home = fileRequest("r-0000000009", "Notes page", { goal: "Copy the layout from /Users/rosa/notes/page.html." });
      noteYouiyouxFiled(store, [calm, long, home], now);
      await pass();
      const card = script.cardWith(BOB, /^Approve 1$/);
      expect(card.text).toContain("1. Calmer button\nGoal:");
      expect(card.text).not.toContain("Every paragraph keeps its words.");
      expect(card.text).toContain("Open in Toolroll to approve:\n2. Long page: its full terms don't fit in one chat message\n3. Notes page: its terms name a key or a folder on this computer");
      expect(card.text).not.toContain("rosa");
      expect(card.labels).toEqual(["Approve 1", "Open 1 ↗", "Open 2 ↗", "Open 3 ↗"]);
      await tapIn(BOB, card.token(/^Approve 1$/), card.messageId);
      expect(script.current(BOB, card.messageId).text).toBe(`${card.text}\n\nApprove and start "Calmer button"?`);
      await tapIn(BOB, script.current(BOB, card.messageId).token(/^Yes$/), card.messageId);
      expect(store.getScope(calm)!.approvedBy).toBe("bob");
      for (const id of [long, home]) expect(store.getScope(id)!.approvedAt).toBeNull();
      // What still waits can't be approved here: only its links.
      expect(script.current(BOB, card.messageId).labels).toEqual(["Open 1 ↗", "Open 2 ↗"]);
    });

    test("y4: with approving from chat turned off, the card still arrives with each task's link, and nothing approves", async () => {
      setChatApproval(store, { approver: "bob", scope: ALL_PROJECTS, enabled: false, via: "test" }, now);
      const calm = fileRequest("r-0000000007", "Calmer button");
      const wide = fileRequest("r-0000000008", "Wider page", { touches: [], touchesKnown: false });
      noteYouiyouxFiled(store, [calm, wide], now);
      await pass();
      const card = script.cardWith(BOB, /^Open 1$/);
      expect(card.labels).toEqual(["Open 1 ↗", "Open 2 ↗"]);
      expect(card.text).toBe([
        "2 youiyoux change requests wait for you · alpha", "",
        "You turned off approving from chat for this project. Open each to approve it in Toolroll.", "",
        // In short, as chat text always is (a route reads as a path there).
        "1. Calmer button", "Files: src/button.tsx", "Make calmer button on [path]", "",
        "2. Wider page", "Files: any file (no file list)", "Make wider page on [path]",
      ].join("\n"));
      expect(card.rows.find(one => one.text === "Open 2")!.url).toBe(`${ORIGIN}/chat?task=${encodeURIComponent(wide)}#task-chat-action`);
      expect(store.getScope(calm)!.approvedAt).toBeNull();
    });
  });
});
