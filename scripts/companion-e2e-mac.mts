/**
 * A seeded Mac for the iPhone/iPad app's UI journeys (ios/ToolrollCompanionUITests). Unlike `toolroll demo`, whose
 * database refuses every act ("The demo authorizes nothing."), this is an ordinary (non-demo) workspace, so the phone's
 * Wave 2 acts, live cards and passkey verbs run their real Mac paths. Nothing here calls a model, starts an agent or
 * reaches outside: the lead is a scripted stub, no builder is registered that could pick up work.
 *
 * It runs only inside an isolated world (scripts/isolated-env.mjs; ios/scripts/run-ui-journeys.sh starts it through
 * scripts/companion-e2e-macs.mjs) and only in a folder it makes itself: --dir must not exist yet, its parent must be
 * that world's own root (where HOME is) under the temp area, with no symlink on the way, and the environment must pass
 * assertIsolated (HOME, XDG folders and PATH inside the world). Anything else is refused before any write or any import
 * that could touch a database (exit 2).
 *
 * Usage (inside a world): node --import tsx scripts/companion-e2e-mac.mts --dir <world>/<new folder> --port <port>
 *   [--label <Mac name>]   with TOOLROLL_PHONE_PORT and TOOLROLL_RELAY_URL=off.
 * Prints one JSON line: { url, name, password, tasks } once it listens (also <dir>/mac.json); SIGTERM / SIGINT stop it.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
// @ts-expect-error plain ESM script without declarations
import { assertIsolated } from "./isolated-env.mjs";

function refuse(why: string): never {
  process.stderr.write(`refused: ${why}\n`);
  process.exit(2);
}
const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) refuse(`usage: companion-e2e-mac.mts --dir <new folder> --port <port> (missing ${name})`);
  return value;
};
const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const realOrNull = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

const dir = arg("--dir");
const port = Number(arg("--port"));
if (!Number.isInteger(port) || port < 0 || port > 65_535 || port === 4180) refuse(`--port ${port} isn't a port this fixture may use`);
if (!isAbsolute(dir)) refuse(`--dir ${dir} isn't an absolute path`);
// A destination that exists in any form (a folder, a file, a symlink) is refused: this run makes its own.
try { lstatSync(dir); refuse(`${dir} already exists; the fixture only runs in a folder it makes`); } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") refuse(`${dir} can't be checked (${(error as NodeJS.ErrnoException).code})`);
}
const root = dirname(dir);
const rootStat = (() => { try { return lstatSync(root); } catch { return null; } })();
if (rootStat === null || !rootStat.isDirectory() || rootStat.isSymbolicLink() || realOrNull(root) !== root) refuse(`${root} isn't a real folder (no symlinks on the way)`);
const temps = ["/tmp", "/var/folders", os.tmpdir()].map(realOrNull).filter((one): one is string => one !== null);
if (!temps.some(base => inside(root, base) && root !== base)) refuse(`${root} isn't under the temp area`);
const home = realOrNull(process.env["HOME"] ?? "");
const account = realOrNull(os.userInfo().homedir);
if (home === null || !inside(home, root) || home === account) refuse(`HOME (${process.env["HOME"] ?? "unset"}) isn't inside ${root}, the world this fixture runs in`);
// The person's home is the account's (this process's HOME is the world's own, checked above).
try { assertIsolated(process.env, { root, homes: account === null ? [] : [account] }); } catch (error) { refuse(`the environment isn't an isolated world: ${(error as Error).message}`); }
// Made here, now, by this process (fails if anything appeared meanwhile).
try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { refuse(`${dir} couldn't be made fresh (${(error as NodeJS.ErrnoException).code})`); }

// The name the phone shows for this Mac (normally the host name): a fixed one, so screenshots never carry a real
// machine's name and two fixture Macs can be told apart.
const label = process.argv.includes("--label") ? arg("--label") : "E2E Mac";
os.hostname = () => label;
syncBuiltinESMExports();

const { execFileSync } = await import("node:child_process");
const { randomBytes } = await import("node:crypto");
const { writeFileSync } = await import("node:fs");
const { acquire, finalize, release } = await import("../src/claim.js");
const { prepareSharedAction } = await import("../src/chat-actions.js");
type ChatAction = import("../src/chat-actions.js").ChatAction;
const { chatTaskStamp } = await import("../src/chat-task-actions.js");
const { verifyApproverStanding } = await import("../src/principal.js");
type VerifiedApprover = import("../src/principal.js").VerifiedApprover;
const { fileTaskProposal } = await import("../src/proposal.js");
const { register } = await import("../src/runner.js");
const { addApprover, approve, propose } = await import("../src/scope.js");
const { createDecisionServer } = await import("../src/serve.js");
const { openStore } = await import("../src/store.js");
type Store = import("../src/store.js").Store;
type LeadProposal = import("../src/store.js").LeadProposal;
const { requestTaskStop } = await import("../src/task-control.js");

mkdirSync(join(dir, "app"));
mkdirSync(join(dir, "evidence"));
const repo = realpathSync(join(dir, "app"));
execFileSync("git", ["init", "-q", repo]);
const evidenceRoot = join(dir, "evidence");

const now = new Date();
const ago = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
const store: Store = openStore(join(dir, "orders.db"));
const name = "alex";
const password = `e2e-${randomBytes(9).toString("base64url")}`;
const added = addApprover(store, name, ago(600), undefined, undefined, {}, password);
if (!added.ok) throw new Error(`approver: ${added.reason}`);
for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "e2e", ago(600));
store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, name, ago(600));

/** A task with an approved plan and a live build attempt (its lease lasts a day, so nothing sweeps it mid-journey). */
function building(id: string, title: string, minutes: number): { ref: number; run: number; digest: string; lease: string } {
  const filed = fileTaskProposal(store, { id, title, repo, filedVia: "cli", planning: "skip" }, ago(minutes + 5));
  if (!filed.ok) throw new Error(`${id}: ${filed.reason}`);
  propose(store, { taskId: id, goal: title, touches: ["src/"], acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["manual-review"] }], now: ago(minutes + 4) });
  const scope = store.getScope(id)!;
  const approved = approve(store, id, name, ago(minutes + 3), scope.digest, password);
  if (!approved.ok) throw new Error(`${id}: ${approved.reason}`);
  const ref = store.lookupRef(id)!.id;
  const claim = acquire(store, ref, "e2e-builder", { token: builderToken, now: ago(minutes), ttlMs: 24 * 3_600_000 });
  if (!claim.ok) throw new Error(`${id}: ${claim.reason}`);
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error(`${id}: route`);
  const run = store.startRun({ taskRef: ref, leaseId: claim.claim.leaseId, runner: "e2e-builder", branch: `toolroll/${id}`, worktree: join(dir, "worktrees", id), route: route.stamp, now: ago(minutes) });
  store.stampRun(run, { scopeDigest: scope.digest });
  return { ref, run, digest: scope.digest, lease: claim.claim.leaseId };
}
// The builder exists only so claims are honest; it never connects, so nothing it "holds" ever runs.
const builderToken = register(store, { name: "e2e-builder", host: "e2e", capacity: 8, repos: [repo], now: ago(600), newToken: () => "e2e-builder-token" }).token;

// 1. A question whose choices can all be undone.
const reversible = building("pick-retry-policy", "Choose the webhook retry policy", 50);
store.saveDecision({ run: reversible.run, urgency: "blocking", recap: "Retries hammer failing endpoints forever.", question: "How should webhook retries back off?", recommendation: "exp",
  options: [
    { id: "exp", label: "Exponential, cap 1h", consequence: "Partners see at most ~30 attempts a day.", reversible: true },
    { id: "fixed", label: "Fixed 5-minute retries", consequence: "Brief outages on their side can drop events.", reversible: true },
  ] }, ago(40));
// 2. A question with a choice that can't be undone.
const irreversible = building("drop-legacy-table", "Retire the legacy sessions table", 48);
store.saveDecision({ run: irreversible.run, urgency: "blocking", recap: "The legacy table is unused since v4.", question: "Drop the legacy sessions table?", recommendation: "keep",
  options: [
    { id: "drop", label: "Drop it now", consequence: "Frees 2 GB. Can't be undone.", reversible: false },
    { id: "keep", label: "Keep it for now", consequence: "Takes disk space.", reversible: true },
  ] }, ago(39));
// 3. A hold to release.
fileTaskProposal(store, { id: "migrate-billing", title: "Migrate billing exports to the new vendor", repo, filedVia: "cli", planning: "skip" }, ago(300));
store.hold(store.lookupRef("migrate-billing")!.id, "waiting on the vendor sandbox account", null, ago(200));
// 4. A failed build to retry (Retry pins its build and plan).
const failed = building("fix-flaky-refund", "Fix the flaky refund test", 120);
store.finishRun(failed.run, { outcome: "failed", reason: "test timeout", now: ago(100) });
store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = ?").run("fix-flaky-refund");
release(store, failed.lease, ago(100));
// 5. A plan that didn't pass its checks (Plan again binds to its incident).
store.createTask({ id: "plan-invoices-v2", title: "Plan the invoices v2 page" }, ago(90));
const planRef = store.refFor("built-in", "plan-invoices-v2", "ours").id;
store.placeTask(planRef, repo);
if (!store.requestPlan(planRef, ago(90)).ok) throw new Error("plan");
const planner = acquire(store, planRef, "e2e-builder", { token: builderToken, now: ago(80), ttlMs: 3_600_000 });
if (!planner.ok) throw new Error("planner claim");
const plannerRoute = store.routeAuthorityFor(planRef, "planner") ?? store.routeAuthorityFor(planRef, "planner", { provider: "claude", model: null });
if (plannerRoute === null || !plannerRoute.ok) throw new Error("planner route");
const planRun = store.startRun({ taskRef: planRef, leaseId: planner.claim.leaseId, runner: "e2e-builder", role: "planner", branch: "toolroll/plan-invoices-v2", worktree: join(dir, "worktrees", "plan"), route: plannerRoute.stamp, now: ago(80) });
release(store, planner.claim.leaseId, ago(75));
store.finishRun(planRun, { outcome: "failed", reason: "malformed-plan", now: ago(75) } as never);
const incident = store.createIncident({ run: planRun, kind: "malformed-plan" }, ago(75));
store.holdOwned({ taskRef: planRef, ownerKind: "incident", ownerId: String(incident), reason: "malformed-plan", until: null }, ago(75));
// 6. A build running now, to steer and stop.
const live = building("harden-webhooks", "Harden webhook delivery against slow consumers", 12);
// 7. A build stopped on request, to resume from its card.
const stopped = building("rotate-api-keys", "Rotate the payment API keys", 30);
if (!requestTaskStop(store, { taskId: "rotate-api-keys", runId: stopped.run, by: name, via: "web" }, ago(20)).ok) throw new Error("stop");
finalize(store, stopped.lease, { kind: "interrupted", runId: stopped.run, taskId: "rotate-api-keys", stopRun: stopped.run, now: ago(20) });
// 8. A plan waiting for approval (its card goes to the passkey verb), and tasks for tap cards.
fileTaskProposal(store, { id: "empty-state-copy", title: "Improve the payouts empty state", repo, filedVia: "cli", planning: "skip" }, ago(60));
propose(store, { taskId: "empty-state-copy", goal: "Say what payouts are and how to send the first one.", touches: ["src/payouts/"], acceptance: [{ id: "c1", statement: "The empty state explains payouts", how: null, evidence: ["manual-review"] }], now: ago(59) });
fileTaskProposal(store, { id: "tidy-footer", title: "Tidy the footer links", repo, filedVia: "cli", planning: "skip" }, ago(70));
const second = building("speed-up-exports", "Speed up CSV exports", 15);

// The lead's cards, in the account's central thread, as a finished lead turn leaves them.
const standing = verifyApproverStanding(store, name, store.accountOf(name)!.generation, [repo]);
if (!standing.ok) throw new Error("standing");
const who: VerifiedApprover = standing.who;
const session = store.mintLeadSession({ approver: name, approverGeneration: who.generation, credentialKey: "e2e", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "e2e" }, ago(10));
const thread = store.openLeadThread(name, who.ceilingDigest, ago(10)).thread.id;
function cards(text: string, drafts: { kind: LeadProposal["kind"]; payload: Record<string, unknown> }[], at: Date): number[] {
  const turn = store.openLeadTurn({ approver: name, session, thread, credentialKey: "e2e", reservedMicrousd: 0, dailyTurns: 200, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, at);
  if (!turn.ok) throw new Error(turn.reason);
  const started = store.startLeadTurn(turn.id, at);
  if (!started.ok) throw new Error("turn");
  const ids = drafts.map(one => store.draftLeadProposal({ thread, turn: turn.id, kind: one.kind, payload: one.payload, ceilingDigest: who.ceilingDigest }, at)!);
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text, activity: "" } }, at);
  return ids;
}
const action = (operation: ChatAction, input: Record<string, unknown>) => ({ kind: "action" as const, payload: { ...prepareSharedAction(store, who, operation, input, undefined, ago(9)) } });
store.appendLeadMessage({ thread, turn: null, role: "operator", text: "What should I look at first?" }, ago(9));
const shown = cards("A few things are ready for you. The footer task is finished with: archive it? Speed up CSV exports is running; I can stop it. The payouts plan needs your approval, and the key rotation was stopped and can resume.", [
  action("task_archive", { task: "tidy-footer" }),
  { kind: "task", payload: { repo, title: "Add a dark mode toggle", goal: "Let people pick dark mode in settings.", planning: "required", acceptance: [{ id: "c1", statement: "The toggle persists", how: null, evidence: ["manual-review"] }] } },
  { kind: "task_action", payload: { task: "speed-up-exports", operation: "stop", run: second.run, stamp: chatTaskStamp(store, who, "speed-up-exports") } },
  action("scope_approve", { task: "empty-state-copy" }),
  action("task_resume", { task: "rotate-api-keys", run: stopped.run }),
], ago(8));

// The scripted lead: a message from the phone gets a pause card for the footer task, then a line of text.
let replies = 0;
const server = createDecisionServer({
  store, evidenceRoot, clock: () => new Date(), repos: [repo], chatEnv: {},
  subscriptionChatRunner: async request => {
    replies++;
    const last = request.history[request.history.length - 1];
    if (last?.role === "tool") {
      return { ok: true, answer: { text: "I've prepared a pause for **Tidy the footer links**. Confirm the card to keep its next attempt from starting.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    }
    return { ok: true, answer: { text: "Let me prepare that.", calls: [{ id: `hold-${replies}`, name: "propose_hold", args: { task: "tidy-footer", reason: "Review the footer copy before the next attempt." } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
  },
});
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  const line = JSON.stringify({ url: `http://127.0.0.1:${bound}`, name, password, tasks: {
    reversible: "pick-retry-policy", irreversible: "drop-legacy-table", held: "migrate-billing", failed: "fix-flaky-refund", planStopped: "plan-invoices-v2",
    live: "harden-webhooks", stopped: "rotate-api-keys", approve: "empty-state-copy", liveRun: live.run, cards: shown,
  } });
  writeFileSync(join(dir, "mac.json"), `${line}\n`, { mode: 0o600 });
  process.stdout.write(`${line}\n`);
});
const stop = (): void => { server.closeAllConnections(); server.close(() => { store.close(); process.exit(0); }); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
void irreversible; void incident;
