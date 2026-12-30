import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stagePlanEdit } from "../../test/approval-terms.js";
import { approvePlan, planApprovalFor } from "../plan-approval.js";
/**
 * Live cards from a paired iPhone (ADR 0006, Slice 3): what each card's button does on the phone (derived on the Mac),
 * `chat.proposal.confirm` through the shared door as this iPhone's own tap, approval cards only settled by an exact
 * passkey proof, `chat.proposal.dismiss`, and every adversarial road refused with nothing written.
 */
import { anchorRelease } from "../../test/crew.js";
import { Crew } from "../crew/board.js";
import { setupKey } from "../task-setup.js";
import { canvasProjectId } from "../canvas-reads.js";
import { canvasIdKey } from "./canvas.js";
import { createCompanionWork } from "./work.js";
import { advanceFlows } from "../flow-engine.js";
import type { LiveSteps } from "../contracts/workflow-steps.js";
import { chatDestinations } from "./chat-destinations.js";
import { workflowProject } from "../workflow-edit.js";
import { createCompanionActions } from "./actions.js";
import type { CompanionReadRuntime } from "./reads.js";
import type { WorkflowReview } from "../workflow-start.js";
import { unlockPhone } from "../../test/webauthn-test-support.js";
import { alertOpened } from "../thread-alerts.js";
import { recordThreadOpening } from "../thread-opening.js";
import { flowFromSteps } from "../flows.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { computerAccess } from "../../test/approval-terms.js";
import { acquire, finalize } from "../claim.js";
import { prepareSharedAction, type ChatAction } from "../chat-actions.js";
import { setTaskCheckLevel } from "../check-levels.js";
import { chatTaskStamp } from "../chat-task-actions.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { phoneCardActOf, provedCardOf } from "../lead-doors.js";
import { PersonalQueue } from "../lead-queue.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { fileTaskProposal } from "../proposal.js";
import { register } from "../runner.js";
import { addApprover, approve, APPROVAL_PROOF, propose } from "../scope.js";
import { openStore, type LeadProposal, type Store } from "../store.js";
import { requestTaskStop } from "../task-control.js";
import type { ChatEnablement, LiveTurn } from "../server/chat-projection.js";
import { subscriptionCredentialKey } from "../converse.js";
import { createCompanionChat, CompanionChatError } from "./chat.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, pruneDeviceIdempotency, revokePairedDeviceRecord, savePendingDevice } from "./store.js";

const T0 = new Date("2026-11-29T12:00:00.000Z");
const REPO = "/repo/cards";
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let store: Store, who: VerifiedApprover, token: string, session: number, thread: number;
const liveTurns = new Map<number, LiveTurn>();

function pairPhone(deviceId: string, account = "alex"): PairedDevicePrincipal {
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId, accountName: account, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation, createdAt: T0.toISOString() });
  expect(activatePendingDevice(store, deviceId, T0)).toBe("activated");
  return { kind: "paired-device", deviceId, accountName: account, workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
}
const enablement = (): ChatEnablement => ({ ok: true, billing: "subscription", config: { provider: "claude-subscription" } as never, key: null, keySource: null, price: null,
  credentialKey: subscriptionCredentialKey("claude-subscription") });
const unlockedPhone = (id = "dev-a") => unlockPhone(store, () => T0, pairPhone(id));

function harness(repos = [REPO], evidenceRoot?: string) {
  return createCompanionChat({
    ...(evidenceRoot && { evidenceRoot }),
    runtime: { store, clock: () => T0, managedRepos: () => repos, runVisible: run => repos.includes(store.refById(run.taskRef)?.repo ?? ""), visible: repo => repo !== null && repos.includes(repo), chatEnablement: enablement, familyOf: task => store.taskFamilyOf(task, [REPO], false) },
    queue: { queue: new PersonalQueue(store), kick: () => undefined }, liveTurns, nowMs: () => T0.getTime(), watchPollMs: 60_000,
  });
}
function card(kind: LeadProposal["kind"], payload: Record<string, unknown>): number {
  const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread, credentialKey: "cards", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
  if (!turn.ok) throw Error(turn.reason);
  const started = store.startLeadTurn(turn.id, T0);
  if (!started.ok) throw Error("start");
  const id = store.draftLeadProposal({ thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest }, T0)!;
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, T0);
  return id;
}
const action = (operation: ChatAction, input: Record<string, unknown>) => card("action", { ...prepareSharedAction(store, who, operation, input, undefined, T0) });
function building(id = "t-1"): number {
  if (store.getScope(id) === null) propose(store, { taskId: id, goal: "Tidy.", now: T0 });
  if (store.getScope(id)!.approvedDigest !== store.getScope(id)!.digest) expect(approve(store, id, "alex", T0, store.getScope(id)!.digest, token).ok).toBe(true);
  register(store, { name: "worker", host: "test", capacity: 1, repos: [REPO], now: T0, newToken: () => "worker-token" });
  const ref = store.lookupRef(id)!, claim = acquire(store, ref.id, "worker", { token: "worker-token", now: T0, newLeaseId: () => "lease-1" });
  if (!claim.ok) throw Error(claim.reason);
  const route = store.routeAuthorityFor(ref.id, "builder");
  if (!route?.ok) throw Error("route");
  return store.startRun({ taskRef: ref.id, leaseId: claim.claim.leaseId, runner: "worker", branch: "fixture", worktree: "/w", route: route.stamp, now: T0 });
}
function stopped(): number {
  const run = building();
  expect(requestTaskStop(store, { taskId: "t-1", runId: run, by: "alex", via: "web" }, T0).ok).toBe(true);
  finalize(store, "lease-1", { kind: "interrupted", runId: run, taskId: "t-1", stopRun: run, now: T0 });
  return run;
}
type Shown = { display?: import("../engine-chat.js").PhoneCardDisplay; lines: string[]; id: number; state: string; said: string | null; canConfirm?: boolean; act?: { kind: string; label: string; task?: string; digest?: string; runId?: number } };
const cardsOf = (chat: ReturnType<typeof harness>, phone: PairedDevicePrincipal): Shown[] =>
  ((chat.chatRead(phone, { thread: { kind: "lead" } }) as { messages: { cards: Shown[] }[] }).messages.flatMap(one => one.cards));
const codeOf = (work: () => unknown): string => {
  try { work(); return "ok"; } catch (error) { return error instanceof CompanionChatError ? error.code : `threw: ${String(error)}`; }
};
const ledgerCount = () => Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger").get()?.["n"]);

beforeEach(() => {
  store = openStore(":memory:");
  liveTurns.clear();
  const account = addApprover(store, "alex", T0);
  if (!account.ok) throw new Error("approver");
  token = account.token;
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
  loadOrCreateCompanionHostKeys(store.handle, T0);
  if (!fileTaskProposal(store, { id: "t-1", title: "Tidy the footer", repo: REPO, filedVia: "cli", planning: "skip" }, T0).ok) throw new Error("task");
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
  if (!verified.ok) throw Error("identity");
  who = verified.who;
  session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "cards", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, T0);
  thread = store.openLeadThread(who.name, who.ceilingDigest, T0).thread.id;
});
afterEach(() => store.close());

describe("what a card's button does on the iPhone (derived on the Mac)", () => {
  test.each(["phone", "token"])("enrolling another project cannot put its notes into an existing %s view", async view => {
    const { noteLeadPlanApproved } = await import("../lead-plan-approval.js");
    const { trayOf, saveTrayDraft } = await import("../chat-v2/tray.js");
    const projects = [REPO, "/other"];
    store.saveApprover("admin", "h".repeat(64), T0);
    expect(store.setAccountProjects("alex", projects, "admin", T0).ok).toBe(true);
    const open = (repos: string[]) => {
      const actor = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, repos, "personal");
      if (!actor.ok) throw Error(actor.reason);
      who = actor.who;
      thread = store.openLeadThread("alex", who, T0).thread.id;
      session = store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: "cards", ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, T0);
    };
    open([REPO]);
    card("task", { title: "Review totals", repo: REPO });
    expect(fileTaskProposal(store, { id: "t-2", title: "Private plan", repo: "/other", filedVia: "cli" }, T0).ok).toBe(true);
    expect.soft(noteLeadPlanApproved(store, "alex", "t-2", "other", T0)).toBe(false);
    expect(noteLeadPlanApproved(store, "alex", "t-1", "same", T0)).toBe(true);
    if (view === "phone") {
      card("control", { control: "task", task: "t-2", taskTitle: "Private plan" });
      card("task_action", { task: "t-2", operation: "stop", run: 7 });
      const read = harness().chatRead(pairPhone("limited"), { thread: { kind: "lead" } });
      expect(JSON.stringify(read)).not.toContain("Private plan");
    } else {
      const tray = (repos: string[]) => trayOf({ store, now: T0, project: null, deck: { cards: [], needsYouCount: 0 },
        viewer: { name: "alex", role: "approver", access: projects, repos, includeUnscoped: false, visible: () => true } });
      expect(tray([REPO]).counts.chat).toBe(1);
      expect.soft(JSON.stringify(store.listLeadMessages(thread, 10))).not.toContain("Private plan");
      open(projects);
      const turn = store.getLeadProposal(card("task", { title: "Mixed", repo: REPO }))!.turn;
      store.recordLeadAsk({ turn, thread, question: "Mixed?", options: ["Yes", "No"] }, T0);
      expect(tray(projects).counts.chat).toBe(1);
      const fewer = tray([REPO]);
      expect(fewer.items).toEqual([]);
      expect(saveTrayDraft(store, fewer, "alex", `ask:${turn}`, { option: 0 }, T0).ok).toBe(false);
    }
  });

  test("a restricted token cannot read or draft on a mixed project thread", async () => {
    const { trayOf, saveTrayDraft } = await import("../chat-v2/tray.js");
    const proposal = card("task", { title: "Restricted", repo: REPO });
    const turn = store.getLeadProposal(proposal)!.turn;
    store.recordLeadAsk({ turn, thread, question: "Restricted?", options: ["Yes", "No"] }, T0);
    store.handle.prepare("UPDATE lead_thread SET scope_kind='project', scope_key=?, ceiling_digest='all-projects' WHERE id=?").run(REPO, thread);
    const tray = (includeUnscoped: boolean) => trayOf({ store, now: T0, project: null,
      deck: { cards: [], needsYouCount: 0 },
      viewer: { name: "alex", role: "approver", access: null, repos: [REPO], includeUnscoped, visible: () => true } });
    expect(tray(true).counts.chat).toBe(2);
    expect(saveTrayDraft(store, tray(true), "alex", `ask:${turn}`, { option: 1 }, T0).ok).toBe(true);
    const limited = tray(false);
    expect.soft(limited.items).toEqual([]);
    expect(limited.staleDrafts).toEqual([]);
    expect(saveTrayDraft(store, limited, "alex", `ask:${turn}`, { option: 0 }, T0)).toMatchObject({ ok: false, status: 404 });
  });

  test("a phone gets only reachable information cards, with complete rows inside its byte budget", () => {
    const chat = harness(), phone = pairPhone("dev-view");
    const row = Array(6).fill("界".repeat(80)) as string[];
    const table = { kind: "table", heading: "Builders", origin: "records", columns: row.map(() => ({ label: "Builder", numeric: false })), rows: [row], more: 3 };
    const view = { version: 1, title: "Builders", asOf: T0.toISOString(), repos: [REPO], blocks: [table],
      buttons: [{ label: "Open task", path: "/t/t-1" }], actions: [{ proposal: 1, label: "Start" }] };
    const post = (changes: Record<string, unknown>) => card("control", { control: "card", card: { ...view, ...changes }, plain: "Saved words" });
    const fits = post({}), large = post({ blocks: [{ ...table, rows: Array(20).fill(row) }] });
    const hidden = post({ repos: [REPO, "/private"], title: "Private" });
    const legacy = post({ version: 2 });
    const cards = cardsOf(chat, phone) as (Shown & { card?: typeof view })[];
    expect(cards.some(one => one.id === hidden)).toBe(false);
    expect(JSON.stringify(cards)).not.toContain(REPO);
    const small = cards.find(one => one.id === fits)!;
    expect(small).toMatchObject({ task: null, card: { blocks: [table], buttons: view.buttons } });
    expect(small.canConfirm).toBeUndefined();
    expect(cards.find(one => one.id === legacy)?.lines).toEqual(["Saved words"]);
    const big = cards.find(one => one.id === large)!;
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(24 * 1024);
    const kept = big.card!.blocks[0]!;
    expect(kept.rows.length).toBeGreaterThan(0);
    expect(kept.rows.length).toBeLessThan(20);
    expect(kept.rows).toEqual(Array(kept.rows.length).fill(row));
    expect(kept.more).toBe(23 - kept.rows.length);
  });

  test("only phone destinations in this account’s projects survive chat.read", () => {
    const chat = harness(), phone = pairPhone("dev-links");
    const other = "/other";
    expect(fileTaskProposal(store, { id: "outside", title: "Private", repo: other, filedVia: "cli" }, T0).ok).toBe(true);
    const run = stopped();
    const question = store.saveDecision({ run, urgency: "blocking", recap: "Checkout", question: "Keep the footer?",
      options: [{ id: "keep", label: "Keep", consequence: "No change", reversible: true }], recommendation: "keep" }, T0);
    const workflow = (repo: string) => {
      const definition = flowFromSteps([{ kind: "inbox", title: "Check receipt" }]);
      const flow = store.createFlow({ repo, name: "Returns", by: who.name, definitionJson: JSON.stringify(definition) }, T0);
      const id = store.addFlowCard({ flow, title: "Refund", description: null, stage: definition.start, by: who.name, byKind: "person" }, T0);
      return { flow, card: id };
    };
    const mine = workflow(REPO), theirs = workflow(other);
    const restricted = chatDestinations(store, [REPO], () => false);
    for (const path of [
      "https://example.org/projects", "//example.org/projects", "/projects?next=/settings", "/t/../projects",
      "/t/t-1%2F..%2Foutside", "/chat?task=t-1&task=outside", "/t/outside", "/t/t-1?version=outside",
      "/flows/" + theirs.flow, "/d/" + question, "/t/t-1?tab=result&run=" + run,
    ]) expect(restricted.resolve(path), path).toBeUndefined();
    const receipt = (href: string) => {
      const id = card("action", {});
      expect(store.casLeadProposal(id, "pending", "confirmed", who.name, { href }, T0)).toBe(true);
      return id;
    };
    const screens = { projects: "projects", flows: "workflows", recipes: "workflows", lead: "lead", settings: "settings",
      providers: "agents", appearance: "appearance", fastApprovals: "approvals", phoneTerminals: "terminals" };
    const fixed = Object.entries(screens).map(([control, name]) => [card("control", { control }), name] as const);
    const result = card("control", { control: "result", task: "t-1", run });
    const edit = receipt(`/flows/${mine.flow}`);
    const open = receipt(`/flows/${mine.flow}?card=${mine.card}`);
    const slack = card("control", { control: "slack" });
    const denied = [
      card("control", { control: "task", task: "outside" }),
      card("control", { control: "result", task: "t-1", run: run + 10 }),
      slack,
      receipt(`/flows/${theirs.flow}?card=${theirs.card}`),
      receipt(`/flows/${mine.flow}?card=${theirs.card}`),
      receipt("https://example.org/flows/1"),
    ];
    const info = (...paths: string[]) => card("control", { control: "card", card: {
      version: 1, title: "Review", repos: [REPO], asOf: T0.toISOString(), blocks: [{ kind: "text", text: "Review" }],
      buttons: paths.map(path => ({ label: "Open", path })), actions: [],
    } });
    const links = info(`/d/${question}`, "/t/outside", "/chat?task=t-1&task=outside", "/t/t-1/../outside");
    const tricks = info("/t/%74-1", "/settings#unknown", "/t/t-1?next=https://example.org", "/t/t-1\\outside");
    const external = info("/projects", "/t/t-1?tab=result&run=" + run, "/settings/../projects", "/projects%3fnext=example.org");
    const read = cardsOf(chat, phone);
    const shown = new Map(read.map(one => [one.id, one]));
    for (const [id, name] of fixed) expect(shown.get(id)).toMatchObject({ destination: { screen: { name } } });
    expect(shown.get(result)).toMatchObject({ task: "t-1", destination: { result: { task: "t-1", run } } });
    expect(shown.get(edit)).toMatchObject({ destination: { workflow: { project: workflowProject(REPO), id: mine.flow } } });
    expect(shown.get(open)).toMatchObject({ destination: { flowCard: mine } });
    expect(shown.get(slack)).toMatchObject({ note: expect.any(String) });
    for (const id of denied) {
      expect(shown.get(id)).toMatchObject({ task: null });
      expect(shown.get(id)).not.toHaveProperty("destination");
    }
    expect(shown.get(links)).toMatchObject({ targets: [{ task: { id: "t-1" } }], card: { buttons: [{ path: "/t/t-1" }] } });
    expect(shown.get(external)).toMatchObject({ targets: [{ screen: { name: "projects" } }, { result: { task: "t-1", run } }] });
    expect(shown.get(tricks)).toMatchObject({ card: { buttons: [] } });
    expect(JSON.stringify(read)).not.toMatch(/"href"|example\.org|\.\.\/|%74|\/repo\/cards/);
  });

  test("the Lead's question reaches the phone with its choices, and closes once its owner answers", () => {
    const chat = harness(), phone = pairPhone("dev-ask");
    const turn = store.getLeadProposal(card("control", { control: "task", task: "t-1", taskTitle: "Old title" }))!.turn;
    const question = "Keep the old API one more release?", options = ["Keep it", "Remove it now"];
    store.recordLeadAsk({ turn, thread, question, options }, T0);
    type Read = { messages: { id: number; role: string; ask?: unknown; cards: { label: string }[] }[] };
    const reply = () => (chat.chatRead(phone, { thread: { kind: "lead" } }) as Read).messages.find(one => one.role === "assistant")!;
    const dedupeKey = "phone-answer:" + turn;
    store.enqueueNotification({ dedupeKey, kind: "lead-ask", subject: question, body: "", recipient: who.name, pushClass: "attention" }, T0);
    const alert = store.listNotifications("pending").find(row => row.dedupeKey === dedupeKey)!;
    const { opening } = chat.chatRead(phone, { thread: { kind: "lead" } }) as { opening: string };
    expect(alertOpened(store, who.name, alert)).toBe(false);
    expect(recordThreadOpening(store, who, "lead:" + thread, opening, T0, {}, () => true, () => true)?.changed).toBe(true);
    expect(alertOpened(store, who.name, alert)).toBe(true);
    expect(reply().ask).toEqual({ turn, question, options, open: true });
    expect(reply().cards[0]!.label).toBe("Tidy the footer"); // a shortcut is named for its task, never "Open control"
    chat.chatSend(phone, { thread: { kind: "lead" }, text: "Keep it", idempotencyKey: KEY(1) });
    expect(reply().ask).toEqual({ turn, question, options, open: false });
  });

  test("a choice too long to send back whole shows its question closed", () => {
    const chat = harness(), phone = pairPhone("dev-long");
    const turn = store.getLeadProposal(card("control", { control: "task", task: "t-1", taskTitle: "" }))!.turn;
    store.recordLeadAsk({ turn, thread, question: "Which?", options: ["x".repeat(400), "Short"] }, T0);
    const read = chat.chatRead(phone, { thread: { kind: "lead" } }) as { messages: { ask?: { open: boolean } }[] };
    expect(read.messages.find(one => one.ask)!.ask!.open).toBe(false);
  });

  test("allowlisted cards tap; approvals go to their passkey verb with the card's own binding; the rest wait for the Mac", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const archive = action("task_archive", { task: "t-1" });
    propose(store, { taskId: "t-1", goal: "Tidy the footer.", now: T0 });
    const digest = planApprovalFor(store, undefined, "t-1", T0)!.digest;
    const approval = action("scope_approve", { task: "t-1" });
    const rename = action("lead_identity", { name: "Sam", persona: "Keep replies short." });
    const unhold = card("unhold", { task: "t-1", holdId: 1 });
    const shown = new Map(cardsOf(chat, phone).map(one => [one.id, one] as const));
    expect(shown.get(archive)).toMatchObject({ state: "pending", canConfirm: true });
    expect(shown.get(approval)).toMatchObject({ act: { kind: "approve", task: "t-1", digest } });
    expect(shown.get(rename)).toMatchObject({ state: "pending", canConfirm: true });
    expect(shown.get(unhold)?.canConfirm).toBeUndefined();
    expect(shown.get(unhold)?.act).toBeUndefined();

    const root = mkdtempSync(join(tmpdir(), "lead-plan-"));
    try {
      const apply = stagePlanEdit(store, root, "t-1", T0);
      const saved = card("action", { ...prepareSharedAction(store, who, "scope_approve", { task: "t-1" }, root, T0) });
      const device = harness([REPO], root);
      const read = () => cardsOf(device, phone).find(one => one.id === saved)!;
      const seen = read().act!.digest!;
      expect(seen).toBe(planApprovalFor(store, root, "t-1", T0)!.digest);
      apply();
      expect(read()).toMatchObject({ state: "expired", note: "Superseded — the plan changed." });
      expect(approvePlan(store, root, "t-1", "alex", T0, seen, token)).toMatchObject({ ok: false, reason: "changed" });
      expect(store.getScope("t-1")!.approvedDigest).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("phone previews keep decision facts, the exact plan binding and the old card lines", () => {
    const phone = pairPhone("dev-a"), chat = harness();
    const task = card("task", { title: "Compare totals", goal: "Include refunds", repo: REPO, not: "Invoices", checks: "off",
      touches: ["src/footer.ts"], builderAgent: { provider: "codex", model: "default" } });
    const stop = card("task_action", { task: "t-1", operation: "stop", run: 7 });
    setTaskCheckLevel(store, "t-1", "off", "alex", T0);
    propose(store, { taskId: "t-1", goal: "Keep cents.", outOfScope: "Invoices", touches: ["src/footer.ts"], budgetMicrousd: 2000000, now: T0 });
    const approve = action("scope_approve", { task: "t-1" });
    const shown = new Map(cardsOf(chat, phone).map(one => [one.id, one] as const));
    expect(shown.get(task)?.display).toMatchObject({ title: "Compare totals", context: expect.stringContaining("Cards") });
    const words = (id: number) => shown.get(id)?.display?.lines.join(" ");
    for (const value of ["Include refunds", "Invoices", "src/footer.ts", "Checks off", "codex"]) expect(words(task)).toContain(value);
    expect(shown.get(stop)?.display).toMatchObject({ title: "Tidy the footer", stop: true });
    expect(words(stop)).not.toMatch(/t-1|#7/);
    expect(shown.get(stop)?.lines.join(" ")).toContain("t-1 · Run #7");
    expect(shown.get(approve)?.act?.digest).toBe(planApprovalFor(store, undefined, "t-1", T0)!.digest);
    for (const value of ["Keep cents.", "Invoices", "src/footer.ts", "Checks off", "$2.00", process.platform === "win32" ? "Network" : `Access · ${computerAccess}`, "Tools", "Agent"]) expect(words(approve)).toContain(value);
  });

  test("a reply in progress holds an approval card's action back, and the card still opens its task on the phone", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const run = stopped();
    const resume = action("task_resume", { task: "t-1", run });
    const result = card("control", { control: "result", task: "t-1", run });
    const finding = card("control", { control: "findings", task: "t-1" });
    const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread, credentialKey: "cards", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
    expect(turn.ok && store.startLeadTurn(turn.id, T0).ok).toBe(true);
    const cards = cardsOf(chat, phone);
    expect(cards.find(one => one.id === result)).toMatchObject({ taskPath: `/t/t-1?tab=result&run=${run}`, destination: { result: { task: "t-1", run } } });
    expect(cards.find(one => one.id === finding)).toMatchObject({ taskPath: "/t/t-1#findings" });
    const shown = cards.find(one => one.id === resume);
    expect(shown?.act).toBeUndefined();
    expect(shown).toMatchObject({ state: "pending", task: "t-1" });
  });

  test("a resume card (either shape) goes to task.resume with its exact attempt, never a tap", () => {
    const run = stopped();
    expect(phoneCardActOf({ kind: "task_action", state: "pending", payload: { task: "t-1", operation: "resume", run } })).toEqual({ kind: "resume", task: "t-1", runId: run });
    const resume = action("task_resume", { task: "t-1", run });
    expect(phoneCardActOf(store.getLeadProposal(resume)!)).toEqual({ kind: "resume", task: "t-1", runId: run });
    expect(phoneCardActOf({ kind: "task_action", state: "confirmed", payload: { task: "t-1", operation: "stop", run } })).toBeNull();
  });
});

describe("chat.proposal.confirm and dismiss", () => {
  test("a card that turns crew chat on asks for the passkey when one of the agents works on a release, and stays open without it", () => {
    const chat = harness(), phone = pairPhone("dev-crew"), crew = new Crew(store);
    if (!fileTaskProposal(store, { id: "t-2", title: "Check the footer", repo: REPO, filedVia: "cli" }, T0).ok) throw Error("task");
    const board = crew.register({ thread, owner: who.name, repo: REPO, card: 44, tasks: ["t-1", "t-2"], title: "Footer" }, T0);
    const id = action("crew_enable", { board, reason: "Both agents edit the footer.", signals: ["shared-files"] });
    anchorRelease(store, REPO, "t-2", T0);
    expect(() => chat.chatCardConfirm(phone, { card: id, idempotencyKey: KEY(61) })).toThrow(expect.objectContaining({ code: "passkey_step_up_required" }));
    expect([store.getLeadProposal(id)?.state, crew.boardOf({ card: 44 })]).toEqual(["pending", null]);
    store.handle.prepare("DELETE FROM release_authority").run();
    expect(chat.chatCardConfirm(phone, { card: id, idempotencyKey: KEY(62) })).toMatchObject({ ok: true });
    expect(crew.boardOf({ card: 44 })).toBe(board);
  });

  test("a workflow draft links to a full review and cannot use chat’s one-tap confirmation", () => {
    const chat = harness(), phone = pairPhone("dev-workflow");
    const id = action("flow_create", { repo: REPO, name: "Returns", definition: flowFromSteps([{ kind: "inbox", title: "Check the receipt" }]) });
    const card = cardsOf(chat, phone).find(one => one.id === id);
    expect(card).toMatchObject({ workflow: true, lines: [], state: "pending", kind: "action" });
    expect(card?.canConfirm).not.toBe(true);
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: id, idempotencyKey: KEY(56) }))).toBe("not_confirmable");
    expect(store.getLeadProposal(id)?.state).toBe("pending");
  });

  test("paired phones cannot spend a review after a limit edit or start the same job twice", async () => {
    const runtime = { store, clock: () => T0, managedRepos: () => [REPO], visible: () => true, evidenceRoot: REPO } as unknown as CompanionReadRuntime;
    const api = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
    const left = await unlockedPhone("dev-left"), right = await unlockedPhone("dev-right");
    const caps = { steps: 4, parallel: 1, items: 1, rounds: 1, runs: 2, spendMicrousd: 1000000, minutes: 30 };
    const draft = { preset: "bug-fix", caps, steps: [{ id: "fix", title: "Repair", kind: "task", agent: "claude", model: "sonnet", prompt: "Fix the rounding." }] };
    const target = { proposal: action("flow_create", { repo: REPO, name: "Returns", definition: { draft, goal: "Correct totals." } }) };
    expect(cardsOf(harness(), left).find(c => c.id === target.proposal)).toMatchObject({ workflow: true, state: "pending",
      workflowDraft: { planning: "dynamic", communication: "isolated", kind: "draft", costRange: { minMicrousd: 0, maxMicrousd: 1000000 } } });
    const ready = async (phone: PairedDevicePrincipal, n: number, workflow: unknown = target) => {
      const { digest, nonce, stamp } = api.workflowPreview(phone, { workflow }) as WorkflowReview;
      const review = { workflow, digest, nonce };
      const { challenge } = await api.approvalChallenge(phone, { ...review, verb: "flow", action: "workflow" }) as { challenge: string };
      return { stamp, apply: async () => api.workflowConfirm(phone, { ...review, challenge, useFreshSession: true, idempotencyKey: KEY(n) }) };
    };
    const stale = await ready(left, 201);
    const edit = await ready(right, 202, { ...target, stamp: stale.stamp, replace: { ...draft, caps: { ...caps, minutes: 45 } } });
    await edit.apply();
    await expect(stale.apply()).rejects.toThrow();
    expect(store.listFlows([REPO])).toHaveLength(0);
    const both = await Promise.all([ready(left, 203), ready(right, 204)]);
    const answers = await Promise.allSettled(both.map(one => one.apply()));
    expect(answers.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(store.flowCards(1, true)).toHaveLength(1);
    expect(await api.flowCardRead(left, { flow: 1, card: 1 })).toMatchObject({ workflow: { entry: 1, state: "active", caps: { minutes: 45 }, paused: false } });
    const work = createCompanionWork({ runtime });
    const read = (phone: PairedDevicePrincipal) => api.flowCardRead(phone, { flow: 1, card: 1, steps: true }) as LiveSteps;
    const task = advanceFlows(store, REPO, T0).filed[0]!;
    const run = building(task), shown = read(left);
    expect(shown.steps[0]).toMatchObject({ state: "running", actions: [{ method: "task.stop", tier: "none", task, run }] });
    const step = { flow: 1, card: 1, step: "fix", entry: 1, version: shown.version };
    const stop = (phone: PairedDevicePrincipal, key: number, id = task) =>
      work.call(phone, "task.stop", { task: id, run, step, idempotencyKey: KEY(key) });
    await expect(stop(left, 205, "t-1")).rejects.toMatchObject({ code: "stale_task" });
    const locked = pairPhone("locked");
    const stopped = await Promise.allSettled([stop(locked, 206), stop(right, 207)]);
    expect(stopped.map(s => s.status)).toEqual(["fulfilled", "rejected"]);
    expect(read(right).steps[0]).toMatchObject({ state: "stopped", actions: [] });
  });

  test("New task uses the paired Lead queue, preserving choices, origin and one receipt", async () => {
    const runtime = { store, clock: () => T0, managedRepos: () => [REPO], visible: () => true, evidenceRoot: REPO } as unknown as CompanionReadRuntime;
    const chat = harness(), work = createCompanionWork({ runtime, sendWorkflow: chat.sendWorkflow }), phone = pairPhone("setup");
    const project = canvasProjectId(REPO, canvasIdKey(store));
    const setup = { planning: "dynamic", communication: "isolated" };
    const params = { ...setup, project, title: "Repair rounding", planFirst: false, idempotencyKey: KEY(220) };
    const send = (changes = {}) => work.call(phone, "task.create", { ...params, ...changes });
    await expect(send({ planning: "other" })).rejects.toMatchObject({ code: "invalid_params" });
    expect(await send({ communication: "crew", idempotencyKey: KEY(221) })).toMatchObject({ queued: true, setup: { planning: "dynamic", communication: "crew" } });
    const sent = await send() as { message: number };
    expect(sent).toMatchObject({ setup, queued: true });
    expect(new PersonalQueue(store).get(sent.message)?.context).toEqual({ setup, project: REPO });
    expect(await send()).toMatchObject({ message: sent.message, replayed: true });
    await expect(send({ planning: "preset" })).rejects.toMatchObject({ code: "idempotency_key_conflict" });
  });

  test("a project's default sends a new task to the Lead with its crew chat, but files it plainly for an app too old to read that answer", async () => {
    store.recordInstallationFact(setupKey("alex", REPO), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "crew" } } }), T0);
    const runtime = { store, clock: () => T0, managedRepos: () => [REPO], visible: () => true, evidenceRoot: REPO } as unknown as CompanionReadRuntime;
    const chat = harness(), work = createCompanionWork({ runtime, sendWorkflow: chat.sendWorkflow }), phone = pairPhone("default");
    const project = canvasProjectId(REPO, canvasIdKey(store));
    const send = (key: number, queued: boolean) => work.call(phone, "task.create", { project, title: "Repair rounding", planFirst: false, idempotencyKey: KEY(key) }, { queued });
    const sent = await send(240, true) as { message: number };
    expect(sent).toMatchObject({ queued: true, setup: { planning: "dynamic", planningBy: "project", communication: "crew", communicationBy: "project" } });
    expect(new PersonalQueue(store).get(sent.message)?.context).toMatchObject({ setup: { planning: "dynamic", communication: "crew" } });
    const queue = () => store.handle.prepare("SELECT COUNT(*) AS n FROM lead_queue").get()!["n"], before = queue();
    // 0.9.264 and earlier need both of these to call the task filed.
    expect(await send(241, false)).toMatchObject({ task: expect.stringMatching(/\S/), planning: false, replayed: false });
    expect(queue()).toBe(before);
  });

  test("a project's default never turns a question into a workflow request; a choice on the message does", async () => {
    store.recordInstallationFact(setupKey("alex", REPO), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), T0);
    const chat = harness(), phone = pairPhone("question"), project = canvasProjectId(REPO, canvasIdKey(store));
    const say = async (key: number, more = {}) => {
      const sent = await chat.chatSend(phone, { thread: { kind: "project", project }, text: "How is the build going?", idempotencyKey: KEY(key), ...more }) as { message: number };
      return new PersonalQueue(store).get(sent.message)?.context;
    };
    expect(await say(230)).toEqual({ project: REPO });
    expect(await say(231, { planning: "dynamic" })).toMatchObject({ project: REPO, setup: { planning: "dynamic" } });
  });

  test("turning a running job's crew chat on or off from an iPhone asks for a fresh passkey for release work, on its page and in a draft, and off asks nothing otherwise", async () => {
    const runtime = { store, clock: () => T0, managedRepos: () => [REPO], visible: () => true, evidenceRoot: REPO } as unknown as CompanionReadRuntime;
    const api = createCompanionActions({ runtime, workspaceLabel: () => "Shop" }), phone = await unlockedPhone("dev-switch");
    const caps = { steps: 5, parallel: 1, items: 1, rounds: 1, runs: 3, spendMicrousd: 1000000, minutes: 30 };
    const steps = ["Repair", "Check"].map(title => ({ id: title.toLowerCase(), title, kind: "task", agent: "claude", model: "sonnet", prompt: title + " the rounding.", crew: { read: 5, post: true } }));
    const definition = { draft: { preset: "bug-fix", caps, steps }, goal: "Correct totals." };
    const switching = (enabled: boolean, revision: number) => ({ chat: { card: 1, enabled, revision } });
    const confirm = async (workflow: unknown, n: number, free = false) => {
      const { digest, nonce } = api.workflowPreview(phone, { workflow }) as WorkflowReview, review = { workflow, digest, nonce };
      if (free) return { act: async () => api.workflowConfirm(phone, { ...review, idempotencyKey: KEY(n) }) };
      const { challenge, sessionEligible } = await api.approvalChallenge(phone, { ...review, verb: "flow", action: "workflow" }) as { challenge: string; sessionEligible?: boolean };
      return { sessionEligible, act: async () => api.workflowConfirm(phone, { ...review, challenge, useFreshSession: true, idempotencyKey: KEY(n) }) };
    };
    const crew = new Crew(store), state = () => [crew.boardOf({ card: 1 }), store.getFlowCard(1)!.outputs["__chatRevision"]];
    const codeFrom = async (act: () => Promise<unknown>) => act().then(() => "ok", (error: { code?: string; message: string }) => error.code ?? error.message);
    await (await confirm({ proposal: action("flow_create", { repo: REPO, name: "Returns", definition }) }, 240)).act();
    expect(state()).toEqual([1, undefined]);
    // Without a passkey only this one change goes through, and only as the switch it is.
    await (await confirm(switching(false, 0), 241, true)).act();
    expect(state()).toEqual([null, "1"]);
    expect(await codeFrom((await confirm(switching(true, 1), 242, true)).act)).toBe("passkey_step_up_required");
    const [task] = advanceFlows(store, REPO, T0).filed;
    anchorRelease(store, REPO, task!, T0);
    const draft = action("flow_create", { repo: REPO, name: "Returns", definition: { ...definition, reason: "Both edit the totals.", chatUpdate: { ...switching(true, 1).chat, estimateMicrousd: null } } });
    for (const [n, workflow] of [switching(true, 1), { proposal: draft }].entries()) {
      const asked = await confirm(workflow, 243 + n);
      expect(asked.sessionEligible).not.toBe(true);
      expect(await codeFrom(asked.act)).toBe("passkey_step_up_required");
      expect(state()).toEqual([null, "1"]);
    }
    store.handle.prepare("DELETE FROM release_authority").run();
    const ordinary = await confirm({ proposal: draft }, 245);
    expect(ordinary.sessionEligible).toBe(true);
    await ordinary.act();
    expect(state()).toEqual([1, "2"]);
    expect(crew.boardOf({ lane: task! })).toBe(1);
    // Off is just as strict once release work or a protected project is involved.
    const off = switching(false, 2), stays = async (n: number) => {
      const asked = await confirm(off, n);
      expect(asked.sessionEligible).not.toBe(true);
      expect([await codeFrom(asked.act), await codeFrom((await confirm(off, n + 1, true)).act)]).toEqual(["passkey_step_up_required", "passkey_step_up_required"]);
      expect(state()).toEqual([1, "2"]);
    };
    anchorRelease(store, REPO, task!, T0);
    await stays(246);
    store.handle.prepare("DELETE FROM release_authority").run();
    store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
    await stays(248);
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: [] }, "alex", T0);
    await (await confirm(off, 250, true)).act();
    expect(state()).toEqual([null, "3"]);
  });

  test("two phones deciding one gate and retrying one failed build can advance each only once", async () => {
    const runtime = { store, clock: () => T0, managedRepos: () => [REPO], visible: () => true, evidenceRoot: REPO } as unknown as CompanionReadRuntime;
    const api = createCompanionActions({ runtime, workspaceLabel: () => "Shop" }), work = createCompanionWork({ runtime });
    const left = await unlockedPhone("gate-left"), right = await unlockedPhone("gate-right");
    const caps = { steps: 5, parallel: 1, items: 1, rounds: 1, runs: 3, spendMicrousd: 1000000, minutes: 30 };
    const draft = { preset: "bug-fix", caps, steps: [{ id: "review", kind: "approval", title: "Begin repairs?" },
      { id: "fix", title: "Repair", kind: "task", agent: "claude", model: "sonnet", prompt: "Fix the rounding." }] };
    const workflow = { proposal: action("flow_create", { repo: REPO, name: "Returns", definition: { draft, goal: "Correct totals." } }) };
    const { digest, nonce } = api.workflowPreview(left, { workflow }) as WorkflowReview;
    const review = { workflow, digest, nonce };
    const { challenge } = await api.approvalChallenge(left, { ...review, verb: "flow", action: "workflow" }) as { challenge: string };
    await api.workflowConfirm(left, { ...review, challenge, useFreshSession: true, idempotencyKey: KEY(221) });
    advanceFlows(store, REPO, T0);
    const target = { flow: 1, card: 1 };
    const read = () => api.flowCardRead(left, { ...target, steps: true }) as LiveSteps;
    const step = { ...target, step: "review", entry: 1, version: read().version };
    const gate = { ...target, step, decision: "approve", digest: (api.flowCardRead(left, target) as { digest: string }).digest };
    const tap = async (p: PairedDevicePrincipal, n: number) => {
      const { challenge } = await api.approvalChallenge(p, { ...gate, verb: "flow", action: "decide" }) as { challenge: string };
      return () => api.flowCardDecide(p, { ...gate, challenge, useFreshSession: true, idempotencyKey: KEY(n) });
    };
    const taps = await Promise.all([tap(left, 222), tap(right, 223)]);
    const results = await Promise.allSettled(taps.map(t => t()));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const task = advanceFlows(store, REPO, T0).filed[0]!, run = building(task);
    store.finishRun(run, { outcome: "failed", reason: "test timeout", now: T0 });
    store.setTaskState(task, "failed", T0);
    store.handle.prepare("UPDATE claim SET released_at=? WHERE lease_id='lease-1'").run(T0.toISOString());
    advanceFlows(store, REPO, T0);
    const failed = read();
    expect(failed.replan).toBe("Replan dynamic workflow #1");
    expect(failed.steps[1]?.actions).toMatchObject([{ method: "task.requeue", tier: "session", run }]);
    const retry = (p: PairedDevicePrincipal, n: number) => work.call(p, "task.requeue", {
      task, run, digest: store.getScope(task)!.digest, idempotencyKey: KEY(n), step: { ...target, step: "fix", entry: 2, version: failed.version } });
    await expect(retry(pairPhone("gate-locked"), 224)).rejects.toThrow();
    const retried = await Promise.allSettled([retry(left, 225), retry(right, 226)]);
    expect(retried.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(read().steps[1]).toMatchObject({ state: "waiting", actions: [] });
    expect(read().replan).toBeUndefined();
  });

  test("a workflow stays visible while the Lead replies and becomes read-only in history", () => {
    const chat = harness(), phone = pairPhone("dev-waiting");
    const id = action("flow_create", { repo: REPO, name: "Returns", definition: flowFromSteps([{ kind: "inbox", title: "Check the receipt" }]) });
    const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread, credentialKey: "cards", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, T0);
    if (!started.ok) throw Error("start");
    expect.soft(cardsOf(chat, phone).find(one => one.id === id)).toMatchObject({ workflow: true });
    store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0 }, T0);
    store.handle.prepare("UPDATE lead_thread SET closed_at=? WHERE id=?").run(T0.toISOString(), thread);
    const past = chat.chatRead(phone, { thread: { kind: "past", id: thread } }) as { messages: { cards: Shown[] }[] };
    const old = past.messages.flatMap(m => m.cards).find(one => one.id === id);
    expect(old).toMatchObject({ note: expect.stringMatching(/read.only/i) });
    expect(old).not.toHaveProperty("workflow");
  });

  test("an unchanged card survives a new project, but cannot act after its target leaves", async () => {
    const repos = ["/repo/new", REPO], chat = harness(repos), phone = await unlockedPhone();
    const archive = action("task_archive", { task: "t-1", reason: "Internal totals" });
    const cancel = action("task_cancel", { task: "t-1" });
    const receipt = card("unhold", { task: "t-1", holdId: 1 });
    expect(store.casLeadProposal(receipt, "pending", "confirmed", who.name, { said: "Released internal hold" }, T0)).toBe(true);
    const workflow = action("flow_create", { repo: REPO, name: "Returns", definition: flowFromSteps([{ kind: "inbox", title: "Check receipt" }]) });
    // Neither names a task that exists yet, or acts on one: a proposed task, and buttons that only open a page.
    const proposed = card("task", { repo: REPO, repoId: "r1", title: "Internal totals", goal: "Internal totals", not: null, touches: [], acceptance: [], planning: "skip", report: false });
    const button = card("control", { control: "task", task: "t-1", taskTitle: "Internal totals" });
    const tools = card("control", { control: "tools", task: "", taskTitle: "", project: REPO });
    const ids = [archive, cancel, receipt, workflow, proposed, button, tools];
    const selected = () => cardsOf(chat, phone).filter(one => ids.includes(one.id));
    expect(selected().map(one => one.id)).toEqual(ids);
    repos.pop();
    const hidden = selected();
    expect(hidden.map(one => one.id)).toEqual(ids);
    for (const row of hidden) {
      expect.soft(row).toEqual({ id: row.id, kind: store.getLeadProposal(row.id)!.kind, state: "expired",
        label: "Task unavailable", lines: [], task: null, said: null, note: null });
    }
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: archive, idempotencyKey: KEY(8) }))).toBe("refused");
    expect(store.getLeadProposal(archive)?.state).not.toBe("confirmed");
    repos.push(REPO);
    const next = action("task_archive", { task: "t-1" });
    expect(chat.chatCardConfirm(phone, { card: next, idempotencyKey: KEY(9) })).toMatchObject({ ok: true });
  });

  test("a tap card confirms as this iPhone's own tap; a replay is the same answer; the key can't be reused for another card", async () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const run = building();
    const stop = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    const first = chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(1) });
    expect(first).toMatchObject({ ok: true, state: "confirmed", said: expect.stringContaining("Stop requested"), replayed: false });
    expect(store.stopOf(run)).toMatchObject({ requestedVia: "phone" });
    expect(chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(1) })).toEqual({ ...(first as object), replayed: true });
    const other = action("task_archive", { task: "t-1" });
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: other, idempotencyKey: KEY(1) }))).toBe("idempotency_key_conflict");
    expect(cardsOf(chat, phone).find(one => one.id === stop)).toMatchObject({ state: "confirmed" });
  });

  test.each([["person", { person: true }], ["confirm", { confirm: true }], ["typedStart", { typedStart: { provider: "telegram", event: "e" } }], ["via", { via: "web" }]] as const)(
    "a confirm carrying %s is refused before anything is read or written", (_label, extra) => {
      const chat = harness(), phone = pairPhone("dev-a");
      const run = building();
      const stop = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
      const before = ledgerCount();
      expect(codeOf(() => chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(2), ...extra }))).toBe("invalid_params");
      expect(store.stopOf(run)).toBeNull();
      expect(store.getLeadProposal(stop)?.state).toBe("pending");
      expect(ledgerCount()).toBe(before);
    });

  test("resume by tap is refused in both shapes (its road is task.resume): the stop holds, the card stays pending, no proof", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const run = stopped();
    const before = ledgerCount();
    for (const [n, id] of [card("task_action", { task: "t-1", operation: "resume", run, stamp: chatTaskStamp(store, who, "t-1") }), action("task_resume", { task: "t-1", run })].entries()) {
      expect(codeOf(() => chat.chatCardConfirm(phone, { card: id, idempotencyKey: KEY(10 + n) }))).toBe("needs_passkey");
      expect(store.getLeadProposal(id)?.state).toBe("pending");
    }
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    expect(ledgerCount()).toBe(before);
  });

  test.each([
    ["one very long line of files", { touches: Array.from({ length: 80 }, (_, n) => `src/a/long/folder/name/number-${n}.ts`) }],
    ["a long goal", { goal: "Keep every cent in the totals. ".repeat(90) }],
  ])("a plan with %s is never approved from the card unread: it opens its task on the phone", (_why, long) => {
    const phone = pairPhone("dev-a"), chat = harness();
    propose(store, { taskId: "t-1", goal: "Keep cents.", now: T0, ...long } as Parameters<typeof propose>[1]);
    const approval = action("scope_approve", { task: "t-1" });
    const shown = cardsOf(chat, phone).find(one => one.id === approval) as Shown & { truncated?: true };
    expect(shown.act).toBeUndefined();
    expect(shown.canConfirm).toBeUndefined();
    expect(shown.display).toBeUndefined();
    // Not "open on your Mac": the card names its task, which opens here with every term and its own Approve.
    expect(shown.truncated).toBeUndefined();
    expect(shown).toMatchObject({ task: "t-1", note: "Open the task to read the whole plan and approve it." });
  });

  test("a one-tap card whose full words don't fit offers no tap: its short lines don't name every file", () => {
    const phone = pairPhone("dev-a"), chat = harness();
    const ownsPaths = Array.from({ length: 80 }, (_, n) => `src/a/long/folder/name/number-${n}.ts`);
    const terms = { title: "Compare totals", goal: "Include refunds", repo: REPO };
    const fits = card("task", { ...terms, handoffIntent: { boundaries: { ownsPaths: ownsPaths.slice(0, 2) } } });
    const long = card("task", { ...terms, handoffIntent: { boundaries: { ownsPaths } } });
    const shown = new Map(cardsOf(chat, phone).map(one => [one.id, one as Shown & { truncated?: true }] as const));
    expect(shown.get(fits)).toMatchObject({ canConfirm: true });
    expect(shown.get(fits)?.display?.lines.join(" ")).toContain("number-1.ts");
    expect(shown.get(long)).toMatchObject({ truncated: true });
    expect(shown.get(long)?.canConfirm).toBeUndefined();
  });

  test("an approval card settles only on the exact proof: not before, not for another digest, then done everywhere", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    propose(store, { taskId: "t-1", goal: "Tidy the footer.", now: T0 });
    const digest = store.getScope("t-1")!.digest;
    const approval = action("scope_approve", { task: "t-1" });
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: approval, idempotencyKey: KEY(20) }))).toBe("needs_passkey");
    expect(store.getScope("t-1")?.approvedDigest ?? null).toBeNull();
    // A proof for some other digest of the same task (an earlier plan) settles nothing.
    store.recordAction({ at: T0.toISOString(), actor: "alex", repo: REPO, taskId: "t-1", runId: null, action: APPROVAL_PROOF, outcome: "passkey", source: "work", detail: JSON.stringify({ v: 1, at: T0.toISOString(), digest: "f".repeat(64) }) });
    expect(provedCardOf(store, { kind: "approve", task: "t-1", digest })).toBeNull();
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: approval, idempotencyKey: KEY(21) }))).toBe("needs_passkey");
    // The person approves exactly this plan (on the passkey verb, or anywhere): the card reads done, and its settle sticks.
    expect(approve(store, "t-1", "alex", T0, digest, token).ok).toBe(true);
    expect(cardsOf(chat, phone).find(one => one.id === approval)).toMatchObject({ state: "confirmed", said: "Approved." });
    expect(chat.chatCardConfirm(phone, { card: approval, idempotencyKey: KEY(22) })).toMatchObject({ ok: true, state: "confirmed", said: "Approved." });
    expect(store.getLeadProposal(approval)?.outcome).toMatchObject({ via: "phone", proved: "passkey" });
  });

  test("dismiss is the console's own: pending → dismissed, once", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const archive = action("task_archive", { task: "t-1" });
    expect(chat.chatCardDismiss(phone, { card: archive, idempotencyKey: KEY(30) })).toMatchObject({ dismissed: true });
    expect(codeOf(() => chat.chatCardDismiss(phone, { card: archive, idempotencyKey: KEY(31) }))).toBe("already_acted");
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: archive, idempotencyKey: KEY(32) }))).toBe("already_acted");
    expect(store.getLeadProposal(archive)?.state).toBe("dismissed");
  });

  test("a removed iPhone, a viewer, or a card outside the phone's conversation: refused, nothing written", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const run = building();
    const stop = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: 999_999, idempotencyKey: KEY(40) }))).toBe("not_found");
    if (!addApprover(store, "sam", T0, { name: "alex", token }).ok) throw Error("sam");
    store.setAccountProjects("sam", [REPO], "alex", T0);
    const sam = pairPhone("dev-s", "sam");
    expect(codeOf(() => chat.chatCardConfirm(sam, { card: stop, idempotencyKey: KEY(41) }))).toBe("not_found");
    revokePairedDeviceRecord(store.handle, "dev-a", T0);
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(42) }))).toBe("standing_revoked");
    expect(codeOf(() => chat.chatCardDismiss(phone, { card: stop, idempotencyKey: KEY(43) }))).toBe("standing_revoked");
    expect(store.stopOf(run)).toBeNull();
    expect(store.getLeadProposal(stop)?.state).toBe("pending");
  });

  test("solo install: the owner's live iPhone taps a Stop card through the whole road", async () => {
    declareNewInstallSolo(store, "alex", T0);
    const chat = harness(), phone = await unlockedPhone();
    const run = building();
    const stop = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(50) })).toMatchObject({ ok: true, state: "confirmed" });
    expect(store.stopOf(run)?.requestedVia).toBe("phone");
  });

  test("receipts are atomic and lasting: a refused confirm leaves none; a confirmed one replays its answer days later", async () => {
    const chat = harness(), phone = await unlockedPhone();
    const run = building();
    const unhold = card("unhold", { task: "t-1", holdId: 1 });
    expect(codeOf(() => chat.chatCardConfirm(phone, { card: unhold, idempotencyKey: KEY(60) }))).toBe("not_confirmable");
    expect(store.handle.prepare("SELECT count(*) AS n FROM device_idempotency WHERE idempotency_key = ?").get(KEY(60))?.["n"]).toBe(0);
    const stop = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    const first = chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(61) }) as Record<string, unknown>;
    pruneDeviceIdempotency(store.handle, new Date(T0.getTime() + 3 * 24 * 3_600_000));
    expect(chat.chatCardConfirm(phone, { card: stop, idempotencyKey: KEY(61) })).toEqual({ ...first, replayed: true });
  });

  test("dismiss is rate-limited per iPhone like any other act", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const ids = Array.from({ length: 8 }, () => action("task_archive", { task: "t-1" }));
    const codes = ids.map((id, n) => codeOf(() => chat.chatCardDismiss(phone, { card: id, idempotencyKey: KEY(70 + n) })));
    expect(codes).toContain("rate_limited");
  });

  test("a stopped attempt's card reads as task.resume with its exact attempt", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    const run = stopped();
    const id = card("task_action", { task: "t-1", operation: "resume", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(cardsOf(chat, phone).find(one => one.id === id)).toMatchObject({ act: { kind: "resume", task: "t-1", runId: run } });
    expect(cardsOf(chat, phone).find(one => one.id === id)?.canConfirm).toBeUndefined();
  });

  test("an approval card for a plan rewritten since reads as superseded, never Approved, and doesn't settle (Codex final #5)", () => {
    const chat = harness(), phone = pairPhone("dev-a");
    propose(store, { taskId: "t-1", goal: "Tidy the footer.", now: T0 });
    const digestA = store.getScope("t-1")!.digest;
    const card = action("scope_approve", { task: "t-1" });
    const { opening } = chat.chatRead(phone, { thread: { kind: "lead" } }) as { opening: string };
    expect(recordThreadOpening(store, who, "lead:" + thread, opening, T0, {}, () => true, () => true)?.changed).toBe(true);
    expect(store.getScope("t-1")!.approvedAt).toBeNull();
    expect(store.getLeadProposal(card)?.state).toBe("pending");
    expect(approve(store, "t-1", "alex", T0, digestA, token).ok).toBe(true);
    propose(store, { taskId: "t-1", goal: "Tidy the footer and the header.", now: T0 });
    expect(store.getScope("t-1")!.digest).not.toBe(digestA);
    expect(cardsOf(chat, phone).find(one => one.id === card)).toMatchObject({ state: "expired", said: null, note: "Superseded — the plan changed." });
    expect(codeOf(() => chat.chatCardConfirm(phone, { card, idempotencyKey: KEY(80) }))).not.toBe("ok");
    expect(store.getLeadProposal(card)?.state).toBe("pending");
  });
});

