/**
 * The release card (docs/plans/chat-management.md §0a.5), at the chat-decide door every chat app uses, over a real
 * plane database and a real repository: a deploy gate (release terms, or only a candidate) is approved from chat only
 * through Continue then Approve, bound to the card's digest (scope, plan form, recorded baseline, change list); the
 * plain plan card and any other chat seal refuse; a group, another chat or a nightly check does nothing; the change list
 * comes from the plane's record of the last verified release, never a tag; and the terms renderer names every field.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, releaseAuthorityOfTask, type Store } from "./store.js";
import { addApprover, deployGateScope, digestOf, personApprovalOf, propose, RELEASE_PASSKEY_REQUIRED, type ExecutionProfile } from "./scope.js";
import type { QualityMode } from "./quality.js";
import { releaseTermsFor, setUnsandboxedCarry } from "./release-carry.js";
import { letApprovalsCarry } from "../test/release-fixture.js";
import { setChatApproval } from "./chat-approval.js";
import { verifyApproverStanding } from "./principal.js";
import { applyDecideTap, decideOffer, mintDecideButtons, permissionPlainWords, planInChat, privateReleaseChat, type DecideSeat } from "./chat-decide.js";
import { approvalTermsOf, cardDigestOf, RELEASE_TERM_LABELS, releaseBaselineRecord, releaseCardOf, SCOPE_TERM_LABELS, schemaLeaves, termsText } from "./release-card.js";
import { routeFromJson } from "./phase-routing.js";
import { releaseTermsSchema, type ReleaseTerms } from "./contracts/release-terms.js";
import { scopeTermsSchema } from "./contracts/scope.js";

const NOW = new Date("2026-10-25T12:00:00.000Z");
const VERSION = "0.9.73";
let dir: string, repo: string, store: Store, root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const commit = (file: string, message: string) => { writeFileSync(join(repo, file), `${message}\n`); git("add", "-A"); git("commit", "-q", "-m", message); return git("rev-parse", "HEAD"); };
let baseline: string, candidate: string;
const seat = (chat = "4242"): DecideSeat => ({ channel: "telegram", binding: 1, chat, approver: "alex", generation: store.accountOf("alex")!.generation });
const who = () => { const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]); if (!verified.ok) throw new Error("standing"); return verified.who; };

/** A merged earlier release on the plane's record: its merge operation succeeded with this merge commit. */
function recordMergedRelease(mergeCommit: string, version = "0.9.72"): void {
  const db = store.handle;
  const id = Number(db.prepare(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task,
    policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at) VALUES (?,1,?,1,'b','main','t','d',?,?,?,'t','{}','p',1,'v','a','merged',?,?)`)
    .run(repo, version, mergeCommit, mergeCommit, mergeCommit, NOW.toISOString(), NOW.toISOString()).lastInsertRowid);
  db.prepare("INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, external_ref, reserved_at, finished_at) VALUES (?,?, 'merge', 't', ?, 1, 'succeeded', ?, ?, ?)")
    .run(`op-${id}`, id, mergeCommit, mergeCommit, NOW.toISOString(), NOW.toISOString());
}

/** A deploy gate filed as `toolroll release` files one: its candidate and release terms, never approved. */
function fileGate(taskId = "release-0.9.73", options: { terms?: boolean } = {}): string {
  store.createTask({ id: taskId, title: `Release ${VERSION}` }, NOW);
  store.placeTask(store.refFor("built-in", taskId).id, repo, {}, NOW);
  letApprovalsCarry(store, repo);
  const terms = releaseTermsFor(store, { repo, version: VERSION, branch: "release-0.9.73", pr: 260, candidate, now: NOW });
  if (!terms.ok) throw new Error(terms.why);
  propose(store, { taskId, goal: `Verify ${VERSION}`, candidate, acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }],
    ...(options.terms === false ? {} : { releaseTerms: terms.terms }), now: NOW });
  return taskId;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-release-card-")));
  root = join(dir, "evidence");
  repo = join(dir, "project");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  baseline = commit("a.txt", "The last release");
  commit("b.txt", "Fix the queue");
  candidate = commit("c.txt", "Add the release card");
  store = openStore(join(dir, "orders.db"));
  store.upsertProject(repo, "project", NOW, { remoteUrl: "https://github.com/example-invalid/project.git" });
  if (!addApprover(store, "alex", NOW).ok) throw new Error("approver");
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
  store.setVerifyCommand({ repo, command: "node scripts/release-check.mjs --full", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
  if (!setChatApproval(store, { approver: "alex", scope: "*", enabled: true, limits: { fullAccess: true, capMicrousd: null }, via: "test" }, NOW).ok) throw new Error("chat approval");
  recordMergedRelease(baseline);
  // The person's paired chats, as the bridges record them: Telegram (a private chat is the user's own id) and Slack.
  bind("telegram", 1, "4242", "4242", "alex");
  bind("slack", 2, "U1", "D0ALEX", "alex");
  bind("telegram", 3, "5353", "5353", "sam");
});
function bind(provider: string, id: number, member: string, channel: string, approver: string): void {
  store.handle.prepare("INSERT INTO chat_binding (provider, id, installation, team, app, member, channel, approver, generation, created) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(provider, id, "i", "t", "a", member, channel, approver, store.accountOf(approver)?.generation ?? 1, NOW.toISOString());
}
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

/** Offer the card, tap Continue, then return the Approve tap. */
const planInChatDigest = (taskId: string): string => { const plan = planInChat(store, taskId, "alex", NOW, "telegram", root); if (!plan.ok) throw new Error(plan.why); return plan.digest; };
function continueCard(taskId: string, chat = "4242") {
  const offer = decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root);
  if (offer === null) throw new Error("no release card offered");
  const minted = mintDecideButtons(store, seat(chat), { kind: "plan", taskId }, offer, NOW, "m1");
  const tapped = store.transact(() => applyDecideTap(store, seat(chat), { token: minted.tokens[0]!, message: "m1", shown: offer.text ?? "", repos: [repo], root, now: NOW }));
  return { offer, minted, tapped };
}

describe("the release card", () => {
  test("a release gate with release terms refuses chat approval on every path (offer, plain tap, crafted release tap, and primitive seal) and links to Toolroll's release sheet (Finding 1)", () => {
    const taskId = fileGate();
    expect(deployGateScope(store.getScope(taskId)!)).toBe(true);
    expect(releaseAuthorityOfTask(store, taskId)).toBeNull();
    // Offer: shows summary + passkey requirement + link to Toolroll's release sheet, NEVER Continue or Approve.
    const offer = decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root);
    expect(offer).not.toBeNull();
    expect(offer!.text).toContain(`Release ${VERSION}: Release ${VERSION}`);
    expect(offer!.text).toContain(RELEASE_PASSKEY_REQUIRED);
    expect(offer!.rows.flat()).toEqual([{ label: "Approve in Toolroll", path: `/t/${encodeURIComponent(taskId)}/release` }]);
    expect(mintDecideButtons(store, seat(), { kind: "plan", taskId }, offer!, NOW, "m1").tokens).toEqual([]);
    // The plain plan card's own token: refused.
    const plan = planInChat(store, taskId, "alex", NOW, "telegram", root);
    if (!plan.ok) throw new Error(plan.why);
    const plain = mintDecideButtons(store, seat(), { kind: "plan", taskId }, { text: null, rows: [[{ act: "approve", run: null, digest: plan.digest }]] }, NOW, "m2");
    const refused = applyDecideTap(store, seat(), { token: plain.tokens[0]!, message: "m2", shown: "", repos: [repo], root, now: NOW });
    expect(refused?.edit?.text).toContain("This is a release");
    // Crafted Continue and Approve tokens for the release card digest: BOTH refused.
    const card = releaseCardOf(store, store.getScope(taskId)!, plan.digest, { profile: permissionPlainWords, chat: true });
    const craftedOffer = mintDecideButtons(store, seat(), { kind: "plan", taskId }, { text: null, rows: [[{ act: "approve", run: null, digest: `release:${card.digest}`, label: "Continue" }]] }, NOW, "m3");
    const offerTap = applyDecideTap(store, seat(), { token: craftedOffer.tokens[0]!, message: "m3", shown: "", repos: [repo], root, now: NOW });
    expect(offerTap?.edit?.text).toContain(RELEASE_PASSKEY_REQUIRED);
    expect(offerTap?.edit?.rows.flat().some(one => "token" in one)).toBe(false);
    store.handle.prepare("INSERT INTO chat_decide_action (token, channel, binding, chat, message, act, phase, task_id, run, digest, created_at, expires_at) VALUES ('d:0102030405060708090a0b0c','telegram',1,'4242','m3','approve','yes',?,NULL,?,?,?)")
      .run(taskId, `release:${card.digest}`, NOW.toISOString(), new Date(NOW.getTime() + 60_000).toISOString());
    const yesTap = applyDecideTap(store, seat(), { token: "d:0102030405060708090a0b0c", message: "m3", shown: "", repos: [repo], root, now: NOW });
    expect(yesTap?.edit?.text).toContain(RELEASE_PASSKEY_REQUIRED);
    // Any chat seal of a release scope refuses in the store primitive too, even with a valid release card digest.
    expect(store.sealScopeApproval(taskId, "alex", NOW, {}, { kind: "chat", modeDigest: "m" })).toBe(false);
    expect(store.sealScopeApproval(taskId, "alex", NOW, {}, { kind: "chat", modeDigest: "m", card: "release", cardDigest: card.digest })).toBe(false);
    expect(store.getScope(taskId)!.approvedAt).toBeNull();
    expect(releaseAuthorityOfTask(store, taskId)).toBeNull();
    expect(personApprovalOf(store, taskId).ok).toBe(false);
  });

  test("a fallback gate filed with only a candidate is a deploy gate too, from its signed terms", () => {
    const taskId = fileGate("gate-only", { terms: false });
    expect(deployGateScope(store.getScope(taskId)!)).toBe(true);
    expect(store.sealScopeApproval(taskId, "alex", NOW, {}, { kind: "chat", modeDigest: "m" })).toBe(false);
    const { tapped } = continueCard(taskId);
    expect(tapped?.edit?.rows[0]![0]!.label).toBe("Approve");
  });

  test("a changed scope between Continue and Approve on a candidate-only gate refuses, and a changed scope/baseline/changes on a release alters its card digest", () => {
    // Candidate-only fallback gate (no releaseTerms): scope change between Continue and Approve refuses.
    const fallback = fileGate("gate-change", { terms: false });
    const { tapped } = continueCard(fallback);
    const approve = tapped!.edit!.rows[0]![0]!;
    propose(store, { taskId: fallback, goal: `Verify ${VERSION}, again`, candidate, now: NOW, acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }] });
    const done = store.transact(() => applyDecideTap(store, seat(), { token: "token" in approve ? approve.token : "", message: "m1", shown: tapped!.edit!.text, repos: [repo], root, now: NOW }));
    expect(store.getScope(fallback)!.approvedAt).toBeNull();
    expect(done?.ack).toMatch(/changed/);

    // Real release (with releaseTerms): card digest binds scope, baseline, and changes; chat never approves it.
    const rel = fileGate("release-change");
    const before = releaseCardOf(store, store.getScope(rel)!, "form", { profile: () => null });
    propose(store, { taskId: rel, goal: `Verify ${VERSION}, again`, candidate, now: NOW, acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }], releaseTerms: store.getScope(rel)!.releaseTerms! });
    const afterScope = releaseCardOf(store, store.getScope(rel)!, "form", { profile: () => null });
    expect(afterScope.digest).not.toBe(before.digest);
    recordMergedRelease(git("rev-parse", "HEAD~1"), "0.9.72-1");
    const afterBaseline = releaseCardOf(store, store.getScope(rel)!, "form", { profile: () => null });
    expect(afterBaseline.digest).not.toBe(afterScope.digest);
    git("config", "--local", "http.proxy", "http://127.0.0.1:9");
    const afterChanges = releaseCardOf(store, store.getScope(rel)!, "form", { profile: () => null });
    expect(afterChanges.changes.commits).toBeNull();
    expect(afterChanges.digest).not.toBe(afterBaseline.digest);
  });

  test("a moved tag changes nothing: the list comes from the recorded merge commit, as objects", () => {
    const taskId = fileGate();
    const before = releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null });
    git("tag", "v0.9.72", baseline);
    git("tag", "-f", "v0.9.72", candidate);
    git("tag", "-f", baseline, candidate);
    const after = store.transact(() => releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null }));
    expect(after.changes).toEqual(before.changes);
    expect(after.digest).toBe(before.digest);
    expect(after.changes.commits?.map(one => one.subject)).toEqual(["Add the release card", "Fix the queue"]);
    // The baseline is bound into the digest.
    expect(cardDigestOf("s", "f", { baseline, digest: "x" })).not.toBe(cardDigestOf("s", "f", { baseline: candidate, digest: "x" }));
    expect(releaseBaselineRecord(store, repo)).toEqual({ recorded: true, sha: baseline });
  });

  test.each([["a merge commit that isn't a full id", "not-a-sha"], ["no merge commit", null], ["a missing merge operation", undefined]] as const)("eval review 2 #4: a recorded last release with %s: the list couldn't be read, never the pull request's commits", (_name, ref) => {
    const taskId = fileGate();
    recordMergedRelease("e".repeat(40), "0.9.73");
    if (ref === undefined) store.handle.prepare("DELETE FROM release_operation WHERE external_ref = ?").run("e".repeat(40));
    else store.handle.prepare("UPDATE release_operation SET external_ref = ? WHERE external_ref = ?").run(ref, "e".repeat(40));
    expect(releaseBaselineRecord(store, repo)).toEqual({ recorded: true, sha: null });
    const card = releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null });
    expect(card.changes).toMatchObject({ baseline: null, commits: null, source: "unread" });
    expect(card.short).toContain("The change list couldn't be read.");
    expect(decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)?.rows.flat().some(one => "act" in one && one.act === "approve") ?? false).toBe(false);
  });

  test.each(["shallow", "grafts", "replace"] as const)("history rewritten around the objects (%s) refuses the list and the card, never shortens it (0.9.73 review, finding 4)", how => {
    const taskId = fileGate();
    const gitDir = join(repo, ".git");
    // What a build can write in its checkout's .git after filing: a boundary at the candidate hides the commits before it.
    if (how === "shallow") writeFileSync(join(gitDir, "shallow"), `${candidate}\n`);
    if (how === "grafts") { mkdirSync(join(gitDir, "info"), { recursive: true }); writeFileSync(join(gitDir, "info", "grafts"), `${candidate} ${baseline}\n`); }
    if (how === "replace") git("replace", "--graft", candidate, baseline);
    const card = releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null });
    expect(card.changes.commits).toBeNull();
    expect(card.short).toContain("The change list couldn't be read.");
    expect(card.short).not.toContain("Add the release card");
    // No Continue leads to Approve on it: the offer refuses.
    expect(decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)?.rows.flat().some(one => "act" in one && one.act === "approve") ?? false).toBe(false);
  });

  test.each([
    ["a recorded release commit this repository doesn't have", () => { store.handle.prepare("UPDATE release_operation SET external_ref = ? WHERE external_ref = ?").run("d".repeat(40), baseline); }, /^the commits between the releases couldn't be listed$/],
    ["no Git folder", () => { rmSync(join(repo, ".git"), { recursive: true, force: true }); }, /^the project's Git folder can't be read$/],
    ["a setting the release read refuses", () => { git("config", "core.sshCommand", "\u001b[2Jevil"); }, /^the project's Git settings hold an entry a release read refuses$/],
  ] as const)("a change list that can't be read says why, in Toolroll's own words (%s)", (_, setUp, why) => {
    const taskId = fileGate();
    setUp();
    const card = releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null });
    expect(card.changes.commits).toBeNull();
    expect(card.changes.why).toMatch(why);
    // One plain line, never the repository's own text.
    expect(card.changes.why).not.toMatch(/[\x00-\x1f\x7f]|evil/);
  });

  test("the change list runs the release path's own Git by its absolute path, never one a PATH names first", () => {
    const taskId = fileGate();
    const bin = join(dir, "planted-bin"), ran = join(dir, "planted-ran");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    try {
      const card = releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null });
      expect(card.changes.commits?.map(one => one.subject)).toEqual(["Add the release card", "Fix the queue"]);
      expect(existsSync(ran)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  test("the range is proved to stop only in the last release's own history, within reach; past it the list refuses", async () => {
    const { verifiedRange } = await import("./commit-extract.js");
    // A side line from the baseline, two commits long, merged into main: the merge's range stops at the baseline.
    git("checkout", "-q", "-b", "side", baseline);
    commit("d.txt", "Side work");
    const side = commit("e.txt", "More side work");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Merge side", side);
    const merged = git("rev-parse", "HEAD");
    const range = verifiedRange(join(repo, ".git"), baseline, merged);
    expect(range.ok && range.value.map(one => one.message.split("\n")[0]).sort()).toEqual(["Add the release card", "Fix the queue", "Merge side", "More side work", "Side work"]);
    // Measured from the side line's tip, the range stops at the baseline, two commits back: proved within reach, not within one.
    expect(verifiedRange(join(repo, ".git"), side, candidate)).toMatchObject({ ok: true });
    expect(verifiedRange(join(repo, ".git"), side, candidate, { reach: 1 })).toMatchObject({ ok: false, message: expect.stringContaining("isn't verified as part of the last release's history") });
  });

  test("no earlier verified release: the card says so", () => {
    store.handle.prepare("DELETE FROM release_operation").run();
    store.handle.prepare("DELETE FROM release_authority").run();
    const taskId = fileGate();
    const locked: boolean[] = [];
    const card = store.transact(() => releaseCardOf(store, store.getScope(taskId)!, "form", { profile: () => null }, args => {
      locked.push((store.handle as { isTransaction?: boolean }).isTransaction === true);
      return { status: 0, stdout: args.includes("--paginate") ? `${candidate}\t"Add the release card"` : `${candidate}\t1` };
    }));
    expect(locked).toEqual([false, false]);
    expect(card.changes.commits).toEqual([{ sha: candidate, subject: "Add the release card" }]);
    expect(card.changes.baseline).toBeNull();
    expect(card.short).toContain("No earlier verified release is recorded.");
  });

  test.each(["sandboxed", "unsandboxed"] as const)("checks %s: the card says when later commits run with the same access unseen", access => {
    const taskId = fileGate();
    const scope = store.getScope(taskId)!;
    const terms = { ...scope.releaseTerms!, access, policy: { ...scope.releaseTerms!.policy, unsandboxedCarry: access !== "sandboxed" } };
    const card = releaseCardOf(store, { ...scope, releaseTerms: terms }, "form", { profile: () => null });
    expect(card.short.includes("Later test-only commits will run with the same access without being shown to you first.")).toBe(process.platform !== "win32" || access !== "sandboxed");
    expect(card.full).toContain(`Carry when checks aren't sandboxed: ${access === "sandboxed" ? "no" : "yes"}`);
  });

  test("a release whose checks run outside the sandbox: no Approve in chat, the card links to Toolroll, and every tap refuses (0.9.73 review, finding 7)", () => {
    // The project's real setting, sealed into the gate's profile as `toolroll release` files it.
    expect(store.setProjectCheckAccess(repo, "unsandboxed", "alex", NOW, { may: "widen" })).not.toBeNull();
    // Option A: the person let approvals carry with unsandboxed checks, so the release files with every term.
    setUnsandboxedCarry(store, repo, true, "alex", NOW);
    const taskId = fileGate();
    expect(store.getScope(taskId)!.profile).toMatchObject({ checkAccess: "unsandboxed" });
    const offer = decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)!;
    expect(offer.text).toContain("This release's checks run outside the sandbox, so this card can't approve it. Approve it in Toolroll, or ask your lead for its approval card, which shows every term.");
    expect(offer.rows.flat()).toEqual([expect.objectContaining({ label: "Approve in Toolroll", path: expect.stringContaining(taskId) })]);
    // A Continue minted for it anyway (a stale card, a crafted token): Continue and Approve both refuse, nothing seals.
    const card = releaseCardOf(store, store.getScope(taskId)!, planInChatDigest(taskId), { profile: () => null });
    const minted = mintDecideButtons(store, seat(), { kind: "plan", taskId }, { text: null, rows: [[{ act: "approve", run: null, digest: `release:${card.digest}`, label: "Continue" }]] }, NOW, "m1");
    const tapped = store.transact(() => applyDecideTap(store, seat(), { token: minted.tokens[0]!, message: "m1", shown: "", repos: [repo], root, now: NOW }));
    expect(tapped?.edit?.rows.flat().some(one => one.label === "Approve") ?? false).toBe(false);
    expect(store.getScope(taskId)!.approvedAt).toBeNull();
    // The seal itself agrees: this card's chat seal is refused; Toolroll or the lead's full approval card is the road.
    expect(store.sealScopeApproval(taskId, "alex", NOW, {}, { kind: "chat", modeDigest: "m", card: "release", cardDigest: card.digest })).toBe(false);
    // Even with sandboxed checks, a real release requires a passkey in Toolroll (never chat Continue/Approve).
    expect(store.setProjectCheckAccess(repo, "sandboxed", "alex", NOW, { may: "narrow" })).not.toBeNull();
    const sandboxed = fileGate("release-sandboxed");
    const sandboxedOffer = decideOffer(store, { kind: "plan", taskId: sandboxed }, who(), NOW, "telegram", root)!;
    expect(sandboxedOffer.text).toContain(RELEASE_PASSKEY_REQUIRED);
    expect(sandboxedOffer.rows.flat().some(one => "act" in one)).toBe(false);
    // A candidate-only fallback gate (no release terms) with sandboxed checks still reaches Approve.
    const fallback = fileGate("gate-sandboxed", { terms: false });
    expect(continueCard(fallback).tapped?.edit?.rows[0]![0]!.label).toBe("Approve");
  });

  test("a plain plan whose checks run outside the sandbox: no Approve in chat, the card links to Toolroll, a crafted tap refuses", () => {
    const plain = (taskId: string) => {
      store.createTask({ id: taskId, title: "Fix the queue" }, NOW);
      store.placeTask(store.refFor("built-in", taskId).id, repo, {}, NOW);
      propose(store, { taskId, goal: "Fix the queue", acceptance: [{ id: "c1", statement: "The tests pass", how: null, evidence: ["check"] }], now: NOW });
      expect(deployGateScope(store.getScope(taskId)!)).toBe(false);
      return taskId;
    };
    expect(store.setProjectCheckAccess(repo, "unsandboxed", "alex", NOW, { may: "widen" })).not.toBeNull();
    const taskId = plain("fix-queue");
    expect(store.getScope(taskId)!.profile).toMatchObject({ checkAccess: "unsandboxed" });
    const offer = decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)!;
    expect(offer.text).toContain("This plan's checks run outside the sandbox, so this card can't approve it. Approve it in Toolroll, or ask your lead for its approval card, which shows every term.");
    expect(offer.rows.flat()).toEqual([expect.objectContaining({ label: "Approve in Toolroll", path: expect.stringContaining(taskId) })]);
    // A crafted Approve for its current digest: the first tap refuses, and so does a Yes minted for it.
    const digest = planInChatDigest(taskId);
    const minted = mintDecideButtons(store, seat(), { kind: "plan", taskId }, { text: null, rows: [[{ act: "approve", run: null, digest }]] }, NOW, "p1");
    const first = applyDecideTap(store, seat(), { token: minted.tokens[0]!, message: "p1", shown: "", repos: [repo], root, now: NOW });
    expect(first?.edit?.rows.flat().some(one => "token" in one) ?? false).toBe(false);
    const crafted = store.handle.prepare("INSERT INTO chat_decide_action (token, channel, binding, chat, message, act, phase, task_id, run, digest, created_at, expires_at) VALUES ('d:abababababababababababab','telegram',1,'4242','p1','approve','yes',?,NULL,?,?,?)");
    crafted.run(taskId, digest, NOW.toISOString(), new Date(NOW.getTime() + 60_000).toISOString());
    const yes = applyDecideTap(store, seat(), { token: "d:abababababababababababab", message: "p1", shown: "", repos: [repo], root, now: NOW });
    expect(JSON.stringify(yes)).toContain("so this card can't approve it");
    expect(store.getScope(taskId)!.approvedAt).toBeNull();
    // Control: the same plan with sandboxed checks reaches Approve and seals.
    expect(store.setProjectCheckAccess(repo, "sandboxed", "alex", NOW, { may: "narrow" })).not.toBeNull();
    const control = plain("fix-queue-sandboxed");
    const card = decideOffer(store, { kind: "plan", taskId: control }, who(), NOW, "telegram", root)!;
    const buttons = mintDecideButtons(store, seat(), { kind: "plan", taskId: control }, card, NOW, "p2");
    const asked = applyDecideTap(store, seat(), { token: buttons.tokens[0]!, message: "p2", shown: card.text ?? "", repos: [repo], root, now: NOW });
    const confirm = asked!.edit!.rows[0]![0]!;
    const done = store.transact(() => applyDecideTap(store, seat(), { token: "token" in confirm ? confirm.token : "", message: "p2", shown: asked!.edit!.text, repos: [repo], root, now: NOW }));
    expect(done?.edit?.text).toContain("✓ Approved");
  });

  test("a tap from a group, another chat or a forwarded card does nothing; a nightly check is never approved from chat", () => {
    const taskId = fileGate("gate-group", { terms: false });
    const offer = decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)!;
    const minted = mintDecideButtons(store, seat(), { kind: "plan", taskId }, offer, NOW, "m1");
    // The same button pressed in a group, or on another message (a forward): not for this chat.
    expect(applyDecideTap(store, seat("-100200"), { token: minted.tokens[0]!, message: "m1", shown: "", repos: [repo], root, now: NOW })).toMatchObject({ ignored: true });
    expect(applyDecideTap(store, seat(), { token: minted.tokens[0]!, message: "m9", shown: "", repos: [repo], root, now: NOW })).toMatchObject({ ignored: true });
    // A card minted into a group: its Continue refuses.
    const group = mintDecideButtons(store, seat("-100200"), { kind: "plan", taskId }, offer, NOW, "g1");
    const inGroup = applyDecideTap(store, seat("-100200"), { token: group.tokens[0]!, message: "g1", shown: "", repos: [repo], root, now: NOW });
    expect(inGroup?.edit?.text).toContain("only in your private chat");
    // A nightly check (both fallback gate and release): no card at all.
    store.handle.prepare("INSERT INTO nightly_check (repo, sha, task, at) VALUES (?,?,?,?)").run(repo, candidate, taskId, NOW.toISOString());
    expect(decideOffer(store, { kind: "plan", taskId }, who(), NOW, "telegram", root)).toBeNull();
    expect(store.getScope(taskId)!.approvedAt).toBeNull();
    const releaseNightly = fileGate("release-nightly");
    store.handle.prepare("INSERT INTO nightly_check (repo, sha, task, at) VALUES (?,?,?,?)").run(repo, candidate, releaseNightly, NOW.toISOString());
    expect(decideOffer(store, { kind: "plan", taskId: releaseNightly }, who(), NOW, "telegram", root)).toBeNull();
    expect(store.getScope(releaseNightly)!.approvedAt).toBeNull();
  });
});

test("a release card works only in the person's own private chat, from the binding's record: fail closed", () => {
  const telegram = { channel: "telegram" as const, binding: 1, chat: "4242", approver: "alex" };
  expect(privateReleaseChat(store, telegram)).toBe(true);
  expect(privateReleaseChat(store, { channel: "slack", binding: 2, chat: "D0ALEX", approver: "alex" })).toBe(true);
  // A missing chat, a group, a chat that isn't the binding's, another person's binding or DM, an unknown binding.
  expect(privateReleaseChat(store, { ...telegram, chat: "" })).toBe(false);
  expect(privateReleaseChat(store, { ...telegram, chat: "-1004242" })).toBe(false);
  expect(privateReleaseChat(store, { ...telegram, chat: "5353" })).toBe(false);
  expect(privateReleaseChat(store, { ...telegram, binding: 3, chat: "5353" })).toBe(false);
  expect(privateReleaseChat(store, { ...telegram, binding: 99 })).toBe(false);
  expect(privateReleaseChat(store, { channel: "slack", binding: 2, chat: "C0TEAM", approver: "alex" })).toBe(false);
  // Discord and Teams have no private-chat record to prove: the card isn't offered there.
  expect(privateReleaseChat(store, { channel: "discord", binding: 1, chat: "4242", approver: "alex" })).toBe(false);
  expect(privateReleaseChat(store, { channel: "teams", binding: 1, chat: "4242", approver: "alex" })).toBe(false);
});

describe("the complete terms renderer (contract)", () => {
  const terms = (): ReleaseTerms => ({
    version: 1, repo, packageVersion: "9.8.7", branch: "release-x", pr: 4321, base: "main", approvedSha: "a".repeat(40), approvedTree: "b".repeat(40),
    policy: { version: 1, rules: 1, carry: true, protectProject: false, protectedPaths: ["src/policy.ts", "docs/secret.md"], limits: { lines: 111, files: 22, churn: 333 }, unsandboxedCarry: true },
    grant: { id: 77, digest: "grant-digest-xyz" }, access: "sandboxed", expiresAt: "2026-10-28T12:00:00.000Z",
  });

  test("every release term and every scope term has a line", () => {
    for (const leaf of schemaLeaves(releaseTermsSchema)) expect(RELEASE_TERM_LABELS[leaf], leaf).toBeDefined();
    for (const key of Object.keys((scopeTermsSchema as unknown as { unwrap: () => { shape: Record<string, unknown> } }).unwrap().shape)) expect(Object.keys(SCOPE_TERM_LABELS), key).toContain(key);
    for (const key of ["budgetMicrousd", "candidate", "checks", "checkAccess", "agents", "title", "project", "filedBy"]) expect(Object.keys(SCOPE_TERM_LABELS)).toContain(key);
  });

  test("with every field set, each value is in the output", () => {
    store.createTask({ id: "full", title: "Every field", filedBy: { name: "alex", kind: "person" } }, NOW);
    store.placeTask(store.refFor("built-in", "full").id, repo, {}, NOW);
    propose(store, { taskId: "full", goal: "The goal words", outOfScope: "The exclusion words", touches: ["src/one.ts"], budgetMicrousd: 4_500_000, candidate,
      acceptance: [{ id: "c1", statement: "The statement words", how: null, evidence: ["check"] }], now: NOW });
    const scope = { ...store.getScope("full")!, releaseTerms: terms() };
    const text = approvalTermsOf(store, scope, { profile: () => "the permission words" }).map(line => `${line.label}: ${line.value}`).join("\n");
    for (const value of ["Every field", "project (", "alex", "The goal words", "The exclusion words", "src/one.ts", '"c1": "The statement words"', "claude · sonnet", "the permission words", "Checks:", process.platform === "win32" ? "Check access: sandboxed" : "Check access: Project checks can use this computer and the network.", "$4.50", candidate,
      repo, "9.8.7", "release-x", "#4321", "Base: main", "a".repeat(40), "b".repeat(40), "Carry later commits: yes", "Protected: the whole project: no", "src/policy.ts, docs/secret.md", "lines: 111", "files: 22", "churn: 333", "Carry when checks aren't sandboxed: yes", "77", "grant-digest-xyz", "Release check access: sandboxed", "2026-10-28T12:00:00.000Z"]) {
      expect(text, value).toContain(value);
    }
  });

  test("every input of the approval digest is in the terms: changing any one signed value changes the text too (0.9.73 review, finding 5)", () => {
    store.createTask({ id: "full", title: "Every field", filedBy: { name: "alex", kind: "person" } }, NOW);
    store.placeTask(store.refFor("built-in", "full").id, repo, {}, NOW);
    propose(store, { taskId: "full", goal: "The goal words", outOfScope: "The exclusion words", touches: ["src/one.ts"], budgetMicrousd: 4_500_000, candidate,
      acceptance: [{ id: "c1", statement: "The statement words", how: "advisory, never signed", evidence: ["check", "screenshot"] }], releaseTerms: terms(), now: NOW });
    const filed = store.getScope("full")!;
    const route = routeFromJson(filed.proposedRouteJson ?? null);
    expect(route).not.toBeNull();
    // Every optional setting a profile can seal, present, so each is varied too.
    const profile = { ...filed.profile!, readDeny: ["~/private"], machLookup: ["com.example.service"], checkAccess: "unsandboxed", fencePolicy: 2, timeoutKind: "idle" } as unknown as ExecutionProfile;
    const inputs = { scope: { goal: filed.goal, outOfScope: filed.outOfScope, touches: filed.touches, budgetMicrousd: filed.budgetMicrousd, acceptance: filed.acceptance,
      qualityMode: "standard" as QualityMode, candidate: filed.candidate ?? null, releaseTerms: filed.releaseTerms! }, profile, route: route! };
    type Inputs = typeof inputs;
    const digest = (one: Inputs) => digestOf(one.scope, one.profile, one.route);
    // Every input key taken from `one`, an absent one included (as undefined), never left over from the filed scope.
    const text = (one: Inputs) => termsText(approvalTermsOf(store, { ...filed, ...Object.fromEntries(Object.keys(inputs.scope).map(key => [key, (one.scope as Record<string, unknown>)[key]])),
      profile: one.profile, proposedRouteJson: JSON.stringify(one.route) } as typeof filed, { profile: permissionPlainWords }));
    // Each leaf of every input, changed in turn: a string gains a letter, a number one, a flag flips, a list gains an entry.
    const variants: { path: string; changed: Inputs }[] = [];
    const SEPARATORS = [": ", ", ", "; ", " (", ") ", "\n", '"', " · "];
    /** A copy of the inputs with each [path, value] set (undefined deletes the key). */
    const withSet = (label: string, changes: [(string | number)[], unknown][]) => {
      const changed = structuredClone(inputs) as Record<string | number, unknown>;
      for (const [path, next] of changes) {
        let at = changed;
        for (const key of path.slice(0, -1)) at = at[key] as Record<string | number, unknown>;
        if (next === undefined) delete at[path.at(-1)!]; else at[path.at(-1)!] = next;
      }
      variants.push({ path: label, changed: changed as unknown as Inputs });
    };
    const strings: { path: (string | number)[]; value: string }[] = [];
    const walk = (value: unknown, path: (string | number)[]): void => {
      const set = (next: unknown, label = path.join(".")) => withSet(label, [[path, next]]);
      // Every leaf (and list) also null, absent and empty, so each shape is told apart.
      // (A list entry is never absent: JSON has no holes.)
      if (path.length > 1) { set(null, `${path.join(".")}=null`); if (typeof path.at(-1) === "string") set(undefined, `${path.join(".")}=absent`); }
      if (Array.isArray(value)) {
        set([], `${path.join(".")}=[]`);
        set([...value, value.every(one => typeof one === "string") ? "extra" : structuredClone(value[0])]);
        if (value.length >= 2 && value.every(one => typeof one === "string")) set([`${value[0]}, ${value[1]}`, ...value.slice(2)], `${path.join(".")}=joined`);
        value.forEach((one, index) => walk(one, [...path, index]));
      }
      else if (value !== null && typeof value === "object") for (const [key, one] of Object.entries(value)) walk(one, [...path, key]);
      else if (typeof value === "string") {
        strings.push({ path, value });
        set(`${value}x`);
        set("", `${path.join(".")}=""`);
        for (const separator of SEPARATORS) set(`${value}${separator}x`, `${path.join(".")}+${JSON.stringify(separator)}`);
      }
      else if (typeof value === "number") set(value + 1);
      else if (typeof value === "boolean") set(!value);
      else set("set");
    };
    walk(inputs, []);
    // Field boundaries: text moved across the boundary between each two neighbouring strings, with every separator.
    for (const [index, a] of strings.entries()) {
      const b = strings[index + 1];
      if (b === undefined) continue;
      for (const separator of SEPARATORS) {
        withSet(`${a.path.join(".")}|${b.path.join(".")} left${JSON.stringify(separator)}`, [[a.path, `${a.value}${separator}moved`], [b.path, b.value]]);
        withSet(`${a.path.join(".")}|${b.path.join(".")} right${JSON.stringify(separator)}`, [[a.path, a.value], [b.path, `moved${separator}${b.value}`]]);
      }
    }
    variants.push({ path: "scope.qualityMode=strict", changed: { ...inputs, scope: { ...inputs.scope, qualityMode: "strict" } } });
    // Values that could read alike: a comma inside one entry against two entries, a line break against a space, the
    // literal word "none" against nothing, a semicolon or parenthesis inside a criterion, a number-like string.
    const tricky = (path: string, change: (one: Inputs) => void) => { const changed = structuredClone(inputs); change(changed); variants.push({ path, changed }); };
    tricky("touches=[a, b]", one => { one.scope.touches = ["src/a.ts, src/b.ts"]; });
    tricky("touches=a,b", one => { one.scope.touches = ["src/a.ts", "src/b.ts"]; });
    tricky("touches=[]", one => { one.scope.touches = []; });
    tricky("touches=any", one => { one.scope.touches = ["any file in the project"]; });
    tricky("goal=newline", one => { one.scope.goal = "Ship it\nCarefully"; });
    tricky("goal=space", one => { one.scope.goal = "Ship it Carefully"; });
    tricky("goal=escaped", one => { one.scope.goal = "Ship it\\nCarefully"; });
    tricky("outOfScope=none", one => { one.scope.outOfScope = "none"; });
    tricky("outOfScope=null", one => { one.scope.outOfScope = null; });
    tricky("outOfScope=quoted none", one => { one.scope.outOfScope = "\"none\""; });
    tricky("statement=semicolon", one => { one.scope.acceptance = [{ ...one.scope.acceptance[0]!, statement: "It works (evidence: check); c2: it ships" }]; });
    tricky("statement=two", one => { one.scope.acceptance = [{ ...one.scope.acceptance[0]!, statement: "It works" }, { id: "c2", statement: "it ships", how: null, evidence: ["check"] }]; });
    tricky("readDeny=comma", one => { (one.profile as { readDeny: string[] }).readDeny = ["~/a, ~/b"]; });
    tricky("readDeny=two", one => { (one.profile as { readDeny: string[] }).readDeny = ["~/a", "~/b"]; });
    tricky("candidate=number", one => { one.scope.candidate = "12"; });
    // The round-2 review's own pairs.
    tricky("criterion id c1, statement Ready: ship", one => { one.scope.acceptance = [{ ...one.scope.acceptance[0]!, id: "c1", statement: "Ready: ship" }]; });
    tricky("criterion id c1: Ready, statement ship", one => { one.scope.acceptance = [{ ...one.scope.acceptance[0]!, id: "c1: Ready", statement: "ship" }]; });
    tricky("protect project, paths a", one => { one.scope.releaseTerms = { ...one.scope.releaseTerms, policy: { ...one.scope.releaseTerms.policy, protectProject: true, protectedPaths: ["src/a.ts"] } }; });
    tricky("protect project, paths b", one => { one.scope.releaseTerms = { ...one.scope.releaseTerms, policy: { ...one.scope.releaseTerms.policy, protectProject: true, protectedPaths: ["src/b.ts"] } }; });
    tricky("outOfScope empty", one => { one.scope.outOfScope = ""; });
    tricky("unsandboxedCarry absent", one => { const { unsandboxedCarry: _gone, ...policy } = one.scope.releaseTerms.policy; one.scope.releaseTerms = { ...one.scope.releaseTerms, policy }; });
    tricky("unsandboxedCarry false", one => { one.scope.releaseTerms = { ...one.scope.releaseTerms, policy: { ...one.scope.releaseTerms.policy, unsandboxedCarry: false } }; });
    tricky("budget 9007199254740990", one => { one.scope.budgetMicrousd = 9_007_199_254_740_990; });
    tricky("budget 9007199254740991", one => { one.scope.budgetMicrousd = 9_007_199_254_740_991; });
    // Lookalike letters from other scripts and direction marks: never plain, so never alike.
    tricky("outOfScope=cyrillic none", one => { one.scope.outOfScope = "n\u043ene"; });
    tricky("goal=latin", one => { one.scope.goal = "Pay the invoice"; });
    tricky("goal=greek lookalike", one => { one.scope.goal = "P\u03b1y the invoice"; });
    tricky("goal=rtl override", one => { one.scope.goal = "Pay \u202eeciovni eht"; });
    const seen = new Map<string, { digest: string; path: string }>([[text(inputs), { digest: digest(inputs), path: "original" }]]);
    const before = { digest: digest(inputs), text: text(inputs) };
    let signed = 0;
    let skipped = 0;
    for (const { path, changed } of variants) {
      // A shape the signer itself can't take (a null goal, say) can't be signed, so it can't be shown either.
      let signedAs: string, shown: string;
      // Release terms are read through their schema before anything signs them: a shape it refuses is never signed.
      if (changed.scope.releaseTerms !== undefined && changed.scope.releaseTerms !== null && !releaseTermsSchema.safeParse(changed.scope.releaseTerms).success) { skipped += 1; continue; }
      try { signedAs = digest(changed); shown = text(changed); } catch { skipped += 1; continue; }
      if (signedAs !== before.digest) signed += 1;
      // Two different signed inputs never read the same.
      const other = seen.get(shown);
      if (other !== undefined) expect(other.digest, `${path} reads like ${other.path}`).toBe(signedAs);
      else seen.set(shown, { digest: signedAs, path });
    }
    // The profile's read denies and the evidence each criterion needs are among them (the review's two examples).
    expect(variants.some(one => one.path.startsWith("profile.readDeny"))).toBe(true);
    expect(variants.some(one => one.path.includes("acceptance.0.evidence"))).toBe(true);
    // The round-2 review's pairs, each told apart by name.
    const named = (label: string) => text(variants.find(one => one.path === label)!.changed);
    for (const [a, b] of [["criterion id c1, statement Ready: ship", "criterion id c1: Ready, statement ship"], ["protect project, paths a", "protect project, paths b"],
      ["outOfScope empty", "outOfScope=null"], ["unsandboxedCarry absent", "unsandboxedCarry false"], ["budget 9007199254740990", "budget 9007199254740991"]] as const) {
      expect(named(a), `${a} / ${b}`).not.toBe(named(b));
    }
    expect(signed).toBeGreaterThan(400);
    expect(skipped).toBeLessThan(variants.length / 4);
    // Unnamed paths are no limit, said so.
    expect(text({ ...inputs, scope: { ...inputs.scope, touches: [] } })).toContain("Paths it may touch: any file in the project");
    // Ordinary values stay plain; only an ambiguous one is quoted.
    expect(before.text).toContain("Paths it may touch: src/one.ts");
    expect(text({ ...inputs, scope: { ...inputs.scope, touches: ["any file in the project"] } })).toContain('Paths it may touch: "any file in the project"');
    expect(text({ ...inputs, scope: { ...inputs.scope, outOfScope: "none" } })).toContain('Not in scope: "none"');
    // Non-ASCII is quoted and \u-escaped: a Cyrillic "nоne", an RTL override, a Greek lookalike.
    expect(text({ ...inputs, scope: { ...inputs.scope, outOfScope: "n\u043ene" } })).toContain('Not in scope: "n\\u043ene"');
    const rtl = text({ ...inputs, scope: { ...inputs.scope, goal: "Pay \u202eeciovni eht" } });
    expect(rtl).toContain('Goal: "Pay \\u202eeciovni eht"');
    expect(rtl).not.toContain("\u202e");
    expect(text({ ...inputs, scope: { ...inputs.scope, goal: "P\u03b1y the invoice" } })).not.toBe(text({ ...inputs, scope: { ...inputs.scope, goal: "Pay the invoice" } }));
    expect(text({ ...inputs, scope: { ...inputs.scope, goal: "P\u03b1y the invoice" } })).toContain('Goal: "P\\u03b1y the invoice"');
  });

  test.each([...Object.keys(SCOPE_TERM_LABELS).filter(key => ["outOfScope", "acceptance", "budgetMicrousd", "candidate"].includes(key)), "release"])("with %s omitted, the line says none rather than dropping", omitted => {
    store.createTask({ id: "sparse", title: "Sparse" }, NOW);
    store.placeTask(store.refFor("built-in", "sparse").id, repo, {}, NOW);
    propose(store, { taskId: "sparse", goal: "Only a goal", now: NOW });
    const scope = store.getScope("sparse")!;
    const lines = approvalTermsOf(store, scope, { profile: () => null });
    const keys = omitted === "release" ? lines.filter(line => line.key.startsWith("release.")).map(line => line.key) : [omitted];
    for (const key of keys) expect(lines.find(line => line.key === key), key).toMatchObject({ value: "none" });
    expect(lines.filter(line => !/^(profile|route)\b/.test(line.key)).length).toBe(Object.keys(SCOPE_TERM_LABELS).length + schemaLeaves(releaseTermsSchema).length);
  });
});
