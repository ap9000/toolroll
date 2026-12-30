/**
 * A seeded Mac for the iPhone/iPad app's UI journeys (ios/ToolrollCompanionUITests). Unlike `toolroll demo`, whose
 * database refuses every act ("The demo authorizes nothing."), this is an ordinary (non-demo) workspace, so the phone's
 * Wave 2 acts, live cards and passkey verbs run their real Mac paths. Nothing here calls a model, starts an agent or
 * reaches outside: the lead is a scripted stub, no builder is registered that could pick up work.
 *
 * Never run directly: scripts/companion-e2e-mac.mjs (plain JavaScript) checks the world and makes --dir before it loads
 * tsx and this file, and marks this process as checked; without that mark this file refuses (exit 2).
 * Prints one JSON line: { url, name, password, tasks } once it listens (also <dir>/mac.json); SIGTERM / SIGINT stop it.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, unwatchFile, watchFile } from "node:fs";
import { AsyncResource } from "node:async_hooks";
import { syncBuiltinESMExports } from "node:module";
import { channel } from "node:diagnostics_channel";
import { Socket } from "node:net";
import os from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

function refuse(why: string): never {
  process.stderr.write(`refused: ${why}\n`);
  process.exit(2);
}
const checked = (globalThis as { __toolrollE2EMacChecked?: { dir: string } }).__toolrollE2EMacChecked;
if (checked === undefined) refuse("start it with node scripts/companion-e2e-mac.mjs, which checks the world first");
const dir = checked.dir;
const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) refuse(`missing ${name}`);
  return value;
};
const port = Number(arg("--port"));

// The name the phone shows for this Mac (normally the host name): a fixed one, so screenshots never carry a real
// machine's name and two fixture Macs can be told apart.
const label = process.argv.includes("--label") ? arg("--label") : "E2E Mac";
os.hostname = () => label;
syncBuiltinESMExports();

const { execFileSync } = await import("node:child_process");
const { randomBytes } = await import("node:crypto");
const { writeFileSync, appendFileSync, mkdtempSync } = await import("node:fs");
const { acquire, finalize, release } = await import("../src/claim.js");
const { prepareSharedAction } = await import("../src/chat-actions.js");
type ChatAction = import("../src/chat-actions.js").ChatAction;
const { chatTaskStamp } = await import("../src/chat-task-actions.js");
const { verifyApproverStanding } = await import("../src/principal.js");
type VerifiedApprover = import("../src/principal.js").VerifiedApprover;
const { fileTaskProposal } = await import("../src/proposal.js");
const { register } = await import("../src/runner.js");
const { storeEvidence } = await import("../src/evidence.js");
const { sealVerificationReceipt } = await import("../src/verification-evidence.js");
const { saveEvidencePair } = await import("../src/evidence-pair.js");
const { addApprover, approve, propose } = await import("../src/scope.js");
const { createDecisionServer } = await import("../src/serve.js");
const { openStore } = await import("../src/store.js");
const { createRoadmapItem } = await import("../src/roadmap.js");
type Store = import("../src/store.js").Store;
type LeadProposal = import("../src/store.js").LeadProposal;
const { requestTaskStop } = await import("../src/task-control.js");

mkdirSync(join(dir, "app"));
mkdirSync(join(dir, "evidence"));
const repo = realpathSync(join(dir, "app"));
const { checkedEnv } = await import("./e2e-kit.mjs");
const { linkShopTasks } = await import("../ios/scripts/for-you-journey.js");
const { offerRelease } = await import("../ios/scripts/release-journey.js");
const fixtureGit = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
  { cwd: repo, env: checkedEnv(), encoding: "utf8" }).trim();
fixtureGit("init", "-q", "-b", "main");
// This empty repository is made here, before starting the server or accepting any input.
fixtureGit("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-q", "--allow-empty", "-m", "Journey base");
const terminalCommit = fixtureGit("rev-parse", "HEAD");
const evidenceRoot = join(dir, "evidence");

const now = new Date();
const ago = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
const store: Store = openStore(join(dir, "orders.db"));
const name = "alex";
const password = `e2e-${randomBytes(9).toString("base64url")}`;
const added = addApprover(store, name, ago(600), undefined, undefined, {}, password);
if (!added.ok) throw new Error(`approver: ${added.reason}`);
for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "e2e", ago(600));
store.recordProviderBilling("claude", "subscription", ago(600));
const protect = (paths: string[], at: Date) => store.setApprovalRules(repo, { protectedPaths: paths, protectProject: false, notRequester: false }, name, at);
protect(["security/**"], ago(600));
store.setChatConfig({ provider: "codex-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, name, ago(600));

const signedIn = { name, kind: "person" } as const;
/** A task with an approved plan and a live build attempt (its lease lasts a day, so nothing sweeps it mid-journey). */
function building(id: string, title: string, minutes: number, filedBy?: typeof signedIn): { ref: number; run: number; digest: string; lease: string } {
  const filed = fileTaskProposal(store, { id, title, repo, filedVia: "cli", ...(filedBy && { filedBy }), planning: "skip" }, ago(minutes + 5));
  if (!filed.ok) throw new Error(`${id}: ${filed.reason}`);
  propose(store, { taskId: id, goal: title, touches: ["src/"], acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["manual-review"] }], now: ago(minutes + 4) });
  const scope = store.getScope(id)!;
  const approved = approve(store, id, name, ago(minutes + 3), scope.digest, password);
  if (!approved.ok) throw new Error(`${id}: ${approved.reason}`);
  return attempt(id, scope.digest, minutes);
}
/** One more build of an approved task. */
function attempt(id: string, digest: string, minutes: number): { ref: number; run: number; digest: string; lease: string } {
  const ref = store.lookupRef(id)!.id;
  const claim = acquire(store, ref, "e2e-builder", { token: builderToken, now: ago(minutes), ttlMs: 24 * 3_600_000 });
  if (!claim.ok) throw new Error(`${id}: ${claim.reason}`);
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error(`${id}: route`);
  const run = store.startRun({ taskRef: ref, leaseId: claim.claim.leaseId, runner: "e2e-builder", branch: `toolroll/${id}`, worktree: join(dir, "worktrees", id), route: route.stamp, now: ago(minutes) });
  store.stampRun(run, { scopeDigest: digest, ...(terminalCommit && { baseRevision: terminalCommit }) });
  return { ref, run, digest, lease: claim.claim.leaseId };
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
// 9. A finished result to review: two builds that both failed the check, the first saved to compare with, their proof
// screenshots, and a saved diff to comment on.
store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 300_000, approvedBy: name }, ago(600));
const firstTry = building("payout-totals", "Show totals in the payouts list", 45);
/** Finishes a build of it with the same failed check. */
function failsCheck(build: { run: number; digest: string; lease: string }, head: string, minutes: number): void {
  store.stampRun(build.run, { scopeDigest: build.digest, baseRevision: "b".repeat(40) });
  store.recordOutcomeFacts(build.run, { headRevision: head, handoff: "The payouts list shows a total row under the last payout." });
  store.finishRun(build.run, { outcome: "built", committed: true, now: ago(minutes) });
  release(store, build.lease, ago(minutes));
  const log = ["$ npm test", "--- stdout ---", " ✓ src/payouts/list.test.ts (12 tests)", " ✓ src/payouts/format.test.ts (6 tests)", "--- stderr ---",
    " FAIL src/payouts/totals.test.ts > the total rounds half up", "AssertionError: expected '$1,204.04' to be '$1,204.05'", "(exit 1)", ""].join("\n");
  storeEvidence(store, evidenceRoot, build.run, "check-log", "checks.txt", Buffer.from(log), "npm test (exit 1)", ago(minutes), { captureStatus: "ok" });
  sealVerificationReceipt(store, evidenceRoot, build.run, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 1 }, ago(minutes));
}
/** Sample screens of a payouts list (gray blocks for its words): so many rows, and a total under them or not. */
function saveScreens(run: number, minutes: number, screens: Record<string, { rows: number; total: boolean }>): void {
  const png = ({ rows, total }: { rows: number; total: boolean }): Buffer => {
    const chunk = (type: string, data: Buffer): Buffer => {
      const body = Buffer.concat([Buffer.from(type, "ascii"), data]), out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
      return out;
    };
    const width = 390, height = 844, pixels = Buffer.alloc((width + 1) * height, 246);
    for (let y = 0; y < height; y++) pixels[y * (width + 1)] = 0; // no filter
    const block = (x: number, y: number, w: number, h: number, shade: number): void => {
      for (let line = y; line < y + h; line++) pixels.fill(shade, line * (width + 1) + 1 + x, line * (width + 1) + 1 + x + w);
    };
    block(20, 70, 150, 26, 40);
    for (let row = 0; row < rows; row++) {
      const y = 130 + row * 72;
      block(16, y, 358, 60, 255);
      block(30, y + 16, 120 + (row % 3) * 24, 11, 90);
      block(30, y + 35, 78, 8, 180);
      block(290, y + 24, 66, 12, 70);
    }
    if (total) { block(16, 130 + rows * 72, 358, 64, 222); block(30, 155 + rows * 72, 56, 13, 30); block(270, 155 + rows * 72, 86, 13, 30); }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; // 8-bit gray
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
  };
  for (const [file, screen] of Object.entries(screens)) {
    storeEvidence(store, evidenceRoot, run, "screenshot", `${file}.png`, png(screen), `agent-claimed screenshot at evidence/${file}.png (validated png)`, ago(minutes));
  }
}
failsCheck(firstTry, "a".repeat(40), 30);
saveScreens(firstTry.run, 30, { "payouts-after": { rows: 7, total: false } });
const savedFailure = saveEvidencePair(store, evidenceRoot, { taskId: "payout-totals", runId: firstTry.run, by: name }, ago(28));
if (!savedFailure.ok) throw new Error(savedFailure.message);
const reviewed = attempt("payout-totals", firstTry.digest, 25);
{
  failsCheck(reviewed, terminalCommit ?? "a".repeat(40), 10);
  store.setTaskState("payout-totals", "done", ago(10));
  store.saveProofVerdict(reviewed.run, "refuted", ["the repository's approved verification command exited 1"], ago(10), [{ id: "c1", statement: "Tests pass", requiredEvidence: ["manual-review"], state: "fail", detail: [], answered: [], review: null }] as never, "refuted");
  saveScreens(reviewed.run, 10, { "payouts-before": { rows: 8, total: false }, "payouts-after": { rows: 7, total: true }, "payouts-empty": { rows: 0, total: false } });
  const patch = "diff --git a/src/payouts/totals.ts b/src/payouts/totals.ts\n--- a/src/payouts/totals.ts\n+++ b/src/payouts/totals.ts\n@@ -1,3 +1,4 @@\n export function total(payouts) {\n-  return payouts.reduce((sum, one) => sum + one.amount, 0);\n+  const cents = payouts.reduce((sum, one) => sum + Math.round(one.amount * 100), 0);\n+  return cents / 100;\n }\n";
  const rates = JSON.stringify({ rates: Array.from({ length: 6500 }, (_, i) => 100 + i), currency: "Canadian dollars" });
  const ratesPatch = "diff --git a/src/payouts/rates.json b/src/payouts/rates.json\n--- /dev/null\n+++ b/src/payouts/rates.json\n@@ -0,0 +1 @@\n+" + rates + "\n";
  storeEvidence(store, evidenceRoot, reviewed.run, "terminal-diff", "diff.patch", Buffer.from(patch + ratesPatch), "git diff (exit 0)", ago(10), { captureStatus: "ok" });
}
// 10. Swipe to decide journey items: routine plan (approve), send-back plan (note), protected plan (passkey gate),
// and Roadmap Inbox items (normal + security finding).
fileTaskProposal(store, { id: "swipe-approve-plan", title: "Add compact badge to status bar", repo, filedVia: "cli", planning: "skip" }, ago(5));
propose(store, { taskId: "swipe-approve-plan", goal: "Show a compact waiting count beside Work.", touches: ["src/ui/badge.ts"], acceptance: [{ id: "c1", statement: "Badge renders cleanly", how: null, evidence: ["manual-review"] }], now: ago(4) });
fileTaskProposal(store, { id: "swipe-sendback-plan", title: "Refine mobile filter chips", repo, filedVia: "cli", planning: "skip" }, ago(6));
propose(store, { taskId: "swipe-sendback-plan", goal: "Keep filter chips on one horizontal row.", touches: ["src/ui/filters.ts"], acceptance: [{ id: "c1", statement: "Chips align on phone", how: null, evidence: ["manual-review"] }], now: ago(5) });
fileTaskProposal(store, { id: "swipe-gated-plan", title: "Rotate auth signing keys", repo, filedVia: "cli", planning: "skip" }, ago(7));
propose(store, { taskId: "swipe-gated-plan", goal: "Update signing key rotation schedule.", touches: ["security/signing-keys.ts"], acceptance: [{ id: "c1", statement: "Keys rotate cleanly", how: null, evidence: ["manual-review"] }], now: ago(6) });
createRoadmapItem(store, { actor: { person: name, agent: null }, createdVia: "console", provenance: "person", repos: null, includeUnscoped: true, role: "approver", now: ago(8) }, { title: "Show elapsed timer in Deck undo bar", body: "Display remaining seconds clearly.", repo });
createRoadmapItem(store, { actor: { person: name, agent: null }, createdVia: "console", provenance: "person", repos: null, includeUnscoped: true, role: "approver", now: ago(9) }, { title: "Audit token storage boundary", body: "Verify no token leaks in logs.", repo, schemaId: "security-finding@1", fields: { severity: "high", surface: "companion" } });

// 11. A workflow card waiting on this person's decision (the phone's flow.card.* path, Face ID bound to the card):
// drafted by its write zone and waiting at its approval zone, as src/demo.ts builds its own.
const { FLOW_TEMPLATES } = await import("../src/flows.js");
const replyFlow = store.createFlow({ repo, name: "Customer replies", definitionJson: JSON.stringify(FLOW_TEMPLATES.find(one => one.id === "email-replies")!.definition), by: name }, ago(40));
const refundCard = store.addFlowCard({ flow: replyFlow, title: "Refund for order 42?", description: "I was charged twice for order 42. Can I get one refunded? — priya@example.com", stage: "write", by: "Contact form", byKind: "automation" }, ago(30));
const refundDraft = "Hi Priya,\n\nSorry about that! We've refunded the duplicate charge for order 42.\n\nThe team";
store.claimFlowStep({ card: refundCard, entry: store.getFlowCard(refundCard)!.entry, stage: "write", kind: "draft", script: null, scriptVersion: null }, ago(29));
store.finishFlowStep(refundCard, store.getFlowCard(refundCard)!.entry, { state: "passed", result: "Drafted 14 words.", durationMs: 4200 }, ago(29));
store.updateFlowCard(refundCard, { outputs: { ...store.getFlowCard(refundCard)!.outputs, write: refundDraft } }, ago(29));
store.moveFlowCard(refundCard, { to: "check", outcome: "ok", actor: "flow" }, ago(29));
store.updateFlowCard(refundCard, { waiting: `Waiting for ${name} to approve or send it back` }, ago(28));

// 12. Weekly upkeep as the gallery makes it, with its options and no schedule yet, and one whose settings stay on the Mac.
const { buildFromGallery, GALLERY } = await import("../src/flow-gallery.js");
const { flowFromSteps } = await import("../src/flows.js");
const { addFlowTriggerTo } = await import("../src/flow-triggers.js");
const upkeep = buildFromGallery(store, GALLERY.find(one => one.id === "weekly-upkeep")!, repo, {});
for (const script of [...upkeep.scripts, { name: "tell-desk", about: "Tells the desk", body: "echo told", timeoutMinutes: 1 }])
  store.saveFlowScript({ name: script.name, repo, digest: script.name.padEnd(32, "0"), body: script.body, timeoutMinutes: script.timeoutMinutes, about: script.about, by: name }, ago(50));
store.createFlow({ repo, name: "Weekly upkeep", definitionJson: JSON.stringify(upkeep.definition), by: name }, ago(45));
const desk = store.createFlow({ repo, name: "Morning desk", by: name, definitionJson: JSON.stringify(flowFromSteps([
  { id: "read", title: "Read the inbox", kind: "report", instructions: "List what came in overnight." },
  { id: "answer", title: "Write the answers", kind: "draft", instructions: "Answer each one." },
  { id: "check", title: "Good to send?", kind: "approval" },
  { id: "tell", title: "Tell the desk", kind: "check", script: "tell-desk", secrets: ["DESK_TOKEN"] },
])) }, ago(45));
if (!addFlowTriggerTo(store, store.getFlow(desk)!, { kind: "schedule", schedule: "weekdays:08:30@America/New_York", title: "Morning desk" }, name, ago(45), null).ok) throw new Error("desk schedule");

// The lead's cards, in the account's central thread, as a finished lead turn leaves them.
const standing = verifyApproverStanding(store, name, store.accountOf(name)!.generation, [repo], "personal");
if (!standing.ok) throw new Error("standing");
const who: VerifiedApprover = standing.who;
const { recordRunCheckLevel } = await import("../src/check-levels.js");
type Commit = { head: string; patch: string; path: string };
/** One changed file on a task's own branch. Made before the server starts: it leaves the checkout on main. */
function commitFor(taskId: string, path: string, words: string): Commit {
  fixtureGit("checkout", "-qb", "toolroll/" + taskId);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, path), words + "\n");
  fixtureGit("add", path);
  fixtureGit("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", words);
  const head = fixtureGit("rev-parse", "HEAD"), patch = fixtureGit("diff", terminalCommit, head) + "\n";
  fixtureGit("checkout", "-q", "main");
  return { head, patch, path };
}
/** A finished build of it whose project check passed. */
function delivered(taskId: string, title: string, { head, patch, path }: Commit, handoff: string, minutes: number, filedBy?: typeof signedIn): ReturnType<typeof building> {
  const build = building(taskId, title, minutes, filedBy), { run, lease } = build, then = ago(minutes - 4);
  store.recordOutcomeFacts(run, { headRevision: head, handoff });
  store.finishRun(run, { outcome: "built", committed: true, now: then });
  release(store, lease, then);
  store.setTaskState(taskId, "done", then);
  recordRunCheckLevel(store, { id: run, taskId, repo }, "full", "project", then);
  storeEvidence(store, evidenceRoot, run, "terminal-diff", "diff.patch", Buffer.from(patch), "git diff (exit 0)", then, { captureStatus: "ok" });
  const stat = { schema: 1, head, base: terminalCommit, filesTruncated: false, fileCount: 1, files: [{ path }] };
  storeEvidence(store, evidenceRoot, run, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify(stat)), "git diff --numstat", then, { captureStatus: "ok" });
  storeEvidence(store, evidenceRoot, run, "check-log", "checks.txt", Buffer.from("1 passed\n"), "npm test", then, { captureStatus: "ok" });
  sealVerificationReceipt(store, evidenceRoot, run, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, then);
  store.recordRunCheck(run, { status: "passed", exitCode: 0, suites: [] }, then);
  return build;
}
{
  const { acceptAndCompleteAsOperator, assignmentOf } = await import("../src/assignment.js");
  const taskId = "receipt-tax";
  const { run } = delivered(taskId, "Include tax on order receipts", commitFor(taskId, "src/receipt.txt", "Tax included"), "Receipts now include tax.", 12);
  const receipt = assignmentOf(store, taskId, ago(7), { principal: "operator", repos: [repo] }, evidenceRoot)?.receipt;
  if (!receipt) throw Error("Missing receipt");
  const accepted = acceptAndCompleteAsOperator(store, taskId, { runId: run, receiptDigest: receipt.digest, note: null }, who, ago(7), evidenceRoot);
  if (!accepted.ok) throw Error(accepted.message);
}
const session = store.mintLeadSession({ approver: name, approverGeneration: who.generation, credentialKey: "e2e", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "e2e" }, ago(10));
const thread = store.openLeadThread(name, who, ago(10)).thread.id;
function cards(text: string, drafts: { kind: LeadProposal["kind"]; payload: Record<string, unknown> }[], at: Date): number[] {
  const turn = store.openLeadTurn({ approver: name, principal: who, session, thread, credentialKey: "e2e", reservedMicrousd: 0, dailyTurns: 200, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, at);
  if (!turn.ok) throw new Error(turn.reason);
  const started = store.startLeadTurn(turn.id, at);
  if (!started.ok) throw new Error("turn");
  const ids = drafts.map(one => store.draftLeadProposal({ thread, turn: turn.id, kind: one.kind, payload: one.payload, ceilingDigest: who.ceilingDigest }, at)!);
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text, activity: "" } }, at);
  return ids;
}
const action = (operation: ChatAction, input: Record<string, unknown>) => ({ kind: "action" as const, payload: { ...prepareSharedAction(store, who, operation, input, undefined, ago(9)) } });
// Two shortcuts in one reply: the phone lists them together and opens each here.
cards("Two builds need a look. Start with the payouts list: its checks failed.", [
  { kind: "control", payload: { control: "result", task: "payout-totals", taskTitle: "Show totals in the payouts list", run: reviewed.run } },
  { kind: "control", payload: { control: "task", task: "rotate-api-keys", taskTitle: "Rotate the payment API keys" } },
], ago(9.5));
store.appendLeadMessage({ thread, turn: null, role: "operator", text: "What should I look at first?" }, ago(9));
const shown = cards("A few things are ready for you. The footer task is finished with: archive it? Speed up CSV exports is running; I can stop it. The payouts plan needs your approval, and the key rotation was stopped and can resume.", [
  action("task_archive", { task: "tidy-footer" }),
  { kind: "task", payload: { repo, title: "Add a dark mode toggle", goal: "Let people pick dark mode in settings.", planning: "required", acceptance: [{ id: "c1", statement: "The toggle persists", how: null, evidence: ["manual-review"] }] } },
  { kind: "task_action", payload: { task: "speed-up-exports", operation: "stop", run: second.run, stamp: chatTaskStamp(store, who, "speed-up-exports") } },
  action("scope_approve", { task: "empty-state-copy" }),
  action("task_resume", { task: "rotate-api-keys", run: stopped.run }),
], ago(8));

// The shop's plans are the person's, made at the Mac: bound here, outside the lead's turn, which may approve nothing.
const planShop = AsyncResource.bind((scenario: "approve" | "archive") => linkShopTasks(store, name, password, repo, serverClock(), scenario));

// The scripted lead: a message from the phone gets a pause card for the footer task, then a line of text.
let replies = 0;
async function journeyHost() {
  const { loadPtySpawn, TerminalHost } = await import("../src/live-terminal.js");
  const { openTerminalLedger } = await import("../src/terminal-catalog.js");
  const spawn = loadPtySpawn();
  const shell = checkedEnv().SHELL;
  const ledger = openTerminalLedger(store.raw());
  if (!spawn || !shell || !ledger) refuse("the terminal journey needs node-pty, an isolated shell and the terminal ledger");
  return new TerminalHost({
    databaseFile: store.databaseFile()!, worktreeRoot: join(dir, "live-worktrees"), ledger, buildWritable: () => [dir, repo],
    programs: { shell: { file: shell, args: [] } }, env: () => checkedEnv(),
    spawn(file, args, options) {
      const [guard, flag, rules, program] = args.slice(-4);
      if (file !== "/usr/bin/perl" || guard !== "/usr/bin/sandbox-exec" || flag !== "-p" || !rules?.startsWith("(version 1)") || program !== shell) throw new Error("The journey only runs the fixture shell.");
      return spawn(file, args, { ...options, env: checkedEnv(options.env) });
    },
  });
}
const terminalHost = await journeyHost();
const pause = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms); });
const slowReply = (history: readonly { role: string; text?: string }[]): boolean =>
  history.filter(one => one.role === "operator").at(-1)?.text?.includes("Take your time") === true;
let slowSteps = 0;
// A lead that thinks in silence, reads the same project more than once, then writes: the phone must show each part
// while it stays on the conversation. A later message arrives with nobody touching the phone.
async function slowLead(request: Parameters<NonNullable<Parameters<typeof createDecisionServer>[0]["subscriptionChatRunner"]>>[0]) {
  slowSteps++;
  const answer = (text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []) =>
    ({ ok: true as const, answer: { text, calls, tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } });
  await pause(7_000);
  // The phone's connection drops in the middle of the reply; it must reconnect by itself.
  if (slowSteps === 2) server.closeAllConnections();
  if (slowSteps <= 2) return answer("", [{ id: `read-${slowSteps}`, name: "get_project_context", args: { repo: "r1", query: "footer links" } }]);
  if (slowSteps === 3) return answer("", [{ id: "task-3", name: "get_task", args: { task: "tidy-footer" } }]);
  const words = "Every link in the footer now opens the right page, ready for your review.";
  for (let at = 12; at < words.length; at += 12) { request.onText?.(words.slice(0, at)); await pause(2_500); }
  setTimeout(() => {
    const current = store.openLeadThread(name, who, new Date()).thread.id;
    store.appendLeadMessage({ thread: current, turn: null, role: "assistant", text: "Another device added this while you watched.", activity: null }, new Date());
  }, 12_000);
  return answer(words);
}
const { FakeCustody } = await import("../src/agent-thread/_test-kit.js");
const { fakePid } = await import("../test/fake-pid.js");
const custody = new FakeCustody();
let directTurns = 0;
const directChats = new Set<string>();
let finishExport: (() => void) | undefined;
const directPrompt = "Check the export totals.\nCompare the footer with the rows above it.\nKeep the currency format.\nCheck refunds too.\nExplain any rounding differences.";
const serverClock = () => new Date();
// Leave localRunner absent until a journey supplies a build log.
const serverOptions: import("../src/serve.js").ServeOptions = {
  directChatSeams: {
    stateRoot: join(dir, "direct-state"), custody, bootId: () => custody.bootId(),
    locateBinary: () => join(dir, "scripted-codex"),
    // The stand-in runs nothing. A plan is what lets a turn be given an answered secret, as a real agent's sandbox does.
    cliFence: async () => ({ plan: { launch: { kind: "build", fence: [], fenceGrants: { readable: [], readOnly: [], lookup: [] }, confinement: "required" },
      temp: mkdtempSync(join(dir, "turn-")), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" }, socketRoots: [] } }),
    chatTurnCommand: () => ({ file: join(dir, "scripted-turn"), args: [] }),
    spawnTurn: ({ logPath }) => {
      const pid = fakePid(++directTurns);
      // Each chat's turns share a folder. A chat's first turn plays the export check.
      const chat = dirname(logPath), first = !directChats.has(chat);
      directChats.add(chat);
      custody.add(pid);
      const line = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", id: "answer", text } }) + "\n";
      const plan = JSON.stringify({ type: "item.updated", item: { type: "todo_list", items: [
        { text: "Check rows", completed: true }, { text: "Compare totals", completed: false },
      ] } }) + "\n";
      writeFileSync(logPath, first ? plan + line("I checked the rows.") : line("Checking refunds now."), { mode: 0o600 });
      // Advance the synthetic agent only after the journey is back in Lead, independent of simulator speed.
      if (first) {
        finishExport = () => {
          if (!custody.rows.has(pid)) return;
          appendFileSync(logPath, line("I checked the rows. The footer matches to the cent.") + '{"type":"turn.completed"}\n');
          custody.kill(pid);
        };
      }
      return { pid, pgid: pid, startIdentity: "s1764028800" };
    },
    readDiff: () => ({ dirty: true, changedFiles: ["footer.txt"], diffText: "diff --git a/footer.txt b/footer.txt\n@@ -1 +1 @@\n-Total\n+Export total\n" }),
  },
  terminalHost,
  store, evidenceRoot, clock: serverClock, repos: [repo], chatEnv: {},
  subscriptionChatRunner: async request => {
    replies++;
    const last = request.history[request.history.length - 1];
    const operator = request.history.filter(one => one.role === "operator").at(-1)?.text;
    if (operator?.includes("How is the export check going?")) {
      if (operator.includes("Check payments too")) {
        const journey = await import("../ios/scripts/direct-secret-journey.js");
        if (operator.includes("with 1Password")) journey.offerOnePassword();
        journey.requestPaymentsKey(store, name, repo);
      }
      finishExport?.();
      finishExport = undefined;
      return { ok: true, answer: { text: "Here’s the latest.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    }
    const followUp = operator?.includes("Ask Codex about refunds in that chat.");
    if (operator?.includes("Ask Codex to check exports") || followUp) {
      // Like the real lead: find the tool, then call it in the next step.
      if (last?.role !== "tool") return { ok: true, answer: { text: "", calls: [{ id: "find-chat", name: "find_tools", args: { query: "start a direct chat" } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
      if (last.name !== "find_tools") return { ok: true, answer: { text: "Here’s the export check.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
      if (followUp) {
        const chat = store.handle.prepare("SELECT id FROM direct_chat_thread WHERE owner=? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1").get(name)?.["id"];
        if (typeof chat !== "string") throw Error("The export thread is missing");
        return { ok: true, answer: { text: "", calls: [{ id: "refund-chat", name: "propose_direct_chat", args: { operation: "reply", chat, prompt: "Can you check refunds separately?" } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
      }
      return { ok: true, answer: { text: "", calls: [{ id: "export-chat", name: "propose_direct_chat", args: { operation: "start", repo: "r1", provider: "codex", prompt: directPrompt } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    }
    const said = (text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []) =>
      ({ ok: true as const, answer: { text, calls, tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } });
    if (operator?.includes("Draft a returns workflow") || operator?.includes("Start a returns review")) {
      if (last?.role !== "tool") return said("", [{ id: "find-flow", name: "find_tools", args: { query: "propose_flow" } }]);
      if (last.name !== "find_tools") return said("Review the steps before continuing.");
      return said("", [{ id: "propose-flow", name: "propose_flow", args: operator.includes("Draft a returns workflow")
        ? { operation: "create", repo: "r1", name: "Review returns", steps: [{ kind: "inbox", title: "Check the receipt" }] }
        : { operation: "add_card", flow: replyFlow, title: "Review order 83" } }]);
    }
    if (operator?.includes("Plan the shop")) {
      // The new tasks reach the lead as news after its tool's answer, so the last entry isn't always the tool's.
      const tool = request.history.slice(request.history.findLastIndex(one => one.role === "operator")).findLast(one => one.role === "tool");
      if (tool === undefined) {
        planShop(operator.includes("catalog and billing") ? "archive" : "approve");
        return said("", [{ id: "find-card", name: "find_tools", args: { query: "show a card" } }]);
      }
      if (tool.name !== "find_tools") return said("Here is the shop’s work.");
      return said("", [{ id: "shop-card", name: "show_card", args: { spec: { root: "card", elements: {
        card: { type: "Card", props: {}, children: ["builders", "projects"] },
        builders: { type: "Table", props: { source: "builders" }, children: [] }, projects: { type: "Table", props: { source: "projects" }, children: [] } } } } }]);
    }
    if (operator === "Two columns") return said("Two columns it is.");
    if (operator?.includes("Ask me how the footer should look")) {
      if (last?.role === "tool") return said("Pick a layout below and I'll plan the rest.");
      await pause(4_000);
      return said("", [{ id: "footer-ask", name: "ask_owner", args: { question: "How should the footer links be laid out?", options: ["Two columns", "One long row"] } }]);
    }
    if (slowReply(request.history)) return slowLead(request);
    if (last?.role === "tool") {
      return { ok: true, answer: { text: "I've prepared a pause for **Tidy the footer links**. Confirm the card to keep its next attempt from starting.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    }
    return { ok: true, answer: { text: "Let me prepare that.", calls: [{ id: `hold-${replies}`, name: "propose_hold", args: { task: "tidy-footer", reason: "Review the footer copy before the next attempt." } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
  },
};
const server = createDecisionServer(serverOptions);
// The runner and the simulated agent share this Mac's throwaway folder. Only the runner knows when the
// phone has left the thread, so advance the conversation on its cue instead of racing the navigation.
const questions = join(dir, "receipt-question");
writeFileSync(questions, "0");
const prompts = [
  ["When should we send receipts?", "After payment", "After shipping"],
  ["What should the subject include?", "Order number", "Store name"],
  ["Which date should appear on the receipt?", "Payment date", "Order date"],
] as const;
let receipts: ReturnType<typeof building> | undefined;
let asked = 0;
watchFile(questions, { interval: 100, persistent: false }, () => {
  const prompt = prompts[asked];
  if (!prompt || readFileSync(questions, "utf8") !== String(asked + 1)) return;
  receipts ??= building("email-receipts", "Email order receipts", 1);
  if (store.decisionsForTask(receipts.ref).some(one => one.answeredAt === null)) throw Error("The previous receipt question is still open");
  const [question, ...options] = prompt;
  store.saveDecision({ run: receipts.run, urgency: "blocking", recap: "Customers need a receipt for each order.",
    question, recommendation: "first", options: options.map((label, index) => ({
      id: index === 0 ? "first" : "second", label, consequence: "You can change this later.", reversible: true,
    })) }, serverClock());
  asked++;
  if (asked === prompts.length) unwatchFile(questions);
});
server.on("close", () => unwatchFile(questions));
// A waiting release leads For you, so it is offered only when a journey asks for it, and taken away after. "off" tells it.
const releases = join(dir, "release-ready");
writeFileSync(releases, "");
let offered: string | undefined;
watchFile(releases, { interval: 100, persistent: false }, () => {
  const wanted = readFileSync(releases, "utf8");
  if (wanted === "1") offered ??= offerRelease(store, repo, name);
  if (wanted !== "0" || !offered) return;
  if (!store.cancelTask(offered, serverClock()).ok) throw Error("The release is still waiting");
  writeFileSync(releases, "off");
});
server.on("close", () => unwatchFile(releases));
// The task chat journeys' own tasks, each made only when its journey writes the name of it here, so no other journey's
// lists change. "<name> ready" tells it the Mac has.
const { attemptKeyOf, ingestStatus } = await import("../src/agent-board.js");
const { escalateFindingToPerson, sendFinding } = await import("../src/findings.js");
const { verifiedAuthor } = await import("../src/store.js");
const { liveDir, liveLogPath } = await import("../src/live.js");
const summaryCommit = commitFor("chat-evidence", "src/summary.txt", "Show the order summary");
const roundingCommit = commitFor("chat-finding", "src/rounding.txt", "Round each line once");
let asking: ReturnType<typeof building> | undefined, writing: ReturnType<typeof building> | undefined;
/** Its agent is at work, so it takes messages. */
function busy(build: ReturnType<typeof building>, minutes: number): void {
  const at = ago(minutes).toISOString();
  store.handle.prepare("UPDATE run SET provider_started_at = ? WHERE id = ?").run(at, build.run);
  store.handle.prepare("INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at) VALUES (?, ?, ?, 'busy', ?, ?) ON CONFLICT DO UPDATE SET run = excluded.run, attempt_key = excluded.attempt_key, state_at = excluded.state_at, transcript_at = excluded.transcript_at")
    .run(build.ref, build.run, attemptKeyOf(store, build.run)!, at, at);
}
/** What a real build's log holds: words of every length, steps and their output, and a file of hundreds of kilobytes. Each
 * thing the agent says begins "Part 001:", counted through both attempts of its task, so a journey sees one that is missing or twice. */
let parts = 0, logging: ReturnType<typeof building> | undefined;
function logParts(run: number, count: number, from: number, to: number): void {
  const kinds = ["read", "search", "edit", "command", "read"] as const;
  const lines: string[] = [];
  let step = 0, time = from;
  const pace = (to - from) / (count * 6);
  const at = (): string => new Date(time += pace).toISOString();
  mkdirSync(liveDir(evidenceRoot), { recursive: true });
  const file = liveLogPath(evidenceRoot, run);
  const known = existsSync(file) ? readFileSync(file, "utf8") : "";
  step = (known.match(/"k":"step"/g) ?? []).length;
  if (known === "") lines.push(JSON.stringify({ k: "open", at: at(), detail: "commands" }));
  for (let one = 0; one < count; one += 1) {
    parts += 1;
    const said = [`Part ${String(parts).padStart(3, "0")}: ${["the writer keeps every column in the order it was asked for.", "I checked the totals against the old export, and they agree to the cent.",
      "this file mixes reading rows and formatting them. I'll split the two, so each can be tested alone, and keep the old name as the way in.", "the check passes."][parts % 4]}`];
    if (parts % 3 === 0) said.push("", "- Rows are read in batches of 500", "- Dates keep the time zone of the account", "- An empty column stays in the file, with its heading");
    if (parts % 7 === 0) said.push("", ...Array.from({ length: 6 }, () => "The export used to build the whole file in memory before it wrote the first byte. A large account ran out of room there, so rows now go out as they are read, and the summary is counted along the way."));
    if (parts % 9 === 0) said.push("", "```ts", "export async function writeRows(rows: AsyncIterable<Row>, out: Writable) {", "  for await (const row of rows) out.write(format(row));", "}", "```");
    lines.push(JSON.stringify({ k: "say", at: at(), t: said }));
    for (let work = 0; work < parts % 5; work += 1) {
      step += 1;
      const kind = kinds[(parts + work) % kinds.length]!;
      lines.push(JSON.stringify({ k: "step", at: at(), id: `s${step}`, kind, target: kind === "command" ? "npm test" : kind === "search" ? "formatRow" : `src/export/part-${(step % 23) + 1}.ts` }));
      lines.push(JSON.stringify({ k: "done", at: at(), id: `s${step}`, ok: step % 11 !== 0, out: Array.from({ length: 16 }, (_, line) => `${line + 1}  const column = columns.find(one => one.key === row.key); // ${step}`) }));
    }
  }
  appendFileSync(file, `${lines.join("\n")}\n`);
}
/** A task with a real build's log: one attempt that failed, and one at work. */
function longBuild(id: string, title: string, each = 70): void {
  serverOptions.localRunner = "e2e-builder";
  parts = 0;
  logging = building(id, title, 170);
  busy(logging, 169);
  logParts(logging.run, each, ago(169).getTime(), ago(95).getTime());
  store.finishRun(logging.run, { outcome: "failed", reason: "check-failed", now: ago(94) });
  release(store, logging.lease, ago(94));
  if (!store.fileSteerNote(id, verifiedAuthor(name), "Keep the old file name.", ago(92)).ok) throw Error("The note wasn't filed");
  logging = attempt(id, logging.digest, 90);
  busy(logging, 89);
  logParts(logging.run, each, ago(89).getTime(), ago(1).getTime());
}
/** While true the Mac answers nobody. */
let away = false;
const connected = new Set<Socket>();
// The console and the paired phone listen on separate servers in this fixture process.
const arrivals = channel("net.server.socket");
function trackConnection(event: unknown): void {
  if (!event || typeof event !== "object" || !("socket" in event) || !(event.socket instanceof Socket)) return;
  const { socket } = event;
  if (away) { socket.destroy(); return; }
  connected.add(socket);
  socket.once("close", () => connected.delete(socket));
}
arrivals.subscribe(trackConnection);
server.once("close", () => arrivals.unsubscribe(trackConnection));
type Said = string | [kind: string, target: string, out?: string[], ok?: boolean];
/** Pictures only: what an agent says and does, spread over the minutes given. */
function story(run: number, from: number, to: number, told: Said[], open = false): void {
  const start = ago(from).getTime(), pace = (ago(to).getTime() - start) / (told.length * 2 + 1);
  let time = start, step = 0;
  const at = (): string => new Date(time += pace).toISOString();
  const lines = [JSON.stringify({ k: "open", at: at(), detail: "commands" })];
  told.forEach((one, place) => {
    if (typeof one === "string") { lines.push(JSON.stringify({ k: "say", at: at(), t: one.split("\n") })); return; }
    step += 1;
    lines.push(JSON.stringify({ k: "step", at: at(), id: `s${step}`, kind: one[0], target: one[1] }));
    if (!open || place < told.length - 1) lines.push(JSON.stringify({ k: "done", at: at(), id: `s${step}`, ok: one[3] !== false, out: one[2] ?? [] }));
  });
  mkdirSync(liveDir(evidenceRoot), { recursive: true });
  writeFileSync(liveLogPath(evidenceRoot, run), `${lines.join("\n")}\n`);
}
const storyCommit = commitFor("story-done", "src/receipt-total.txt", "Show the refund on the receipt");
const chatTasks: Record<string, () => void> = {
  stories() {
    serverOptions.localRunner = "e2e-builder";
    const working = building("story-working", "Show refunds in the monthly export", 14, signedIn);
    busy(working, 13);
    story(working.run, 13, 6, [
      "I'll start with how the export builds its rows, then add refunds next to the order they belong to.",
      ["read", "src/export/rows.ts", ["export function rows(orders: Order[]) {"]], ["search", "refundedAt", ["src/orders/refund.ts:18"]], ["read", "src/orders/refund.ts", ["refundedAt: Date"]],
      "Refunds already carry the order number, so no new lookup is needed. Each refund becomes a row of its own:\n\n- the order's date and number\n- the amount, as a negative number\n- the reason, if there is one",
      ["edit", "src/export/rows.ts", ["+ const refunds = orders.flatMap(refundRows)"]], ["edit", "src/export/rows.test.ts", ["+ test(\"a refund is a row\")"]], ["command", "npm test -- export", ["2 failed, 41 passed"], false],
      "Two tests fail because the total counted refunds twice. The total should read the rows, not the orders.",
      ["edit", "src/export/total.ts", ["- sum(orders)", "+ sum(rows)"]], ["command", "npm test -- export", ["43 passed"]],
      "The export tests pass. I'm checking a large account next, because it writes its rows in batches.",
      ["command", "npm run export -- --account large", []],
    ], true);
    if (!store.fileSteerNote("story-working", verifiedAuthor(name), "Put the refund's reason in its own column, please.", ago(5)).ok) throw Error("The note wasn't filed");
    const question = building("story-question", "Send a receipt after each refund", 9, signedIn);
    busy(question, 8);
    story(question.run, 8, 2, [
      "The receipt email exists already. I'll reuse it and change only its title and the amount.",
      ["read", "src/email/receipt.ts", ["subject: Your receipt"]], ["search", "sendReceipt", ["src/orders/pay.ts:44"]], ["edit", "src/email/receipt.ts", ["+ refund?: Money"]],
      "One thing isn't settled: an order can be refunded in several parts, and each part could send its own email.",
    ]);
    ingestStatus(store, question.run, attemptKeyOf(store, question.run)!, { nextOffset: 1, lines: [{ status: "needs-decision", key: "parts", question: "Should each partial refund send its own email, or one email a day for all of them?" }] }, serverClock());
    fileTaskProposal(store, { id: "story-plan", title: "Keep a draft order for 30 days", repo, filedVia: "cli", filedBy: signedIn, planning: "skip" }, ago(3));
    propose(store, { taskId: "story-plan", goal: "Keep an unfinished order for 30 days, then remove it with its items.", touches: ["src/orders/", "src/jobs/"], acceptance: [
      { id: "c1", statement: "A draft opens again with all its items", how: null, evidence: ["manual-review"] },
      { id: "c2", statement: "A draft is gone 30 days after its last change", how: null, evidence: ["manual-review"] }], now: ago(2) });
    const done = delivered("story-done", "Show the refund on the receipt", storyCommit, "The receipt shows each refund under the total, with its date. An order without a refund looks the same as before.", 22, signedIn);
    building("story-unknown", "Sort refunds by date", 11);
    for (const id of ["story-working", "story-question", "story-plan", "story-done"]) {
      if (store.taskFiler(id)?.name !== name) throw Error(`${id} has no signed-in sender`);
    }
    if (store.taskFiler("story-unknown")?.name != null) throw Error("Expected no sender");
    story(done.run, 22, 19, [
      "The receipt reads the order's total only. I'll add the refunds below it and leave the total as it is.",
      ["read", "src/receipt-total.txt", ["Total"]], ["edit", "src/receipt-total.txt", ["+ Refunded"]], ["command", "npm test", ["1 passed"]],
      "The receipt shows each refund under the total, with its date. An order without a refund looks the same as before.",
    ]);
  },
  plan() {
    fileTaskProposal(store, { id: "chat-plan", title: "Print the order number large", repo, filedVia: "cli", filedBy: signedIn, planning: "skip" }, ago(3));
    propose(store, { taskId: "chat-plan", goal: "Print the order number at the top of each slip.", touches: ["src/slips/"], acceptance: [{ id: "c1", statement: "The order number is the largest text", how: null, evidence: ["manual-review"] }], now: ago(2) });
  },
  question() {
    asking = building("chat-question", "Make the slip title bigger", 4);
    busy(asking, 3);
    ingestStatus(store, asking.run, attemptKeyOf(store, asking.run)!, { nextOffset: 1, lines: [{ status: "needs-decision", key: "size", question: "Should the slip title be 60 or 64 points?" }] }, serverClock());
    const alert = store.handle.prepare("SELECT id FROM notification WHERE dedupe_key=?").get(`agent-question:${asking.run}:size`);
    if (!alert) throw Error("The question didn't issue a notification");
    writeFileSync(join(dir, "task-alert"), String(alert["id"]));
  },
  "second-question"() {
    if (!asking) throw Error("No slip title task");
    ingestStatus(store, asking.run, attemptKeyOf(store, asking.run)!, { nextOffset: 2, lines: [
      { status: "needs-decision", key: "logo", question: "Should the logo go above the title?" },
    ] }, serverClock());
  },
  // Something new in the same chat, while an answer is half written on the phone.
  note() {
    if (!asking || !store.fileSteerNote("chat-question", verifiedAuthor(name), "The printer trims two points at the top.", serverClock()).ok) throw Error("The chat's note wasn't filed");
  },
  evidence() {
    const { run } = delivered("chat-evidence", "Show the order summary", summaryCommit, "The order summary shows above the total.", 9);
    store.saveProofVerdict(run, "short", ["no proof for c1"], ago(5), [{ id: "c1", statement: "The summary fits on a phone", requiredEvidence: ["screenshot"], state: "missing", detail: ["no proof for c1"], answered: [], review: null }] as never, "short");
  },
  finding() {
    const { run } = delivered("chat-finding", "Round order lines once", roundingCommit, "Each line is rounded once, before the total.", 9);
    const sent = sendFinding(store, { taskId: "chat-finding", source: "person", by: name, summary: "Refunds may round twice.", severity: "MEDIUM", revision: store.getRun(run)!.headRevision, file: roundingCommit.path, line: 1 }, ago(4));
    if (!sent.ok) throw Error(sent.message);
    if (!escalateFindingToPerson(store, sent.id, name, "Refunds use another path.", ago(3)).ok) throw Error("The finding wasn't handed to a person");
  },
  message() {
    writing = building("chat-message", "Align the slip barcode", 4);
    busy(writing, 3);
  },
  // Its attempt fails and another one starts, while a message to the first is half written on the phone.
  attempt() {
    if (!writing) throw Error("There is no attempt to follow");
    store.finishRun(writing.run, { outcome: "failed", reason: "check-failed", now: serverClock() });
    release(store, writing.lease, serverClock());
    busy(attempt("chat-message", writing.digest, 0), 0);
  },
  log: () => longBuild("chat-log", "Rewrite the export"),
  "log-large": () => longBuild("chat-log-large", "Rewrite the import"),
  "log-away": () => longBuild("chat-log-away", "Rewrite the archive"),
  "log-start": () => longBuild("chat-log-start", "Rewrite the report", 24),
  // The agent at work says three more things, one after another.
  "log-more"() {
    if (!logging) throw Error("There is no log to add to");
    const end = serverClock().getTime();
    logParts(logging.run, 3, end - 500, end);
  },
  away() {
    away = true;
    for (const socket of connected) socket.destroy();
  },
  back() { away = false; },
  // Three pages of a chat: what is said, not steps, so each note is a row of its own.
  long() {
    building("chat-long", "Sort the export columns", 130);
    for (let note = 1; note <= 120; note += 1) {
      if (!store.fileSteerNote("chat-long", verifiedAuthor(name), `Note ${String(note).padStart(3, "0")}: keep column ${note} where it is.`, ago(125 - note)).ok) throw Error("A note wasn't filed");
    }
  },
};
const chatCue = join(dir, "task-chat");
writeFileSync(chatCue, "");
watchFile(chatCue, { interval: 100, persistent: false }, () => {
  const wanted = readFileSync(chatCue, "utf8"), make = chatTasks[wanted];
  if (make === undefined) return;
  // More words, and the Mac going away, can come again. A task is made once.
  if (!["log-more", "away", "back"].includes(wanted)) delete chatTasks[wanted];
  make();
  writeFileSync(chatCue, `${wanted} ready`);
});
server.on("close", () => unwatchFile(chatCue));
// A journey can take the project's protected files away for a moment. "off" tells it the Mac has.
const rules = join(dir, "protected");
writeFileSync(rules, "");
watchFile(rules, { interval: 100, persistent: false }, () => {
  const wanted = readFileSync(rules, "utf8");
  if (wanted === "1") protect(["security/**"], serverClock());
  if (wanted !== "0") return;
  protect([], serverClock());
  writeFileSync(rules, "off");
});
server.on("close", () => unwatchFile(rules));

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  const line = JSON.stringify({ url: `http://127.0.0.1:${bound}`, name, password, tasks: {
    reversible: "pick-retry-policy", irreversible: "drop-legacy-table", held: "migrate-billing", failed: "fix-flaky-refund", planStopped: "plan-invoices-v2",
    live: "harden-webhooks", stopped: "rotate-api-keys", approve: "empty-state-copy", reviewed: "payout-totals", liveRun: live.run, cards: shown,
  } });
  writeFileSync(join(dir, "mac.json"), `${line}\n`, { mode: 0o600 });
  process.stdout.write(`${line}\n`);
});
const stop = (): void => { server.closeAllConnections(); server.close(() => { void (async () => { await terminalHost?.stop(); store.close(); process.exit(0); })(); }); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
void irreversible; void incident;
