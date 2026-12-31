import { approvePlan, planApprovalFor, currentDocument, PLAN_UNAVAILABLE } from "./plan-approval.js";
/** Decisions finish in the chat app. A pushed card about a result, a failed task, a plan waiting for approval or a
 * pull request ready to merge carries buttons that act in place: Accept and finish, Request changes, Retry,
 * Approve & start, Merge. Every act that changes something asks twice ("Accept and finish 'X'? [Yes] [Cancel]"),
 * and each button is one opaque token bound to the exact result, receipt, plan or commit the card showed: a card a
 * newer result, a finished task or a changed plan has overtaken says so and acts on nothing.
 *
 * A person with the authority approves a plan or merges from their own linked chat by default (owner's decision,
 * docs/plans/toolroll-cards.md); their own off or limits (chat-approval.ts) and a signed mode's chatApprove term still
 * hold. A tap is theirs alone, and the card binds it to the exact terms. The change requests one youiyoux pass filed come as one card that shows every word of each
 * task's terms, with Approve all and each one's own Approve (the requests card, below).
 *
 * The same in every chat app: Telegram's bridge and the shared engine Slack, Discord and Teams run on (chat-delivery.ts)
 * offer, mint and answer these through the same tokens (the `channel` column). Every act runs through the door the
 * console uses. */
import { routeChangeOf } from "./route-change.js";
import { CONFIRM_TTL_MS, NIGHTLY_CHECK_ONLY, RELEASE_MERGES_ONLY, nightlyTaskRef, releaseTaskRef } from "./store.js";
import { DECIDE_ACTS, readDecideActionRow, type DecideActionRow } from "./contracts/chat-callback-rows.js";
import type { ContractResult } from "./contracts/contract.js";
import { createHash, randomBytes } from "node:crypto";
import { acceptAndCompleteAsOperator, askAboutResult, assignmentOf, owedAcceptance } from "./assignment.js";
import { chatControlHref, chatResultHref } from "./chat-controls.js";
import { taskLinkOf } from "./task-link.js";
import { applyChatTaskAction, chatTaskStamp } from "./chat-task-actions.js";
import { chatTitle } from "./chat-voice.js";
import { readVerifiedArtifact } from "./evidence.js";
// Words a chat message never carries — a key, or an absolute folder on this computer — by the one rule every outbound
// message shares (outbound-privacy.ts).
import { outboundPrivate, privateWords } from "./outbound-privacy.js";
import { chatApproveMode } from "./chat-approval.js";
import { parseExecutionPlanDocument } from "./plan.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { pullRequestFollowOf } from "./pull-request-flow.js";
import { requestResultChanges } from "./result-actions.js";
import { revisionSourceOf } from "./result-review.js";
import type { Scope } from "./scope.js";
import { APPROVAL_PROOF, RELEASE_PASSKEY_REQUIRED, approvalOf, approvalProofDetail, approvalWindowCovers, deployGateScope, quarantinedAuthor, releaseCheckScope } from "./scope.js";
import { releaseSheetHref } from "./release-approval.js";
import { gateWords } from "./approval-policy.js";
import { releaseCardOf, type ReleaseCard } from "./release-card.js";
import type { Store } from "./store.js";
import { releaseCiHoldOf, releaseCiHoldWords } from "./release-ci-hold.js";
import { phoneText, projectLabel } from "./telegram-status.js";
import { cardTermsDigest, chatLimitProblem, permissionPlainWords, scopeTermsText, shownAsWritten, shownTermsDigest } from "./chat-terms.js";
import { issueImported } from "./task-source.js";
import { approvalSummaryOf, EVIDENCE_WORDS, summaryContextOf, summaryText, type SummaryRow } from "./approval-summary.js";
import { YOUIYOUX_CARD_KIND, YOUIYOUX_FILED_VIA, YOUIYOUX_HOME_PATH } from "./contracts/youiyoux-request.js";
import { FILED_PER_PASS, requestKindWord, requestPassOf } from "./youiyoux-intake.js";
import { discordPlain } from "./reply-shape.js";
import { PLATFORM_LIMITS } from "./text-limits.js";
import { soloChatSeatRefusal } from "./install-mode.js";

export { permissionPlainWords };

/** The tokens live in chat_decide_action and the open "What should change?" in chat_decide_prompt (store.ts). */
type DecideAct = (typeof DECIDE_ACTS)[number];
export type DecideTarget =
  | { kind: "result"; taskId: string; run: number }
  | { kind: "failed"; taskId: string }
  | { kind: "plan"; taskId: string }
  | { kind: "merge"; taskId: string; run: number }
  /** The tasks one youiyoux pass filed (youiyoux-intake.ts), named by any one of them. */
  | { kind: "requests"; taskId: string };
export type DecideChannel = "telegram" | "slack" | "discord" | "teams";
/** Who is tapping, where: one paired person's binding on one channel, and the chat the card is in. */
export type DecideSeat = { channel: DecideChannel; binding: number; chat: string; approver: string; generation: number };
export type DecideLink = { label: string; path: string };
/** A button as a channel draws it: an act (its token) or a link to the console. */
export type DecideButton = { label: string; token: string } | { label: string; link: DecideLink };

/** The words, said once. */
export const DECIDE_LABELS = {
  accept: "Accept",
  changes: "Send back",
  retry: "Retry",
  approve: "Approve & start",
  "not-now": "Not now",
  merge: "Merge",
  look: "Look first",
  /** A result's one link (docs/plans/plain-toolroll.md P1.5). */
  open: "Open result",
  /** A plan card's one button: it shows the full terms, and the Approve sits under them. Never an approval itself. */
  review: "Review plan",
  details: "Details",
  edit: "Edit",
  yes: "Yes",
  cancel: "Cancel",
} as const;

const OFFER_TTL_MS = 7 * 86_400_000;
const CHANNEL_NAMES: Record<DecideChannel, string> = { telegram: "Telegram", slack: "Slack", discord: "Discord", teams: "Teams" };
const PROMPT_TTL_MS = 30 * 60_000;
const WHAT_SHOULD_CHANGE = "What should change?";

/** `taskId`: the task the button acts on, when it isn't the card's own (a youiyoux card's one-task Approve). */
type ActSpec = { act: DecideAct; run: number | null; digest: string; label?: string; taskId?: string };
/** What a card offers: an optional replacement text (the plan card) and rows of acts and links; a release card also
 * sends its full terms as a file with it (`file`), where the chat app can. */
export type DecideOffer = { text: string | null; rows: Array<Array<ActSpec | DecideLink>>; file?: { name: string; text: string } };

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const isAct = (one: ActSpec | DecideLink): one is ActSpec => "act" in one;
const title = (store: Store, taskId: string): string => phoneText(chatTitle(store, taskId), 60);

// ---- the chatApprove term ----------------------------------------------------------

export { chatApproveMode };


/** A plan this person's chat may approve now: the term, the plan's exact bytes, and none of the reasons it must open
 * Toolroll instead. `digest` binds the scope and the plan document the card shows. */
export function planInChat(store: Store, taskId: string, approver: string, now: Date, channel: DecideChannel, root?: string,
  /** A youiyoux card asking (requestsOffer): its own words are checked there, every one shown. */
  from?: "requests"):
  { ok: true; modeDigest: string; source: "setting" | "mode"; digest: string; scope: Scope; whole: boolean } | { ok: false; why: string } {
  // A change request's terms are outside text: they approve in chat only on its own card, which shows every word.
  if (from !== "requests" && store.filedViaOf(taskId) === YOUIYOUX_FILED_VIA) return { ok: false, why: OUTSIDE_TERMS };
  const ref = store.lookupRef(taskId);
  const scope = store.getScope(taskId);
  if (ref === null || ref.repo === null || scope === null) return { ok: false, why: "This plan isn't available now." };
  // Approved only as dispatch reads it (approval policy): an old seal a lead token made, or one whose authority has
  // ended, is no approval, so the person can approve it here.
  if (approvalOf(scope).approved && store.modeApprovalLive(ref.id, now)) return { ok: false, why: "This plan is already approved." };
  if (ref.plan === "requested") return { ok: false, why: "The plan is still being written." };
  const mode = chatApproveMode(store, ref.repo, approver, now, channel);
  if (!mode.ok) return mode;
  if (store.getTask(taskId)?.state === "cancelled" || store.getTask(taskId)?.state === "done") return { ok: false, why: "This task is already finished." };
  const family = store.taskFamilyOf(taskId, [ref.repo], false);
  if (family === null || family.problem !== null || family.current.id !== taskId) return { ok: false, why: "A newer version of this task is current." };
  // Terms a machine wrote, or that came from outside: a person reads every word before a yes, so the card shows them whole.
  // The seal (store.ts) refuses a yes to an outside task's terms from any smaller card.
  const outside = issueImported(store, taskId);
  const whole = ref.coordinatorCid !== null || quarantinedAuthor(scope.proposedVia ?? null) || outside;
  // Work from outside that a phone would ask a passkey for now (protected work, wider permissions, another machine's
  // terms) isn't approved by a tap in a chat either.
  if (outside && !approvalWindowCovers(store, taskId, approver)) return { ok: false, why: "This plan needs your passkey or password now, so you approve it in Toolroll." };
  if (scope.profileState === "unresolved" || scope.routeEra == null || (scope.termsProblem ?? null) !== null) return { ok: false, why: "This plan can't say exactly which agents run, so you approve it in Toolroll." };
  const limited = chatLimitProblem(scope, mode.limits, mode.source === "setting" ? "your chat approval setting" : "your mode");
  if (limited !== null) return { ok: false, why: limited };
  const gate = store.approvalGate(taskId, approver, "person");
  if (gate.verdict === "refuse") return { ok: false, why: gateWords(gate) };
  if (store.scopePolicyRefusal(taskId) !== null) return { ok: false, why: "Your organisation's policy needs this plan approved in Toolroll." };
  // A revision approves only against notes that still verify, as on the console.
  if (ref.revisionBriefArtifact !== null) {
    const brief = store.getArtifact(ref.revisionBriefArtifact);
    let verified = false;
    try { verified = brief !== null && root !== undefined && readVerifiedArtifact(root, brief).ok; } catch { verified = false; }
    if (!verified) return { ok: false, why: "This revision's notes can't be verified here, so you approve it in Toolroll." };
  }
  const current = planApprovalFor(store, root, taskId, now);
  if (!current) return { ok: false, why: PLAN_UNAVAILABLE };
  return { ok: true, modeDigest: mode.digest, source: mode.source, scope, whole, digest: current.digest };
}

/** A ready pull request this person's chat may merge now, bound to the exact commit. */
export function mergeInChat(store: Store, taskId: string, run: number, approver: string, now: Date, channel: DecideChannel):
  { ok: true; modeDigest: string; source: "setting" | "mode"; head: string } | { ok: false; why: string } {
  const ref = store.lookupRef(taskId);
  // The nightly check of main never merges (release-once.md, part 3).
  if (ref !== null && nightlyTaskRef(store, ref.id)) return { ok: false, why: NIGHTLY_CHECK_ONLY };
  // A release's result merges only through its coordinator.
  if (ref !== null && releaseTaskRef(store, ref.id)) return { ok: false, why: RELEASE_MERGES_ONLY };
  const publication = store.publicationForRun(run);
  const follow = publication === null ? null : pullRequestFollowOf(store, publication.id);
  if (ref === null || ref.repo === null || publication === null || follow === null || publication.prNumber === null) return { ok: false, why: "This result has no pull request to merge." };
  if (follow.mergeCommit !== null) return { ok: false, why: "This pull request is already merged." };
  if (follow.readyHead !== publication.headSha) return { ok: false, why: "This pull request changed since this card was sent." };
  const mode = chatApproveMode(store, ref.repo, approver, now, channel);
  if (!mode.ok) return mode;
  return { ok: true, modeDigest: mode.digest, source: mode.source, head: publication.headSha };
}

// ---- a youiyoux pass's card -----------------------------------------------------------------

/**
 * What one youiyoux pass filed (youiyoux-intake.ts), as one card: every task still waiting on this person, Approve all,
 * and each one's own Approve and Open. Its terms are outside text (anyone who can write the project's folder wrote
 * them), so a task is approved here only when this card shows every word of its terms (chat-terms.ts), the whole card
 * arrives as one message every chat app shows as written, and every plan rule holds (planInChat). Its button carries
 * each task with the digest of the words shown; the seal recomputes that digest from the live scope (store.ts). A task
 * that can't be shown whole, or may not be approved here, is named with its link to Toolroll instead.
 */
const REQUESTS_DIGEST = "youiyoux:";
const OPEN_IN_TOOLROLL = "Open in Toolroll";
const OUTSIDE_TERMS = "A youiyoux request is approved from its own youiyoux card, which shows every word, or in Toolroll.";
const TOO_LONG = "its full terms don't fit in one chat message";
/** Room left under each app's limit for the question a tap adds ("Approve 10 tasks?") and the names it leaves out. */
const ROOM = 400;

type Listed = { taskId: string; digest: string };
/** A card that shows a plan's terms whole (machine-written terms, a youiyoux request): every word of them, then the
 * approval summary's other rows (who builds, what it may touch and cost, what differs, every risk, the usual settings
 * by name: approval-summary.ts). Both parts are bound: the words by cardTermsDigest/shownTermsDigest, the summary by
 * its key (wholeCardDigest, planInChat). */
function wholeTermsText(store: Store, taskId: string, scope: Scope, now: Date): string {
  const summary = approvalSummaryOf(scope, summaryContextOf(store, taskId, scope, now));
  return `${scopeTermsText(scope)}\n\n${summaryText(summary, one => one.fields.some(field => field === "goal" || field === "outOfScope" || field === "acceptance"))}`;
}
/** An outside request also binds the full text the seal checks. */
const wholeCardDigest = (plan: { scope: Scope; digest: string }): string =>
  sha(`${shownTermsDigest(plan.scope)}:${plan.digest}`);
const listedDigest = (list: readonly Listed[]): string => `${REQUESTS_DIGEST}${list.map(one => `${one.taskId}=${one.digest}`).join(",")}`;
const LISTABLE_ID = /^[A-Za-z0-9._-]{1,64}$/;

function listedOf(digest: string): Listed[] | null {
  if (!digest.startsWith(REQUESTS_DIGEST)) return null;
  const list: Listed[] = [];
  for (const one of digest.slice(REQUESTS_DIGEST.length).split(",")) {
    const match = /^([A-Za-z0-9._-]{1,64})=([0-9a-f]{64})$/.exec(one);
    if (match === null) return null;
    list.push({ taskId: match[1]!, digest: match[2]! });
  }
  return list.length === 0 || list.length > FILED_PER_PASS ? null : list;
}

/** Whether a card's words arrive as one message that shows each of them as written: within Telegram's part, Slack's and
 * (after its escapes) Discord's limits, with room for the question a tap adds. Teams draws card text as Markdown, where
 * a link's label hides its address, and Slack turns `:name:` into an emoji: there such words never approve. */
function shownWhole(text: string, channel: DecideChannel): boolean {
  if (!shownAsWritten(text, channel)) return false;
  switch (channel) {
    case "telegram": return text.length + ROOM <= 3_900;
    case "slack": return text.length + ROOM <= PLATFORM_LIMITS.slack;
    case "discord": return discordPlain(text).length + ROOM <= PLATFORM_LIMITS.discord;
    case "teams": return false;
  }
}


/** Still waiting on a person's yes: not finished, and no approval on its current terms. */
function waitsForApproval(store: Store, taskId: string): boolean {
  const state = store.getTask(taskId)?.state;
  const scope = store.getScope(taskId);
  return state !== undefined && state !== "done" && state !== "cancelled" && scope !== null && !(scope.approvedDigest != null && scope.approvedDigest === scope.digest);
}

type CardItem = { n: number; taskId: string; name: string; listed: Listed | null; why: string | null };

/** The card for the pass `taskId` was filed in, as it stands for this person now; null when nothing waits on them. */
function requestsOffer(store: Store, taskId: string, who: VerifiedApprover, now: Date, channel: DecideChannel, root?: string, said?: string): DecideOffer | null {
  const waiting = requestPassOf(store, taskId).filter(id => {
    const ref = store.lookupRef(id);
    return ref !== null && ref.repo !== null && who.repos.includes(ref.repo) && store.filedViaOf(id) === YOUIYOUX_FILED_VIA && waitsForApproval(store, id);
  });
  if (waiting.length === 0) return null;
  const repo = store.lookupRef(waiting[0]!)!.repo!;
  const what = requestKindWord(store, waiting);
  const head = `${waiting.length === 1 ? `A youiyoux ${what} waits` : `${waiting.length} youiyoux ${what}s wait`} for you · ${projectLabel(repo)}`;
  const mode = chatApproveMode(store, repo, who.name, now, channel);
  const items: CardItem[] = waiting.map((id, index) => ({ n: index + 1, taskId: id, name: title(store, id), listed: null, why: null }));
  const block = (item: CardItem): string => `${item.n}. ${item.name}\n${wholeTermsText(store, item.taskId, store.getScope(item.taskId)!, now)}`;
  const compose = (): string => {
    const shown = items.filter(one => one.listed !== null);
    const open = items.filter(one => one.listed === null);
    return [...(said === undefined ? [] : [said]), head,
      ...shown.map(block),
      ...(open.length === 0 ? [] : [[...(shown.length === 0 ? [] : ["Open in Toolroll to approve:"]), ...open.map(one => `${one.n}. ${one.name}${one.why === null ? "" : `: ${one.why}`}`)].join("\n")])].join("\n\n");
  };
  if (!mode.ok) {
    // Nothing approves here: each task's title, files and goal in short, and its link.
    const summary = items.map(one => {
      const scope = store.getScope(one.taskId)!;
      // The request's own goal, without the line the intake puts first (which request, on which route).
      const goal = scope.goal.startsWith("From youiyoux request ") && scope.goal.includes("\n\n") ? scope.goal.slice(scope.goal.indexOf("\n\n") + 2) : scope.goal;
      return [`${one.n}. ${one.name}`, `Files: ${scope.touches.length === 0 ? "any file (no file list)" : phoneText(scope.touches.join(", "), 160)}`, phoneText(goal, 200)].join("\n");
    });
    return { text: [head, `${mode.why} Open each to approve it in Toolroll.`, ...summary].join("\n\n"),
      rows: items.map(one => [{ label: waiting.length === 1 ? OPEN_IN_TOOLROLL : `Open ${one.n}`, path: chatControlHref("approval", one.taskId) }]) };
  }
  for (const item of items) {
    const plan = planInChat(store, item.taskId, who.name, now, channel, root, "requests");
    if (!plan.ok) { item.why = plan.why; continue; }
    if (passwordOnlySeal(plan.scope) || deployGateScope(plan.scope) || !LISTABLE_ID.test(item.taskId)) { item.why = "it needs your password in Toolroll"; continue; }
    // Shown whole means shown raw: words chat text otherwise hides (a key, a folder on this computer) stay in Toolroll.
    // Read on the exact words the card would carry (the whole terms and the summary beside them: fallbacks, hosts,
    // release repositories), never on part of them.
    if (privateWords(block(item))) { item.why = "its terms name a key or a folder on this computer"; continue; }
    // In order, each whole or not at all: one that doesn't fit beside the ones before it is named instead.
    item.listed = { taskId: item.taskId, digest: wholeCardDigest(plan) };
    if (!shownWhole(compose(), channel)) { item.listed = null; item.why = TOO_LONG; }
  }
  const shown = items.filter(one => one.listed !== null);
  const rows: Array<Array<ActSpec | DecideLink>> = [];
  if (shown.length > 0) rows.push([{ act: "approve", run: null, digest: listedDigest(shown.map(one => one.listed!)), taskId: shown[0]!.taskId,
    label: shown.length > 1 ? `Approve all (${shown.length})` : items.length === 1 ? DECIDE_LABELS.approve : `Approve ${shown[0]!.n}` }]);
  for (const item of items) {
    rows.push([...(item.listed !== null && shown.length > 1 ? [{ act: "approve" as const, run: null, digest: listedDigest([item.listed]), taskId: item.taskId, label: `Approve ${item.n}` }] : []),
      { label: waiting.length === 1 ? OPEN_IN_TOOLROLL : `Open ${item.n}`, path: chatControlHref("approval", item.taskId) }]);
  }
  return { text: compose(), rows };
}

type RequestsNow = { ok: true; ready: Array<{ taskId: string; name: string; digest: string; plan: { modeDigest: string; source: "setting" | "mode" } }>; skipped: Array<{ name: string; why: string }> }
  | { ok: false; why: string };

/** The tasks a youiyoux card's button names, as they stand now: each still waiting, within every rule, on exactly the
 * words the card showed (ready), or named with why not (skipped). */
function requestsNow(store: Store, tokenTask: string, digest: string, who: VerifiedApprover, now: Date, channel: DecideChannel, root?: string): RequestsNow {
  const listed = listedOf(digest);
  const repo = store.lookupRef(tokenTask)?.repo ?? null;
  if (listed === null || repo === null) return { ok: false, why: "That button can't be read." };
  const mode = chatApproveMode(store, repo, who.name, now, channel);
  if (!mode.ok) return mode;
  const ready: Extract<RequestsNow, { ok: true }>["ready"] = [];
  const skipped: Extract<RequestsNow, { ok: true }>["skipped"] = [];
  for (const one of listed) {
    const ref = store.lookupRef(one.taskId);
    const name = title(store, one.taskId);
    if (ref === null || ref.repo !== repo || !who.repos.includes(repo) || store.filedViaOf(one.taskId) !== YOUIYOUX_FILED_VIA) { skipped.push({ name, why: "it isn't available here now" }); continue; }
    const plan = planInChat(store, one.taskId, who.name, now, channel, root, "requests");
    if (!plan.ok) { skipped.push({ name, why: plan.why }); continue; }
    if (passwordOnlySeal(plan.scope) || deployGateScope(plan.scope)) { skipped.push({ name, why: "it needs your password in Toolroll" }); continue; }
    if (store.approvalGate(one.taskId, who.name, "person", plan.digest).verdict !== "seal") { skipped.push({ name, why: "it needs another approval in Toolroll" }); continue; }
    if (wholeCardDigest(plan) !== one.digest) { skipped.push({ name, why: "its terms changed since this card was sent" }); continue; }
    // The seal's own check reads the words' digest (store.ts, the outside-request quarantine): the card's binding above
    // covered those words and the summary beside them.
    ready.push({ taskId: one.taskId, name, digest: shownTermsDigest(plan.scope), plan });
  }
  return { ok: true, ready, skipped };
}

/** The owner's own yes from chat, sealed as theirs ("chat"), never as a mode's: it stands like the console's after the
 * mode or setting ends. `terms`: the digest of every word a youiyoux card showed, which the seal checks. */
function sealPlanInChat(store: Store, who: VerifiedApprover, seat: DecideSeat, repo: string, taskId: string, plan: { modeDigest: string; source: "setting" | "mode" }, now: Date, terms?: string): boolean {
  if (!store.sealScopeApproval(taskId, who.name, now, {}, { kind: "chat", modeDigest: plan.modeDigest, ...(terms === undefined ? {} : { card: "terms" as const, cardDigest: terms }) })) return false;
  // The person's proof beside the seal, bound to these exact words (approval policy §1.2): a paired-chat tap, never a
  // password. Release, deploy and the protected counters read it as a person's.
  const sealedDigest = store.getScope(taskId)?.approvedDigest ?? "";
  store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId, runId: null, action: APPROVAL_PROOF, outcome: "chat",
    source: "request", detail: approvalProofDetail(now.getTime(), store.accountOf(who.name)?.generation ?? 0, sealedDigest) });
  store.recordAction({ at: now.toISOString(), actor: who.name, repo, taskId, runId: null, action: "plan approved in chat", outcome: "approved",
    source: "request", detail: `via ${seat.channel} · chat binding #${seat.binding} · ${plan.source} ${plan.modeDigest}${terms === undefined ? "" : ` · youiyoux card, terms ${terms}`}` });
  return true;
}

/** A youiyoux card's yes: each task it names that still stands as shown is sealed, each with its own proof; the rest are
 * named, never approved. The card then offers what still waits, so one can be approved after another. */
function approveRequests(store: Store, seat: DecideSeat, who: VerifiedApprover, tokenTask: string, digest: string, target: DecideTarget, body: string, message: string, root: string | undefined, now: Date): DecideTapOutcome {
  const read = requestsNow(store, tokenTask, digest, who, now, seat.channel, root);
  if (!read.ok) return { ack: "Not done.", edit: { text: `${body}\n\n✗ Not done: ${read.why}`, rows: linksFor(target), tokens: [] } };
  const approved: string[] = [];
  const skipped = [...read.skipped];
  for (const one of read.ready) {
    if (sealPlanInChat(store, who, seat, store.lookupRef(one.taskId)!.repo!, one.taskId, one.plan, now, one.digest)) approved.push(one.name);
    else skipped.push({ name: one.name, why: "it couldn't be approved from chat. Open it in Toolroll." });
  }
  const said = [...(approved.length === 0 ? [] : [`✓ Approved ${approved.map(name => `"${name}"`).join(", ")}. Work starts when a worker is free.`]),
    ...skipped.map(one => `✗ Not approved: "${one.name}": ${one.why}`)].join("\n");
  const ack = approved.length === 0 ? "Not done." : "Approved.";
  const again = requestsOffer(store, tokenTask, who, now, seat.channel, root, said);
  if (again === null) return { ack, edit: { text: `${body}\n\n${said}`, rows: skipped.length === 0 ? [] : linksFor(target), tokens: [] } };
  return { ack, edit: { text: again.text ?? said, ...mintDecideButtons(store, seat, target, again, now, message) } };
}

/** The plan card: the approval summary (approval-summary.ts), short for a phone — title, the revision's sentence and
 * every risk first, the goal in two lines, the steps and what it's done when, then who builds, what it may touch and
 * cost, what differs from the project's usual settings, and the usual settings by name. The card's digest binds the
 * summary's key (planInChat), so a card whose words no longer hold refuses. */
export function planCardText(store: Store, taskId: string, scope: Scope, root?: string, _channel?: DecideChannel): string {
  const ref = store.lookupRef(taskId);
  const document = ref && currentDocument(store, root, ref.id).document;
  const parsed = document ? parseExecutionPlanDocument(document) : null;
  const milestones = parsed?.ok ? parsed.document.milestones : [];
  const bullets = (items: readonly string[], cap: number): string[] =>
    [...items.slice(0, cap).map(one => `• ${phoneText(one, 120)}`), ...(items.length > cap ? [`• and ${items.length - cap} more`] : [])];
  // The signed goal, whole: a card that collects a yes never shows less of it than is signed.
  const goal = scope.goal.split("\n").filter(one => one.trim() !== "");
  const changed = routeChangeOf(store, taskId);
  const summary = approvalSummaryOf(scope, summaryContextOf(store, taskId, scope, new Date()));
  const shown = (one: SummaryRow): boolean => !one.fields.some(field => field === "goal" || field === "acceptance");
  return [
    `Plan ready: ${title(store, taskId)}`,
    ...(changed === null ? [] : [changed]),
    ...(summary.revision === null ? [] : [summary.revision, ...summary.revisionChanges.map(one => `${one.label}: ${one.words}`)]),
    // Risks first, whole: never cut.
    ...summary.warnings.map(one => one.words),
    "",
    ...goal,
    ...(milestones.length > 0 ? ["", "Steps:", ...bullets(milestones, 3)] : []),
    "",
    "Done when:",
    // Every requirement, whole, with how it is shown (signed terms are never cut on a card that asks for a yes).
    ...(scope.acceptance.length > 0 ? scope.acceptance.map(one => `• ${one.statement} (${one.evidence.map(kind => EVIDENCE_WORDS[kind] ?? kind).join(", ")})`) : ["You decide when you review the result."]),
    "",
    ...[...summary.decisions.filter(shown), ...summary.differs].flatMap(one => [`${one.label}: ${one.words}`, ...(one.lines ?? [])]),
    ...(summary.usual.length === 0 ? [] : [`${summary.usualLabel}: ${summary.usual.map(one => `${one.label.toLowerCase()} ${one.words}`).join(" · ")}`]),
  ].join("\n");
}

// ---- what a card offers ---------------------------------------------------------------

/** The acts a card about this target can take in chat right now, or null when none can (the card keeps its own
 * link). Reads only; nothing is minted. */
export function decideOffer(store: Store, target: DecideTarget, who: VerifiedApprover, now: Date, channel: DecideChannel, root?: string): DecideOffer | null {
  const offer = decideOfferUnchecked(store, target, who, now, channel, root);
  // Nothing a card sends carries a key or a folder on this computer — its words, its full-terms file, its buttons — or
  // it goes as its link to Toolroll only: no file, no buttons (Codex r2 finding f, and the full-terms file after it).
  if (offer === null || !outboundPrivate(offerFields(offer))) return offer;
  const link = decideFallbackLink(target);
  return { text: `${title(store, target.taskId)}\n\n${PRIVATE_CARD}`, rows: link === null ? [] : [[link]] };
}

function decideOfferUnchecked(store: Store, target: DecideTarget, who: VerifiedApprover, now: Date, channel: DecideChannel, root?: string): DecideOffer | null {
  const ref = store.lookupRef(target.taskId);
  if (ref === null || ref.repo === null || !who.repos.includes(ref.repo)) return null;
  switch (target.kind) {
    case "result": {
      // Accepting and requesting changes read the saved result: without it, the card keeps its link.
      if (root === undefined) return null;
      const fresh = resultFresh(store, target.taskId, target.run, who, now, root);
      if (!fresh.ok) return null;
      const look = { label: DECIDE_LABELS.open, path: chatResultHref(target.taskId, target.run, "changes") };
      // A result accepted only with a reason ("Accept anyway") keeps its link: the reason is typed on the result.
      if (fresh.exception) return null;
      return { text: null, rows: [[{ act: "accept", run: target.run, digest: fresh.receipt }, { act: "changes", run: target.run, digest: fresh.source }], [look]] };
    }
    case "failed": {
      const stamp = retryStamp(store, target.taskId, who);
      if (stamp === null) return null;
      return { text: null, rows: [[{ act: "retry", run: null, digest: stamp }], [{ label: DECIDE_LABELS.look, path: chatControlHref("task", target.taskId) }]] };
    }
    case "plan": {
      const plan = planInChat(store, target.taskId, who.name, now, channel, root);
      if (!plan.ok) return null;
      const release = deployGateScope(plan.scope);
      // Checks beyond the sandbox seal only on the person's password (store.ts sealScopeApproval): the card says so and
      // links to the approval in Toolroll, and offers no Continue or Approve that would dead-end. A release or a plan.
      if (passwordOnlySeal(plan.scope)) {
        let head: string[];
        try { head = release ? releaseCardOf(store, plan.scope, plan.digest, { profile: permissionPlainWords, chat: true }).short.split("\n").slice(0, 3)
          : planCardText(store, target.taskId, plan.scope, root, channel).split("\n").slice(0, 1); }
        catch { head = [title(store, target.taskId)]; }
        return { text: [...head, "", needsFullCard(plan.scope)].join("\n"), rows: [[{ label: "Approve in Toolroll", path: chatControlHref("approval", target.taskId) }]] };
      }
      // Releases require a live exact-action passkey on Toolroll or a paired iPhone — never a chat tap (plan-v2 §Slice B #4).
      if (releaseCheckScope(plan.scope)) {
        if (nightlyTaskRef(store, ref.id)) return null;
        let head: string[];
        try {
          const card = releaseCardOf(store, plan.scope, plan.digest, { profile: permissionPlainWords, chat: true });
          if (outboundPrivate([card.short, card.full])) {
            const link = decideFallbackLink(target);
            return { text: `${title(store, target.taskId)}\n\n${PRIVATE_CARD}`, rows: link === null ? [] : [[link]] };
          }
          head = card.short.split("\n").slice(0, 3);
        } catch { head = [title(store, target.taskId)]; }
        return { text: [...head, "", RELEASE_PASSKEY_REQUIRED].join("\n"), rows: [[{ label: "Approve in Toolroll", path: releaseSheetHref(target.taskId) }]] };
      }
      // A deploy gate is approved from chat only through its release card (chat-management.md §0a.5).
      if (release) {
        const release = releaseInChat(store, target.taskId, who.name, now, channel, "offer", root);
        if (!release.ok) return null;
        const card = release.card;
        return { text: channel === "telegram" ? card.short : `${card.short}\n\n${card.full}`,
          rows: [[{ act: "approve", run: null, digest: releaseDigest(card), label: "Continue" }], [{ label: DECIDE_LABELS.edit, path: chatControlHref("approval", target.taskId) }, { act: "not-now", run: null, digest: releaseDigest(card) }]],
          ...(channel === "telegram" ? { file: { name: card.fileName, text: card.full } } : {}) };
      }
      // One line, one button and Details (docs/plans/plain-toolroll.md P1.5): Review plan shows the full terms in the
      // card, and only there does Approve appear, bound to the same digest.
      return { text: planLineOf(store, target.taskId, ref.id),
        rows: [[{ act: "approve", run: null, digest: plan.digest, label: DECIDE_LABELS.review }], [{ label: DECIDE_LABELS.details, path: chatControlHref("approval", target.taskId) }]] };
    }
    case "requests": return requestsOffer(store, target.taskId, who, now, channel, root);
    case "merge": {
      const merge = mergeInChat(store, target.taskId, target.run, who.name, now, channel);
      if (!merge.ok) return null;
      return { text: null, rows: [[{ act: "merge", run: target.run, digest: merge.head }], [{ label: DECIDE_LABELS.open, path: chatResultHref(target.taskId, target.run, "changes") }]] };
    }
  }
}

/** Is the result the card showed still the one waiting to be finished? */
function resultFresh(store: Store, taskId: string, run: number, who: VerifiedApprover, now: Date, root?: string):
  { ok: true; receipt: string; source: string; exception: boolean } | { ok: false; why: string } {
  const assignment = assignmentOf(store, taskId, now, { principal: "operator", repos: who.repos }, root);
  if (assignment === null) return { ok: false, why: "This result isn't available now." };
  if (assignment.state === "complete") return { ok: false, why: "This task is already finished." };
  if (assignment.state === "cancelled") return { ok: false, why: "This task was cancelled." };
  const receipt = assignment.receipt;
  if (receipt === null || receipt.taskId !== taskId || receipt.runId !== run) return { ok: false, why: "A newer result is current." };
  if (assignment.state !== "ready-to-check") return { ok: false, why: "This result isn't ready to finish now." };
  return { ok: true, receipt: receipt.digest, source: revisionSourceOf(store.getScope(taskId)?.digest ?? null), exception: owedAcceptance(receipt) === "exception" };
}

function retryStamp(store: Store, taskId: string, who: VerifiedApprover): string | null {
  if (store.getTask(taskId)?.state !== "failed") return null;
  const stamp = chatTaskStamp(store, who, taskId);
  return stamp === null ? null : sha(stamp);
}

/** One fingerprint of what the card offers, without its tokens: a repaint with the same offer keeps its buttons. */
export function offerFingerprint(offer: DecideOffer): string {
  return sha(JSON.stringify(offer));
}

// ---- tokens ------------------------------------------------------------------------------------

/** A saved button (contracts/chat-callback-rows.ts), by the names this module uses. */
type ActionRow = Pick<DecideActionRow, "token" | "channel" | "binding" | "chat" | "message" | "act" | "phase" | "run" | "digest">
  & { taskId: DecideActionRow["task_id"]; expiresAt: DecideActionRow["expires_at"]; consumedAt: DecideActionRow["consumed_at"] };

function readAction(raw: unknown): ContractResult<ActionRow> {
  const read = readDecideActionRow(raw);
  if (!read.ok) return read;
  const { task_id: taskId, expires_at: expiresAt, consumed_at: consumedAt, created_at: _created, ...row } = read.value;
  return { ok: true, value: { ...row, taskId, expiresAt, consumedAt } };
}

function mint(store: Store, seat: DecideSeat, message: string | null, spec: ActSpec, taskId: string, phase: ActionRow["phase"], now: Date): string {
  const token = `d:${randomBytes(12).toString("hex")}`;
  store.handle.prepare(`INSERT INTO chat_decide_action (token, channel, binding, chat, message, act, phase, task_id, run, digest, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(token, seat.channel, seat.binding, seat.chat, message, spec.act, phase, taskId, spec.run, spec.digest,
    now.toISOString(), new Date(now.getTime() + (phase === "offer" ? OFFER_TTL_MS : CONFIRM_TTL_MS)).toISOString());
  return token;
}

/** The card's buttons, minted now (message unknown until it is sent: `placeDecideTokens` puts them on it). */
export function mintDecideButtons(store: Store, seat: DecideSeat, target: DecideTarget, offer: DecideOffer, now: Date, message: string | null = null):
  { rows: DecideButton[][]; tokens: string[] } {
  const tokens: string[] = [];
  const rows = offer.rows.map(row => row.map((one): DecideButton => {
    if (!isAct(one)) return { label: one.label, link: one };
    const token = mint(store, seat, message, one, one.taskId ?? target.taskId, "offer", now);
    tokens.push(token);
    return { label: one.label ?? DECIDE_LABELS[one.act], token };
  }));
  return { rows, tokens };
}

/** Put freshly minted tokens on the message they ride: a tap on any other message proves itself stale. */
export function placeDecideTokens(store: Store, tokens: readonly string[], message: string): void {
  const place = store.handle.prepare("UPDATE chat_decide_action SET message = ? WHERE token = ? AND message IS NULL");
  for (const token of tokens) place.run(message, token);
}

/** Every live button on one message stops working: the card was repainted, or one of its acts was taken. */
export function retireDecideTokens(store: Store, channel: DecideChannel, chat: string, message: string, now: Date): void {
  store.handle.prepare("UPDATE chat_decide_action SET consumed_at = ? WHERE channel = ? AND chat = ? AND message = ? AND consumed_at IS NULL")
    .run(now.toISOString(), channel, chat, message);
}

/** Buttons minted for a send or an edit that didn't land: they never act. */
export function dropDecideTokens(store: Store, tokens: readonly string[], now: Date): void {
  const drop = store.handle.prepare("UPDATE chat_decide_action SET consumed_at = ? WHERE token = ? AND consumed_at IS NULL");
  for (const token of tokens) drop.run(now.toISOString(), token);
}

/** Whether a message still carries a button that acts (an offer, or an armed Yes or Cancel): a card whose acts were
 * all spent, as by Not now, needs fresh ones. */
export function hasLiveDecideTokens(store: Store, channel: DecideChannel, chat: string, message: string, now: Date): boolean {
  return store.handle.prepare("SELECT 1 FROM chat_decide_action WHERE channel = ? AND chat = ? AND message = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1")
    .get(channel, chat, message, now.toISOString()) !== undefined;
}

export function isDecideToken(store: Store, token: string): boolean {
  return token.startsWith("d:") && store.handle.prepare("SELECT 1 FROM chat_decide_action WHERE token = ?").get(token) !== undefined;
}

// ---- a tap -----------------------------------------------------------------------------------------

export type DecideTapOutcome = {
  ack: string;
  /** A release card's full terms, sent as a file before its Approve is offered (chat apps that limit a message). */
  file?: { name: string; text: string };
  /** The card repainted: its text and buttons now. */
  edit?: { text: string; rows: DecideButton[][]; tokens: string[] };
  /** With `file`, where the chat app carries the terms only as a file: the card instead of `edit` when the file didn't
   * arrive. No Approve, a fresh Continue to send it again; the channel drops whichever set it doesn't show. */
  unsent?: { text: string; rows: DecideButton[][]; tokens: string[] };
  /** Ask "What should change?": the person's next message is the feedback. `id` names the prompt, so the channel can
   * record the message it sent (a reply to anything else is not the feedback). */
  prompt?: { id: number; text: string };
  /** Merge after the transaction (GitHub is a network call); the card says "Merging…" until it lands, and
   * `recordChatMerge` ledgers how it went. */
  merge?: ChatMerge;
  ignored?: boolean;
};

/** A merge approved in chat, waiting on GitHub: what its ledger line names once the answer is back. */
export type ChatMerge = { runId: number; taskId: string; by: string; repo: string; via: string };

/** A release card's acts carry its card digest (release-card.ts), never a plan's. */
const RELEASE_DIGEST = "release:";
/** Why a password-only scope (passwordOnlySeal) isn't approved from chat, for a release or a plan. */
const needsFullCard = (scope: Scope): string => `This ${deployGateScope(scope) ? "release" : "plan"}'s checks run outside the sandbox, so this card can't approve it. Approve it in Toolroll, or ask your lead for its approval card, which shows every term.`;
/** Whether only a person's password ceremony seals this scope (store.ts sealScopeApproval): checks that reach beyond the
 * sandbox (sign-ins, or none at all) or extra macOS services, sealed into its profile. */
const passwordOnlySeal = (scope: Scope): boolean => {
  const profile = scope.profile as (Record<string, unknown> | null | undefined);
  return profile != null && (profile["checkAccess"] !== undefined || profile["machLookup"] !== undefined);
};
const releaseDigest = (card: ReleaseCard): string => `${RELEASE_DIGEST}${card.digest}`;

/** Where a release card is tapped: the person's binding and the chat the tap came from. */
export type ReleaseSeat = Pick<DecideSeat, "channel" | "binding" | "chat" | "approver">;

/**
 * Whether a release card's tap comes from the person's own private chat with Toolroll (chat-management.md §0a.5), from
 * the binding's own record, failing closed: Telegram, a private chat (a positive id, which Telegram makes equal to the
 * user's own id) that is the binding's chat and its user's; Slack, a direct-message channel (D…) that is the binding's.
 * Any other chat app, a missing chat or binding, or another person's binding is not.
 */
export function privateReleaseChat(store: Store, seat: ReleaseSeat): boolean {
  const row = store.handle.prepare("SELECT member, channel, approver FROM chat_binding WHERE provider = ? AND id = ? AND revoked IS NULL").get(seat.channel, seat.binding);
  if (row === undefined || String(row["approver"]) !== seat.approver || seat.chat !== String(row["channel"])) return false;
  if (seat.channel === "telegram") return /^[1-9][0-9]*$/.test(seat.chat) && seat.chat === String(row["member"]);
  if (seat.channel === "slack") return /^D[A-Z0-9]+$/.test(seat.chat);
  return false;
}

/**
 * A deploy gate this person may approve from this chat now, through its release card: every plain-plan rule
 * (planInChat: their Approve from chat setting and limits, no coordinator-, lead- or scout-written text, organisation
 * policy, protected work), never a nightly check, only in their private chat, and the card as the live records say
 * it now (chat-management.md §0a.5).
 */
function releaseInChat(store: Store, taskId: string, approver: string, now: Date, channel: DecideChannel,
  /** The seat a tap came from, checked strictly; "offer" only where the card is drawn for the binding's own chat (no act). */
  seat: ReleaseSeat | "offer", root?: string):
  { ok: true; card: ReleaseCard; modeDigest: string; source: "setting" | "mode"; scope: Scope } | { ok: false; why: string } {
  const plan = planInChat(store, taskId, approver, now, channel, root);
  if (!plan.ok) return plan;
  if (!deployGateScope(plan.scope)) return { ok: false, why: "This plan isn't a release." };
  if (releaseCheckScope(plan.scope)) return { ok: false, why: RELEASE_PASSKEY_REQUIRED };
  if (passwordOnlySeal(plan.scope)) return { ok: false, why: needsFullCard(plan.scope) };
  const ref = store.lookupRef(taskId);
  if (ref === null || nightlyTaskRef(store, ref.id)) return { ok: false, why: NIGHTLY_CHECK_ONLY };
  if (seat !== "offer" && (seat.channel !== channel || !privateReleaseChat(store, seat))) return { ok: false, why: "A release is approved only in your private chat with Toolroll." };
  let card: ReleaseCard;
  try { card = releaseCardOf(store, plan.scope, plan.digest, { profile: permissionPlainWords, chat: true }); }
  catch { return { ok: false, why: "This release's terms can't be shown here, so you approve it in Toolroll." }; }
  // What changed is part of what's approved: a list that couldn't be read (or was refused as rewritten history) is no card.
  if (plan.scope.releaseTerms != null && card.changes.commits === null) return { ok: false, why: "This release's list of changes couldn't be read, so you approve it in Toolroll." };
  return { ok: true, card, modeDigest: plan.modeDigest, source: plan.source, scope: plan.scope };
}

const QUESTIONS: Record<"accept" | "retry" | "approve" | "merge", (name: string) => string> = {
  accept: name => `Accept "${name}"?`,
  retry: name => `Retry "${name}"? It queues another attempt.`,
  approve: name => `Approve and start "${name}"?`,
  merge: name => `Merge "${name}"?`,
};

function targetOf(row: Pick<ActionRow, "act" | "taskId" | "run" | "digest">): DecideTarget {
  if (row.digest.startsWith(REQUESTS_DIGEST)) return { kind: "requests", taskId: row.taskId };
  switch (row.act) {
    case "accept": case "changes": return { kind: "result", taskId: row.taskId, run: row.run ?? 0 };
    case "retry": return { kind: "failed", taskId: row.taskId };
    case "merge": return { kind: "merge", taskId: row.taskId, run: row.run ?? 0 };
    default: return { kind: "plan", taskId: row.taskId };
  }
}

/** Why the card's act no longer applies, or null while it still does — checked at the offer and again at the yes. */
/**
 * A release card's terms, then its Approve (Continue, and a release card refreshed after it changed): the full terms
 * (a file on Telegram, where a message is limited; inline elsewhere), Approve and Cancel bound to this card's digest,
 * and on Telegram the card to show instead when the file didn't arrive: no Approve, a Continue to send it again.
 */
function releaseContinue(store: Store, seat: DecideSeat, message: string, taskId: string, name: string, card: ReleaseCard, now: Date, ack: string, lead: string | null): DecideTapOutcome {
  const spec: ActSpec = { act: "approve", run: null, digest: releaseDigest(card) };
  const yes = mint(store, seat, message, spec, taskId, "yes", now);
  const cancel = mint(store, seat, message, spec, taskId, "cancel", now);
  const text = `${seat.channel === "telegram" ? card.short : `${card.short}\n\n${card.full}`}${lead === null ? "" : `\n\n${lead}`}`;
  // Telegram carries the terms only as the file: Approve shows only once that file has arrived (telegram.ts).
  const again = seat.channel === "telegram" ? mint(store, seat, message, spec, taskId, "offer", now) : null;
  return { ack, file: { name: card.fileName, text: card.full },
    edit: { text: `${text}\n\nApprove release "${name}"? This approves exactly these terms${seat.channel === "telegram" ? `, every one in ${card.fileName}` : ""}.`,
      rows: [[{ label: "Approve", token: yes }, { label: DECIDE_LABELS.cancel, token: cancel }]], tokens: [yes, cancel] },
    ...(again === null ? {} : { unsent: { text: `${text}\n\nThe terms file didn't arrive, so Approve isn't shown. Tap Continue to send it again.`,
      rows: [[{ label: "Continue", token: again }]], tokens: [again] } }) };
}

function staleWhy(store: Store, row: Pick<ActionRow, "act" | "taskId" | "run" | "digest"> & { chat?: string; binding?: number }, who: VerifiedApprover, now: Date, channel: DecideChannel, root?: string): string | null {
  switch (row.act) {
    case "accept": case "changes": {
      const fresh = resultFresh(store, row.taskId, row.run ?? 0, who, now, root);
      if (!fresh.ok) return fresh.why;
      if ((row.act === "accept" ? fresh.receipt : fresh.source) !== row.digest) return "This result changed since this card was sent.";
      return row.act === "accept" && fresh.exception ? "This result needs a reason to accept. Open it in Toolroll." : null;
    }
    case "retry": {
      if (store.getTask(row.taskId)?.state !== "failed") return "This task isn't failed any more.";
      return retryStamp(store, row.taskId, who) === row.digest ? null : "This task changed since this card was sent.";
    }
    case "approve": case "not-now": {
      if (row.digest.startsWith(RELEASE_DIGEST)) {
        // The button's own seat as it was minted: its binding's chat, checked against the binding's record.
        const release = releaseInChat(store, row.taskId, who.name, now, channel, { channel, binding: row.binding ?? -1, chat: row.chat ?? "", approver: who.name }, root);
        if (!release.ok) return release.why;
        return releaseDigest(release.card) === row.digest ? null : "This release changed while you were reading.";
      }
      if (row.digest.startsWith(REQUESTS_DIGEST)) {
        const read = requestsNow(store, row.taskId, row.digest, who, now, channel, root);
        if (!read.ok) return read.why;
        if (read.ready.length > 0) return null;
        return read.skipped.length === 1 ? `"${read.skipped[0]!.name}": ${read.skipped[0]!.why}` : "None of these wait for your approval as this card showed them.";
      }
      const plan = planInChat(store, row.taskId, who.name, now, channel, root);
      if (!plan.ok) return plan.why;
      // A deploy gate's plain plan card never approves it: only its release card does.
      if (deployGateScope(plan.scope)) return "This is a release: approve it from its release card.";
      if (passwordOnlySeal(plan.scope)) return needsFullCard(plan.scope);
      return plan.digest === row.digest ? null : "The plan changed since this card was sent.";
    }
    case "merge": {
      const merge = mergeInChat(store, row.taskId, row.run ?? 0, who.name, now, channel);
      if (!merge.ok) return merge.why;
      return merge.head === row.digest ? null : "This pull request changed since this card was sent.";
    }
  }
}

/** The links a card keeps once its acts are spent or stale: where to look, never a token. */
export function linksFor(target: DecideTarget): DecideButton[][] {
  switch (target.kind) {
    case "result": return [[{ label: DECIDE_LABELS.open, link: { label: DECIDE_LABELS.open, path: chatResultHref(target.taskId, target.run, "changes") } }]];
    case "merge": return [[{ label: "Open task", link: { label: "Open task", path: chatControlHref("task", target.taskId) } }]];
    case "plan": return [[{ label: "Review & start", link: { label: "Review & start", path: chatControlHref("approval", target.taskId) } }]];
    case "failed": return [[{ label: "Open task", link: { label: "Open task", path: chatControlHref("task", target.taskId) } }]];
    case "requests": return [[{ label: OPEN_IN_TOOLROLL, link: { label: OPEN_IN_TOOLROLL, path: YOUIYOUX_HOME_PATH } }]];
  }
}

/** Where a plan card's task is now, for a card whose buttons no longer act: the family's current version, named only
 * inside this person's projects, and linked only while it still waits on them. Never a live button. */
function planWhereNow(store: Store, taskId: string, who: VerifiedApprover, now: Date, root?: string): { said: string; rows: DecideButton[][] } {
  const family = store.taskFamilyOf(taskId, who.repos, false);
  if (family === null) return { said: "It has moved on.", rows: [] };
  const current = family.current.id;
  const name = title(store, current);
  const state = store.getTask(current)?.state;
  if (state === "done" || state === "cancelled") {
    const assignment = assignmentOf(store, current, now, { principal: "operator", repos: who.repos }, root);
    if (assignment?.state !== "ready-to-check") return { said: state === "cancelled" ? `"${name}" was cancelled.` : `"${name}" is finished.`, rows: [] };
    return { said: `"${name}" has a result waiting for you.`, rows: [[{ label: "Open the task", link: { label: "Open the task", path: chatControlHref("task", current) } }]] };
  }
  const scope = store.getScope(current);
  if (scope !== null && !(scope.approvedDigest != null && scope.approvedDigest === scope.digest) && store.lookupRef(current)?.plan !== "requested") {
    return { said: `"${name}" waits for your approval${current === taskId ? "" : " (a newer version)"}.`, rows: [[{ label: "Review & start", link: { label: "Review & start", path: chatControlHref("approval", current) } }]] };
  }
  return { said: `"${name}" is under way.`, rows: [] };
}

const QUESTION_STARTS = ["Accept \"", "Accept and finish \"", "Retry \"", "Approve and start \"", "Merge \"", "Approve release "];
/** The card's words without a question this module appended. */
function cardBody(shown: string): string {
  const at = shown.lastIndexOf("\n\n");
  return at >= 0 && (QUESTION_STARTS.some(start => shown.startsWith(start, at + 2)) || /^Approve \d+ tasks\?/.test(shown.slice(at + 2))) ? shown.slice(0, at) : shown;
}

/**
 * One tap on a decide button, inside the caller's transaction. Null: not this module's token. The seat must be the
 * token's own (person, chat, message); a spent, expired or foreign button acts on nothing.
 */
export function applyDecideTap(store: Store, seat: DecideSeat, input: { token: string; message: string; shown: string; repos: readonly string[]; root?: string; now: Date }): DecideTapOutcome | null {
  // A solo install takes chat acts only from the owner's own paired chat identity, read here, in the tap's transaction.
  if (input.token.startsWith("d:")) {
    const solo = soloChatSeatRefusal(store, { provider: seat.channel, binding: seat.binding, approver: seat.approver });
    if (solo !== null) return { ack: solo, ignored: true };
  }
  const outcome = decideTapUnchecked(store, seat, input);
  if (outcome === null) return null;
  // Every card that carries a live button shows its whole text in one message, as this chat app will draw it: one that
  // doesn't fit would be cut by the app with its buttons kept, so a yes there could be to words never shown. Its buttons
  // are dropped and the card links to Toolroll instead (the terms diet, Codex r1 finding 1).
  type Card = NonNullable<DecideTapOutcome["edit"]>;
  const fitted = (card: Card): Card => {
    if (card.tokens.length === 0 || fitsOneMessage(card.text, seat.channel)) return card;
    dropDecideTokens(store, card.tokens, input.now);
    const target = decideTargetOfToken(store, input.token);
    const why = `This doesn't fit in one ${CHANNEL_NAMES[seat.channel]} message, so you approve it in Toolroll. Nothing was done.`;
    return { text: `${cardBody(input.shown).slice(0, 1_000)}\n\n${why}`, rows: target === null ? [] : linksFor(target), tokens: [] };
  };
  // And nothing a chat app is sent carries a key or a folder on this computer (Codex r2 finding f, and the full-terms
  // file after it): every outbound field at once — the reply, the card, the card kept for an unsent file, the file
  // itself and every button's words. Any match: no file, no buttons, every token dropped, only the link to Toolroll.
  // The one gate every chat app's tap passes through (Telegram's bridge and chat-delivery for the others).
  if (outboundPrivate(tapFields(outcome))) {
    for (const card of [outcome.edit, outcome.unsent]) if (card !== undefined) dropDecideTokens(store, card.tokens, input.now);
    // A prompt this tap opened is closed with them, in the same transaction: no later message answers a withdrawn card.
    if (outcome.prompt !== undefined && outcome.prompt.id > 0) store.handle.prepare("UPDATE chat_decide_prompt SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(input.now.toISOString(), outcome.prompt.id);
    const target = decideTargetOfToken(store, input.token);
    // Only the words change: an act this tap already did (a merge to finish after it) still runs, and the card says where
    // to see where it stands, never that nothing happened.
    return { ack: "Review it in Toolroll.", ...(outcome.merge === undefined ? {} : { merge: outcome.merge }),
      edit: { text: `${target === null ? "" : `${title(store, target.taskId)}\n\n`}${PRIVATE_CARD} Open it there to see where it stands.`,
        rows: target === null ? [] : linksFor(target), tokens: [] } };
  }
  return { ...outcome, ...(outcome.edit === undefined ? {} : { edit: fitted(outcome.edit) }), ...(outcome.unsent === undefined ? {} : { unsent: fitted(outcome.unsent) }) };
}

/** Every word a tap's answer would send, from every field (a new field added to the outcome belongs here too). */
function tapFields(outcome: DecideTapOutcome): string[] {
  const cards = [outcome.edit, outcome.unsent].filter((one): one is NonNullable<typeof one> => one !== undefined);
  return [outcome.ack, ...cards.flatMap(card => [card.text, ...card.rows.flat().map(button => "link" in button ? `${button.label} ${button.link.label}` : button.label)]),
    ...(outcome.file === undefined ? [] : [outcome.file.name, outcome.file.text]), ...(outcome.prompt === undefined ? [] : [outcome.prompt.text])];
}
/** Every word an offer would send: its text, its file and every button's words. */
function offerFields(offer: DecideOffer): string[] {
  return [...(offer.text === null ? [] : [offer.text]), ...(offer.file === undefined ? [] : [offer.file.name, offer.file.text]),
    ...offer.rows.flat().map(one => one.label ?? "")];
}

/** What a card says instead of words that name a key or a folder on this computer. */
const PRIVATE_CARD = "Its words name a key or a folder on this computer, so you review it in Toolroll.";

/** Whether a card's whole text fits one message of this chat app as the app draws it (its own escaping counted). */
function fitsOneMessage(text: string, channel: DecideChannel): boolean {
  switch (channel) {
    // Plain text, no parse mode; the transport sends at most 4,000 characters (telegram.ts).
    case "telegram": return text.length <= 4_000;
    // mrkdwn escapes &, < and > before sending.
    case "slack": return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").length <= PLATFORM_LIMITS.slack;
    case "discord": return discordPlain(text).length <= PLATFORM_LIMITS.discord;
    case "teams": return text.length <= PLATFORM_LIMITS.teams;
  }
}

/** The target a button names, for the link a card falls back to. */
function decideTargetOfToken(store: Store, token: string): DecideTarget | null {
  const raw = store.handle.prepare("SELECT * FROM chat_decide_action WHERE token = ?").get(token);
  if (raw === undefined) return null;
  const read = readAction(raw);
  return read.ok ? targetOf(read.value) : null;
}

export function askAboutDecision(store: Store, seat: DecideSeat, token: string, message: string, who: VerifiedApprover, now: Date, root?: string): void {
  const read = readAction(store.handle.prepare("SELECT * FROM chat_decide_action WHERE token = ?").get(token));
  if (!read.ok) return;
  const row = read.value;
  if (row.channel !== seat.channel || row.binding !== seat.binding || row.chat !== seat.chat || (row.message !== null && row.message !== message) || row.consumedAt !== null) return;
  if (row.act === "accept" || row.act === "changes") askAboutResult(store, row.taskId, row.digest, who, now, root);
}

function decideTapUnchecked(store: Store, seat: DecideSeat, input: { token: string; message: string; shown: string; repos: readonly string[]; root?: string; now: Date }): DecideTapOutcome | null {
  const raw = input.token.startsWith("d:") ? store.handle.prepare("SELECT * FROM chat_decide_action WHERE token = ?").get(input.token) : undefined;
  if (raw === undefined) return null;
  const read = readAction(raw);
  // A saved button that can't be read acts on nothing, and says why.
  if (!read.ok) return { ack: `That button can't be read (${read.issues.map(issue => issue.line).join("; ")}). Nothing was done.`, ignored: true };
  const row = read.value;
  const { now } = input;
  if (row.channel !== seat.channel || row.binding !== seat.binding || row.chat !== seat.chat || (row.message !== null && row.message !== input.message)) return { ack: "That button isn't for this chat.", ignored: true };
  if (row.consumedAt !== null) return { ack: "That button was already used or has expired." };
  const verified = verifyApproverStanding(store, seat.approver, seat.generation, input.repos);
  const ref = store.lookupRef(row.taskId);
  if (!verified.ok || ref === null || ref.repo === null || !verified.who.repos.includes(ref.repo)) return { ack: "That task isn't available here now.", ignored: true };
  const who = verified.who;
  const target = targetOf(row);
  const name = title(store, row.taskId);
  const body = cardBody(input.shown);
  const spend = () => {
    // This token by its own id (it may never have been placed on a message), then every other button on the card.
    store.handle.prepare("UPDATE chat_decide_action SET consumed_at = ? WHERE token = ? AND consumed_at IS NULL").run(now.toISOString(), row.token);
    retireDecideTokens(store, seat.channel, seat.chat, input.message, now);
  };
  // A plan's card names where its task is now (its newest version, or finished), and links it only while it waits.
  const here = target.kind === "plan" ? planWhereNow(store, row.taskId, who, now, input.root) : null;
  const stale = (why: string): DecideTapOutcome => {
    spend();
    return { ack: why, edit: { text: `${body}\n\n${why} Nothing was done.${here === null || here.rows.length > 0 && why.startsWith("The plan changed") ? "" : ` ${here.said}`}`, rows: here?.rows ?? linksFor(target), tokens: [] } };
  };

  // An expired button: the card says so and where the work is now, so it is never a dead end; the old button never acts.
  if (row.expiresAt <= now.toISOString()) {
    spend();
    return { ack: "That button expired.", edit: { text: `${body}\n\nThat button expired. Nothing was done.${here === null ? "" : ` ${here.said}`}`, rows: here?.rows ?? linksFor(target), tokens: [] } };
  }

  if (row.phase === "cancel") {
    spend();
    const offer = decideOffer(store, target, who, now, seat.channel, input.root);
    if (offer === null) return { ack: "Cancelled.", edit: { text: body, rows: linksFor(target), tokens: [] } };
    const minted = mintDecideButtons(store, seat, target, offer, now, input.message);
    return { ack: "Cancelled.", edit: { text: offer.text ?? body, ...minted } };
  }

  const why = staleWhy(store, row, who, now, seat.channel, input.root);
  if (why !== null) {
    // A release that changed while it was read: the new card, with fresh buttons, so the person reads it again.
    // Through the same gate as Continue: the new terms go first (as a file where the chat app limits a message), and
    // Approve shows only once they arrived; else a Continue to send them again. A release that is now password-only
    // gets its card with the link to Toolroll.
    if (row.digest.startsWith(RELEASE_DIGEST) && row.act === "approve" && why === "This release changed while you were reading.") {
      spend();
      const release = releaseInChat(store, row.taskId, who.name, now, seat.channel, seat, input.root);
      if (release.ok) return releaseContinue(store, seat, input.message, row.taskId, name, release.card, now, why, `${why} Here it is now.`);
      const offer = decideOffer(store, target, who, now, seat.channel, input.root);
      if (offer !== null && offer.file === undefined) {
        const minted = mintDecideButtons(store, seat, target, offer, now, input.message);
        return { ack: why, edit: { text: `${offer.text ?? body}\n\n${why} Here it is now.`, ...minted } };
      }
    }
    return stale(why);
  }

  if (row.phase === "offer") {
    if (row.act === "changes") {
      // The privacy gate first: a prompt that couldn't be sent is never opened (nothing could answer it).
      const asked = `${WHAT_SHOULD_CHANGE} Your next message is the feedback for "${name}".`;
      if (privateWords(asked)) return { ack: WHAT_SHOULD_CHANGE, prompt: { id: 0, text: asked } };
      const id = openDecidePrompt(store, seat, row.taskId, row.run ?? 0, row.digest, now);
      return { ack: WHAT_SHOULD_CHANGE, prompt: { id, text: asked } };
    }
    if (row.act === "not-now") {
      spend();
      return { ack: "Okay, it waits.", edit: { text: `${body}\n\nNot now. It waits for you in Work.`,
        rows: [[{ label: DECIDE_LABELS.edit, link: { label: DECIDE_LABELS.edit, path: chatControlHref("approval", row.taskId) } }]], tokens: [] } };
    }
    // A release card's Continue: the card again from the live records, its full terms as a file, then Approve.
    if (row.act === "approve" && row.digest.startsWith(RELEASE_DIGEST)) {
      const release = releaseInChat(store, row.taskId, who.name, now, seat.channel, seat, input.root);
      if (!release.ok) return stale(release.why);
      spend();
      return releaseContinue(store, seat, input.message, row.taskId, name, release.card, now, "Read the terms, then approve.", null);
    }
    // A youiyoux card's Approve: how many still stand as the card showed them, and which don't (named, never approved).
    if (row.act === "approve" && row.digest.startsWith(REQUESTS_DIGEST)) {
      const read = requestsNow(store, row.taskId, row.digest, who, now, seat.channel, input.root);
      if (!read.ok) return stale(read.why);
      spend();
      const spec: ActSpec = { act: row.act, run: row.run, digest: row.digest };
      const yes = mint(store, seat, input.message, spec, row.taskId, "yes", now);
      const cancel = mint(store, seat, input.message, spec, row.taskId, "cancel", now);
      const asked = [read.ready.length === 1 ? QUESTIONS.approve(read.ready[0]!.name) : `Approve ${read.ready.length} tasks?`,
        ...read.skipped.map(one => `"${one.name}" isn't included: ${one.why}`)].join("\n");
      return { ack: "Confirm below.", edit: { text: `${body}\n\n${asked}`,
        rows: [[{ label: DECIDE_LABELS.yes, token: yes }, { label: DECIDE_LABELS.cancel, token: cancel }]], tokens: [yes, cancel] } };
    }
    // A plan card's Review plan: the full terms in the card, and under them the Approve (the yes, bound to the same
    // digest the card was minted with, checked again at the tap). Approve is reachable only from here.
    if (row.act === "approve") {
      const plan = planInChat(store, row.taskId, who.name, now, seat.channel, input.root);
      if (!plan.ok) return stale(plan.why);
      spend();
      const spec: ActSpec = { act: "approve", run: null, digest: row.digest };
      const yes = mint(store, seat, input.message, spec, row.taskId, "yes", now);
      const later = mint(store, seat, input.message, { act: "not-now", run: null, digest: row.digest }, row.taskId, "offer", now);
      // Terms a machine wrote go on the card word for word (with the summary beside them), or the yes isn't to what they
      // say; any card's whole text must fit one message (applyDecideTap checks every card that carries a button).
      const text = `${plan.whole ? `${name}\n\n${wholeTermsText(store, row.taskId, plan.scope, now)}` : planCardText(store, row.taskId, plan.scope, input.root, seat.channel)}\n\n${QUESTIONS.approve(name)} This approves exactly this plan.`;
      if (!fitsOneMessage(text, seat.channel) || (plan.whole && !shownAsWritten(text, seat.channel))) return stale(`This plan's ${TOO_LONG}, so you approve it in Toolroll.`);
      // Words shown whole are shown raw: a key or a folder on this computer anywhere in the card keeps it in Toolroll.
      if (privateWords(text)) return stale("Its terms name a key or a folder on this computer, so you review it in Toolroll.");
      return { ack: "Read the plan, then approve.", edit: { text,
        rows: [[{ label: DECIDE_LABELS.approve, token: yes }], [{ label: DECIDE_LABELS.edit, link: { label: DECIDE_LABELS.edit, path: chatControlHref("approval", row.taskId) } }, { label: DECIDE_LABELS["not-now"], token: later }]], tokens: [yes, later] } };
    }
    // The first tap asks; only the yes acts, bound to exactly what this button was.
    spend();
    const spec: ActSpec = { act: row.act, run: row.run, digest: row.digest };
    const yes = mint(store, seat, input.message, spec, row.taskId, "yes", now);
    const cancel = mint(store, seat, input.message, spec, row.taskId, "cancel", now);
    return { ack: "Confirm below.", edit: { text: `${body}\n\n${QUESTIONS[row.act as keyof typeof QUESTIONS](name)}`,
      rows: [[{ label: DECIDE_LABELS.yes, token: yes }, { label: DECIDE_LABELS.cancel, token: cancel }]], tokens: [yes, cancel] } };
  }

  // The yes: the act itself, through the door the console uses.
  spend();
  const done = (said: string, rows: DecideButton[][] = []): DecideTapOutcome => ({ ack: said, edit: { text: `${body}\n\n${said}`, rows, tokens: [] } });
  const notDone = (said: string): DecideTapOutcome => ({ ack: "Not done.", edit: { text: `${body}\n\n✗ Not done: ${said}`, rows: linksFor(target), tokens: [] } });
  switch (row.act) {
    case "accept": {
      if (input.root === undefined) return notDone("this chat can't read the saved result. Open it in Toolroll.");
      const finished = acceptAndCompleteAsOperator(store, row.taskId, { runId: row.run, receiptDigest: row.digest, note: null }, who, now, input.root);
      return finished.ok ? done("✓ Accepted and finished. The recorded checks are unchanged.") : notDone(finished.message);
    }
    case "retry": {
      const stamp = chatTaskStamp(store, who, row.taskId);
      const retried = applyChatTaskAction(store, who, { task: row.taskId, operation: "retry", stamp }, now, true, input.root === undefined ? {} : { evidenceRoot: input.root });
      return retried.ok ? done("✓ Queued again. Existing approvals and holds still apply.") : notDone(retried.message);
    }
    case "approve": {
      if (row.digest.startsWith(RELEASE_DIGEST)) {
        if (releaseCheckScope(store.getScope(row.taskId))) return notDone(RELEASE_PASSKEY_REQUIRED);
        const ciHold = releaseCiHoldOf(store, row.taskId);
        if (ciHold !== null) return notDone(releaseCiHoldWords(ciHold));
        const release = releaseInChat(store, row.taskId, who.name, now, seat.channel, seat, input.root);
        if (!release.ok) return notDone(release.why);
        const cardDigest = release.card.digest;
        // The seal knows which card it came from: a chat seal of a deploy gate needs this evidence (store.ts).
        if (!store.sealScopeApproval(row.taskId, who.name, now, {}, { kind: "chat", modeDigest: release.modeDigest, card: "release", cardDigest })) return notDone("the release couldn't be approved from chat. Open it in Toolroll.");
        const sealedDigest = store.getScope(row.taskId)?.approvedDigest ?? "";
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: row.taskId, runId: null, action: APPROVAL_PROOF, outcome: "chat", source: "request",
          detail: JSON.stringify({ v: 1, at: now.toISOString(), generation: store.accountOf(who.name)?.generation ?? 0, digest: sealedDigest, card: "release", cardDigest }) });
        const where = `${CHANNEL_NAMES[seat.channel]} · chat binding #${seat.binding}`;
        store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: row.taskId, runId: null, action: "release approved in chat", outcome: "approved",
          source: "request", detail: `via ${where} · ${release.source} ${release.modeDigest} · card ${cardDigest}` });
        // Said everywhere the person hears from Toolroll (their other chats and push), naming the chat it came from.
        const terms = release.scope.releaseTerms ?? null;
        store.enqueueNotification({ dedupeKey: `release-approved-chat:${row.taskId}:${cardDigest}`, kind: "release-approved", recipient: who.name, pushClass: "attention",
          subject: `Release${terms === null ? "" : ` ${terms.packageVersion}`} approved from ${CHANNEL_NAMES[seat.channel]}`,
          body: `You approved "${name}"${terms === null ? "" : ` (${terms.approvedSha.slice(0, 7)}, pull request #${terms.pr})`} from ${CHANNEL_NAMES[seat.channel]}. If that wasn't you, stop it in Toolroll now.`,
          link: chatControlHref("task", row.taskId), source: { taskRef: ref.id } }, now);
        return done("✓ Release approved. It deploys when its check passes and someone runs the release.");
      }
      if (row.digest.startsWith(REQUESTS_DIGEST)) return approveRequests(store, seat, who, row.taskId, row.digest, target, body, input.message, input.root, now);
      const plan = planInChat(store, row.taskId, who.name, now, seat.channel, input.root);
      if (!plan.ok) return notDone(plan.why);
      if (releaseCheckScope(plan.scope)) return notDone(RELEASE_PASSKEY_REQUIRED);
      if (deployGateScope(plan.scope)) return notDone("This is a release: approve it from its release card.");
      if (passwordOnlySeal(plan.scope)) return notDone(needsFullCard(plan.scope));
      // The one approval every road shares (scope.ts approve): the rules, two-person votes and the proof, as this person.
      // plan.digest matched this button's kept digest above (staleWhy), so these are the words its card showed.
      const words = wholeTermsText(store, row.taskId, plan.scope, now);
      if (plan.whole && (plan.digest !== row.digest || !fitsOneMessage(words, seat.channel) || privateWords(words))) return notDone("this plan changed. Open it in Toolroll.");
      const approved = approvePlan(store, input.root, row.taskId, who.name, now, row.digest, "", { chat: { modeDigest: plan.modeDigest, shown: plan.whole ? { expect: cardTermsDigest(words), terms: words } : null } });
      if (!approved.ok && approved.reason === "second-approver") return done(gateWords({ verdict: "vote", have: approved.have, need: 2, already: approved.already }));
      if (!approved.ok) return notDone("the plan couldn't be approved from chat. Open it in Toolroll.");
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: row.taskId, runId: null, action: "plan approved in chat", outcome: "approved",
        source: "request", detail: `via ${seat.channel} · chat binding #${seat.binding} · ${plan.source} ${plan.modeDigest}` });
      return done("✓ Approved. Work starts when a worker is free.");
    }
    case "merge": {
      const merge = mergeInChat(store, row.taskId, row.run ?? 0, who.name, now, seat.channel);
      if (!merge.ok) return notDone(merge.why);
      const via = `via ${seat.channel} · chat binding #${seat.binding} · ${merge.source} ${merge.modeDigest} · ${merge.head.slice(0, 12)}`;
      // The approval is ledgered with the tap, so a bridge that stops before GitHub answers still leaves it on record;
      // what GitHub then did is its own line (recordChatMerge).
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: ref.repo, taskId: row.taskId, runId: row.run ?? null, action: "merge approved in chat", outcome: "approved",
        source: "request", detail: via });
      return { ack: "Merging…", edit: { text: `${body}\n\nMerging…`, rows: [], tokens: [] }, merge: { runId: row.run ?? 0, taskId: row.taskId, by: who.name, repo: ref.repo, via } };
    }
    default:
      return { ack: "That button doesn't do anything now.", ignored: true };
  }
}

/** A chat merge's second ledger line, after the GitHub call: merged, or failed and why (its approval is the first). */
export function recordChatMerge(store: Store, merge: ChatMerge, result: { ok: true } | { ok: false; message: string }, now: Date): void {
  store.recordAction({ at: now.toISOString(), actor: merge.by, repo: merge.repo, taskId: merge.taskId, runId: merge.runId, action: "merge from chat",
    outcome: result.ok ? "merged" : "failed", source: "request", detail: result.ok ? merge.via : `${merge.via} · ${phoneText(result.message, 160)}` });
}

/** What the card says once the merge came back. */
export function mergedText(shown: string, result: { ok: true } | { ok: false; message: string }): string {
  const body = shown.replace(/\n\nMerging…$/, "");
  return result.ok ? `${body}\n\n✓ Merged.` : `${body}\n\n✗ Not merged: ${result.message}`;
}

// ---- Request changes: the next message is the feedback -----------------------------------------------

export type DecidePrompt = { id: number; taskId: string; run: number; digest: string; message: string | null };

/** One open "What should change?" per person and chat: a newer one replaces it. */
function openDecidePrompt(store: Store, seat: DecideSeat, taskId: string, run: number, digest: string, now: Date): number {
  store.handle.prepare("UPDATE chat_decide_prompt SET consumed_at = ? WHERE channel = ? AND binding = ? AND chat = ? AND consumed_at IS NULL")
    .run(now.toISOString(), seat.channel, seat.binding, seat.chat);
  return Number(store.handle.prepare("INSERT INTO chat_decide_prompt (channel, binding, chat, task_id, run, digest, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(seat.channel, seat.binding, seat.chat, taskId, run, digest, now.toISOString(), new Date(now.getTime() + PROMPT_TTL_MS).toISOString()).lastInsertRowid);
}

/** The message that asked "What should change?", once it was sent. */
export function placeDecidePrompt(store: Store, id: number, message: string): void {
  store.handle.prepare("UPDATE chat_decide_prompt SET message = ? WHERE id = ? AND message IS NULL").run(message, id);
}

export function openPromptFor(store: Store, seat: Pick<DecideSeat, "channel" | "binding" | "chat">, now: Date): DecidePrompt | null {
  const row = store.handle.prepare("SELECT * FROM chat_decide_prompt WHERE channel = ? AND binding = ? AND chat = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1")
    .get(seat.channel, seat.binding, seat.chat, now.toISOString());
  return row === undefined ? null : { id: Number(row["id"]), taskId: String(row["task_id"]), run: Number(row["run"]), digest: String(row["digest"]),
    message: row["message"] == null ? null : String(row["message"]) };
}

/** Whether this message answers the prompt: the person's next message, unless it replies to some other message. */
export function answersPrompt(prompt: DecidePrompt, replyTo: string | null): boolean {
  return replyTo === null || (prompt.message !== null && prompt.message === replyTo);
}

/** The person's message after "What should change?": a revision of the exact result, with these words as its
 * feedback, through the result page's own service. Says what was sent, once. */
export function applyDecideFeedback(store: Store, seat: DecideSeat, prompt: DecidePrompt, text: string, repos: readonly string[], root: string | undefined, now: Date):
  { said: string; link: DecideLink | null } {
  store.handle.prepare("UPDATE chat_decide_prompt SET consumed_at = ? WHERE id = ?").run(now.toISOString(), prompt.id);
  const name = title(store, prompt.taskId);
  const verified = verifyApproverStanding(store, seat.approver, seat.generation, repos);
  if (!verified.ok) return { said: "That result isn't available here now. Nothing was sent.", link: null };
  const why = staleWhy(store, { act: "changes", taskId: prompt.taskId, run: prompt.run, digest: prompt.digest }, verified.who, now, seat.channel, root);
  if (why !== null) return { said: `${why} Your feedback wasn't sent.`, link: { label: "Open task", path: chatControlHref("task", prompt.taskId) } };
  if (root === undefined) return { said: "This chat can't read the saved result, so your feedback wasn't sent. Open it in Toolroll.", link: null };
  const revised = requestResultChanges(store, root, {
    run: prompt.run, batch: "", source: prompt.digest, actor: verified.who.name, repos: verified.who.repos,
    note: text, path: "", line: "", request: sha(`chat-decide:${seat.channel}:${prompt.id}`).slice(0, 32), allowMode: true,
    // The chat's own verified person, answering "What should change?" in their own words.
    origin: "person",
  }, now);
  if (!revised.ok) return { said: `Your feedback wasn't sent: ${revised.message}`, link: null };
  const quoted = phoneText(text, 1_000).split("\n").map(line => `| ${line}`).join("\n");
  const scope = store.getScope(revised.id);
  const approved = scope !== null && scope.approvedDigest != null && scope.approvedDigest === scope.digest;
  return {
    said: `Changes requested for "${name}":\n${quoted}\n\n${approved ? "The revision starts under your automatic approval settings." : "The revision waits for your approval."}`,
    link: approved ? { label: "Open task", path: chatControlHref("task", revised.id) } : { label: "Review & start", path: chatControlHref("approval", revised.id) },
  };
}

/** The link a card keeps when it can't act in chat: a plan's is Review & start, opening the decision card. */
export function decideFallbackLink(target: DecideTarget | null): DecideLink | null {
  if (target?.kind === "requests") return { label: OPEN_IN_TOOLROLL, path: YOUIYOUX_HOME_PATH };
  return target?.kind === "plan" ? { label: "Review & start", path: taskLinkOf({ task: target.taskId, decide: true }) } : null;
}

/** Which card a pushed notification is, from its recorded kind and task — never from its words. */
export function decideTargetOf(row: { kind: string; taskId: string | null; run: number | null }): DecideTarget | null {
  if (row.taskId === null) return null;
  if (row.kind === "acceptance-ready" && row.run !== null) return { kind: "result", taskId: row.taskId, run: row.run };
  if (row.kind === "plan-ready") return { kind: "plan", taskId: row.taskId };
  if (row.kind === YOUIYOUX_CARD_KIND) return { kind: "requests", taskId: row.taskId };
  if (row.kind === "pull-request-ready" && row.run !== null) return { kind: "merge", taskId: row.taskId, run: row.run };
  if (/fail|exhausted|stalled|fenced/.test(row.kind)) return { kind: "failed", taskId: row.taskId };
  return null;
}

/** A plan card's one line: the task's number, "plan ready", and its title (docs/plans/plain-toolroll.md P1.5). */
function planLineOf(store: Store, taskId: string, number: number): string {
  return `#${number}: plan ready · ${title(store, taskId)}`;
}
