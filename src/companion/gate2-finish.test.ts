import { changeCheckoutOnWrite, endedCheckout } from "../../test/ended-checkout.js";
import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assignmentOf } from "../assignment.js";
import { LAND_INTENT, LAND_SETTLED, landingOf } from "../local-landing.js";
import { MERGE_PROVED_ACTION, MERGED_ACTION, MERGED_ELSEWHERE_ACTION, pullRequestViewOf } from "../pull-request-flow.js";
import { addApprover } from "../scope.js";
import { createCompanionActions, PHONE_MERGE_OFF } from "./actions.js";
import { setOwnerMode } from "../owner-mode.js";
import { run as execRun } from "../exec.js";
import { revokePairedDeviceRecord, getPasskeyChallenge } from "./store.js";
import type { PublishExec } from "../publish.js";
import type { DecideDeckRead } from "../decide-deck-types.js";
import { createCompanionReads } from "./reads.js";
import { quickVerifyKey } from "../check-levels.js";
import { phoneFinishOf } from "./finish.js";
import { DEVICE_1, DEVICE_2, REPO, createSimulatedPasskey, buildAssertionPayload, evidenceRoot, store, now, principal, actions, runtime, alexToken, pairDevice, enrollKey, seedReviewableResult, seedPullRequest, userHandle, accepted, mainHead } from "../../test/gate2-world.js";
import { useOwnEngine } from "../../test/own-engine.js";

// Finishing from the phone (Open pull request, Land, Merge): the challenge carries the terms the phone shows, read with
// the binding. A changed target is refused. A viewer or removed phone gets nothing.
describe("Finish from the phone: Open pull request, Land, Merge", () => {
  useOwnEngine();
  const gh = (headSha: string, merges: string[]): PublishExec => async (_cmd, args) => {
    const joined = args.join(" ");
    if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
    return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merges.length > 0 ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: "main",
      url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merges.length > 0 ? { oid: "c".repeat(40) } : null,
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
  };

  test("a session confirms ordinary landing, undo, merge and publication only on the reviewed terms", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const task = "session-land";
    const land = await accepted(task, key);
    endedCheckout(store, land.runId, evidenceRoot);
    const unlock = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(principal, { coverage: 1, challenge: unlock.challenge, assertion: buildAssertionPayload(key, unlock.challenge, userHandle()) });
    const proof = (challenge: string) => ({ challenge, useFreshSession: true, idempotencyKey: randomUUID() });
    // Changes in protection do not revoke pairing. A confirmation for a different
    // action must still fail before changing the checkout or publishing.
    const restricted = async (taskId: string, run: number, act: () => unknown) => {
      const protect = (protectProject: boolean) => store.setApprovalRules(REPO, { notRequester: false, protectProject, protectedPaths: [] }, "alex", now);
      protect(true);
      await expect(act()).rejects.toThrow();
      protect(false);
      const terms = JSON.stringify({ version: 1, purpose: "release-check", repo: REPO, packageVersion: "1.0.0",
        branch: "release-1", pr: 42, base: "main", approvedSha: "a".repeat(40), approvedTree: "b".repeat(40),
        grant: { id: 1, digest: "grant" }, access: "sandboxed" });
      const change = store.handle.prepare("UPDATE task_scope SET release_check_json=? WHERE task_id=?");
      change.run(terms, taskId);
      expect(store.getScope(taskId)?.releaseCheck?.purpose).toBe("release-check");
      await expect(act()).rejects.toThrow();
      change.run(null, taskId);
      const prior = store.proofAcceptance(run);
      store.acceptProof(run, "alex", "Exception", now);
      await expect(act()).rejects.toThrow();
      if (prior) store.acceptProof(run, prior.approver, prior.note, new Date(prior.acceptedAt));
      else store.handle.prepare("DELETE FROM proof_acceptance WHERE run=?").run(run);
    };
    const before = mainHead();
    execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "elsewhere"]);
    for (const undo of [false, true]) {
      const ch = await actions.approvalChallenge(principal, { verb: "land", task, undo, into: "main" }) as { challenge: string; binding: { planKey: string } };
      expect(ch).toMatchObject({ sessionEligible: true });
      await restricted(task, land.runId, () => actions.taskLand(principal, { task, undo, into: "main", key: ch.binding.planKey, ...proof(unlock.challenge) }));
      const request = { task, undo, into: "main", key: ch.binding.planKey, ...proof(ch.challenge) };
      if (!undo) {
        const restore = changeCheckoutOnWrite(store, land.runId, evidenceRoot);
        try { await expect(actions.taskLand(principal, request)).rejects.toThrow(/try again/i); }
        finally { restore(); }
        let stop: (() => void) | undefined;
        const unsubscribe = store.onCommit(() => {
          if (!stop && store.handle.prepare("SELECT id FROM action_ledger WHERE action=? AND run_id=?").get(LAND_INTENT, land.runId)) {
            stop = changeCheckoutOnWrite(store, land.runId, evidenceRoot);
          }
        });
        try { await expect(actions.taskLand(principal, request)).rejects.toThrow(/try again/i); }
        finally { unsubscribe(); stop?.(); }
        expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE action=? AND run_id=? ORDER BY id DESC LIMIT 1").get(LAND_SETTLED, land.runId)?.["outcome"]).toMatch(/:refused$/);
        const fresh = await actions.approvalChallenge(principal, { verb: "land", task, undo, into: "main" }) as { challenge: string; binding: { planKey: string } };
        Object.assign(request, { key: fresh.binding.planKey }, proof(fresh.challenge));
      }
      expect(await actions.taskLand(principal, request)).toMatchObject({ landed: true });
    }
    expect(execFileSync("git", ["-C", REPO, "diff", before, "main"]).length).toBe(0);
    execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);
    const { runId, headSha } = seedReviewableResult("session-ship");
    seedPullRequest("session-ship", runId, headSha);
    const merges: string[] = [];
    let moved = "";
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: async (cmd, args, opts) => {
      const result = await gh(headSha, merges)(cmd, args, opts);
      if (moved && result.stdout) result.stdout = JSON.stringify({ ...JSON.parse(result.stdout), [moved]: "a".repeat(40) });
      return result;
    } });
    const merge = async (anyway = false) => {
      const ch = await ship.approvalChallenge(principal, { verb: "ship", runId, anyway: false }) as { challenge: string };
      return () => ship.taskShip(principal, { runId, anyway, ...proof(ch.challenge) });
    };
    await expect((await merge(true))()).rejects.toThrow();
    const act = await merge();
    await restricted("session-ship", runId, () => ship.taskShip(principal, { runId, ...proof(unlock.challenge) }));
    for (moved of ["baseRefName", "headRefOid"]) await expect(act()).rejects.toThrow();
    moved = "";
    expect(merges).toHaveLength(0);
    expect(await act()).toMatchObject({ shipped: true });
    expect(merges).toHaveLength(1);
    const pub = { task: "session-publish", ...seedReviewableResult("session-publish"), publish: true };
    store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main",
      capabilities: ["push-branch", "open-pr"], selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
    const ch = await actions.approvalChallenge(principal, { verb: "accept", ...pub }) as { challenge: string };
    const publish = () => actions.taskAccept(principal, { ...pub, ...proof(ch.challenge) });
    await restricted(pub.task, pub.runId, () => actions.taskAccept(principal, { ...pub, ...proof(unlock.challenge) }));
    expect(store.publicationForRun(pub.runId)).toBeNull();
    expect(await publish()).toMatchObject({ published: true });
  });

  test("a pull request that can merge now is a decision card, bound to its commit; paired approvers can act without another unlock", async () => {
    const reads = createCompanionReads({ runtime: { ...runtime, workAccess: () => ({ principal: "operator", repos: null, includeUnplaced: true, viewer: null }) },
      readWorkRows: async () => null, workspaceLabel: () => "Studio Mac", toolrollVersion: "0.9.266" });
    const cards = async () => (await reads.decideDeck!(principal, {}) as DecideDeckRead).cards.filter(card => card.kind === "merge");
    const { runId, headSha } = seedReviewableResult("t-merge-card");
    seedPullRequest("t-merge-card", runId, headSha);
    const publication = store.publicationForRun(runId)!;
    expect(await cards(), "its checks haven't passed").toEqual([]);
    store.recordPublicationCheckState(publication.id, "passing", now);
    const main = { actKind: "merge", label: "Merge", taskId: "t-merge-card", runId, digest: headSha, source: "main" };
    expect(await cards()).toMatchObject([{ chip: "Ready to merge", familyStamp: expect.any(String), size: "1 file, +1 −1", swipeAllowed: true, blockCode: null, mainChoice: { ...main, opensPrompt: "none" } }]);

    const key = createSimulatedPasskey();
    await enrollKey(key);
    const unlock = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(principal, { coverage: 1, challenge: unlock.challenge, assertion: buildAssertionPayload(key, unlock.challenge, userHandle()) });
    expect(await cards()).toMatchObject([{ swipeAllowed: true, mainChoice: { ...main, opensPrompt: "none" }, otherChoices: [{ actKind: "send-back-result", opensPrompt: "note", runId }] }]);
    store.setApprovalRules(REPO, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", now);
    expect(await cards()).toMatchObject([{ swipeAllowed: true, mainChoice: { opensPrompt: "none" } }]);
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: [] }, "alex", now);

    // Waiting for its full check (only "merge anyway" would do), merging already, or merging by itself: no card.
    const check = store.handle.prepare("UPDATE run_check SET status = ? WHERE run = ?");
    check.run("failed", runId);
    expect(await cards()).toEqual([]);
    check.run("passed", runId);
    expect(await cards()).toHaveLength(1);
    store.handle.prepare("UPDATE publication_grant SET merge_when_green = 1").run();
    expect(await cards()).toEqual([]);
    store.handle.prepare("UPDATE publication_grant SET merge_when_green = 0").run();
    store.handle.prepare("INSERT INTO merge_in_flight (publication, task_ref, token, by, at) VALUES (?, ?, 'x', 'alex', ?)").run(publication.id, publication.taskRef, now.toISOString());
    expect(await cards()).toEqual([]);
    store.handle.prepare("DELETE FROM merge_in_flight").run();
    expect(await cards()).toHaveLength(1);

    // What the merge itself refuses is no card either.
    const never = async (why: string, make: string, undo: string) => {
      store.handle.exec(make);
      expect(await cards(), why).toEqual([]);
      store.handle.exec(undo);
      expect(await cards(), why).toHaveLength(1);
    };
    await never("the project publishes to another repository now", "UPDATE publication_grant SET github_repo = github_repo || '-moved'", "UPDATE publication_grant SET github_repo = replace(github_repo, '-moved', '')");
    store.holdOwned({ taskRef: publication.taskRef, ownerKind: "operator", ownerId: "project-delete:1", reason: "Deleting the project", until: null }, now);
    expect(await cards(), "its project is being deleted").toEqual([]);
    store.handle.exec("DELETE FROM hold");
    await never("a release approved it by itself", "UPDATE task_scope SET approval_basis = 'auto-green' WHERE task_id = 't-merge-card'", "UPDATE task_scope SET approval_basis = NULL WHERE task_id = 't-merge-card'");
    await never("a Flexible Ship merges it", "UPDATE task_ref SET filed_via = 'flexible:x' WHERE external_id = 't-merge-card'", "UPDATE task_ref SET filed_via = NULL WHERE external_id = 't-merge-card'");
  });

  test("paired landing, recovery and undo require the current plan in both modes", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    type Landing = { challenge: string; sessionEligible?: boolean; binding: { planKey: string }; terms: { kind: string } };
    const unlock = async () => {
      const ch = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
      await actions.passkeyUnlock(principal, { coverage: 1, challenge: ch.challenge, assertion: buildAssertionPayload(key, ch.challenge, userHandle()) });
    };
    const look = async (task: string, undo = false) => await actions.approvalChallenge(principal, { verb: "land", task, undo }) as Landing;
    const act = (task: string, ch: Landing, live: boolean, undo = false, server = actions) => server.taskLand(principal, { task, undo, key: ch.binding.planKey, challenge: ch.challenge,
      idempotencyKey: randomUUID(), ...(live ? { assertion: buildAssertionPayload(key, ch.challenge, userHandle()) } : { useFreshSession: true }) });
    const file = () => readFileSync(join(REPO, "src/auth.ts"), "utf8");
    const refused = async (task: string, ch: Landing, undo = false) => {
      const before = mainHead();
      await expect(act(task, { ...ch, binding: { planKey: "stale" } }, false, undo)).rejects.toMatchObject({ code: "changed" });
      expect(mainHead()).toBe(before);
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    };

    // A stale plan is refused even after a mode switch.
    const task = "t-secure-files";
    await accepted(task, key);
    await unlock();
    setOwnerMode(store, "fast", "alex", now);
    const first = await look(task);
    expect(first.sessionEligible).toBe(true);
    setOwnerMode(store, "secure", "alex", now);
    await refused(task, first);
    expect(file()).toBe("old\n");
    const secure = await look(task);
    expect(secure.sessionEligible).toBe(true);
    const interrupted = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", git: async (cmd, args, opts) => {
      if (args.includes("read-tree") || args.some(arg => arg.startsWith("toolroll: rollback land"))) throw Error("interrupted");
      return execRun(cmd, args, opts);
    } });
    await expect(act(task, secure, true, false, interrupted)).rejects.toThrow();
    const recover = await look(task);
    expect(recover.terms.kind).toBe("complete");
    expect(recover.sessionEligible).toBe(true);
    await refused(task, recover);
    expect(file()).toBe("old\n");
    expect(await act(task, recover, true)).toMatchObject({ landed: true });
    expect(file()).toBe("new\n");
    execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "elsewhere"]);
    const undo = await look(task, true);
    expect(undo.sessionEligible).toBe(true);
    await refused(task, undo, true);
    expect(await act(task, undo, true, true)).toMatchObject({ landed: true, mode: "ref" });
    execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);

    await accepted("t-fast-files", key);
    await unlock();
    setOwnerMode(store, "fast", "alex", now);
    const fast = await look("t-fast-files");
    expect(fast.sessionEligible).toBe(true);
    expect(await act("t-fast-files", fast, false)).toMatchObject({ landed: true, mode: "files" });
    expect(file()).toBe("new\n");
  });

  test("a land challenge carries the console's landing lines with its binding; a plan that moved on is refused as changed and lands nothing", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { headSha } = await accepted("t-fin-land", key);
    const ch = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })) as {
      challenge: string; binding: { planKey: string; into: string | null; undo: boolean }; freshApproved: boolean;
      terms: { kind: string; title: string; branch: string; commit: string | null; onto: string; checks: string; lines: string[] } };
    expect(ch.freshApproved).toBe(false);
    expect(ch.terms).toMatchObject({ kind: "land", title: "Land on main", branch: "main", onto: mainHead(), checks: "passed", handoff: false });
    expect(ch.terms.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(ch.terms.lines[0]).toMatch(/^Lands 1 commit on main: src\/auth\.ts/);
    // The project's checks change after the phone read the plan: its key no longer matches.
    store.setVerifyCommand({ repo: quickVerifyKey(REPO), command: "quick-check", timeoutMs: 5_000, approvedBy: "alex" }, now);
    const before = mainHead();
    await expect(actions.taskLand(principal, { task: "t-fin-land", key: ch.binding.planKey, challenge: ch.challenge, idempotencyKey: randomUUID(),
      assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toMatchObject({ code: "changed" });
    expect(mainHead()).toBe(before);
    expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    // A new look binds the new plan, and that one lands.
    const again = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })) as { challenge: string; binding: { planKey: string } };
    expect(again.binding.planKey).not.toBe(ch.binding.planKey);
    const act = () => actions.taskLand(principal, { task: "t-fin-land", key: again.binding.planKey, challenge: again.challenge,
      idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, again.challenge, userHandle()) });
    const file = join(REPO, "src", "auth.ts");
    writeFileSync(file, "mine\n");
    await expect(act()).rejects.toThrow(/src\/auth\.ts/);
    execFileSync("git", ["-C", REPO, "update-index", "--assume-unchanged", "src/auth.ts"]);
    await expect(actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })).rejects.toThrow(/src\/auth\.ts/);
    execFileSync("git", ["-C", REPO, "update-index", "--no-assume-unchanged", "src/auth.ts"]);
    expect(readFileSync(file, "utf8")).toBe("mine\n");
    expect(mainHead()).toBe(before);
    expect(getPasskeyChallenge(store.handle, again.challenge)?.consumedAt).toBeNull();
    writeFileSync(file, "old\n");
    const second = pairDevice(DEVICE_2, "alex");
    const reviewed = (await actions.approvalChallenge(second, { verb: "land", task: "t-fin-land" })) as typeof ch;
    expect(reviewed.binding.planKey).toBe(again.binding.planKey);
    expect(await act()).toMatchObject({ ok: true, landed: true, branch: "main", mode: "files", commit: reviewed.terms.commit });
    expect(mainHead()).toBe(reviewed.terms.commit);
    expect(execFileSync("git", ["-C", REPO, "rev-parse", "main^"]).toString().trim()).toBe(before);
    expect(execFileSync("git", ["-C", REPO, "diff", headSha, "main"]).length).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(await actions.taskLand(second, { task: "t-fin-land", key: reviewed.binding.planKey, challenge: reviewed.challenge,
      idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, reviewed.challenge, userHandle()) }))
      .toMatchObject({ replayed: true, commit: mainHead() });
    await expect(actions.approvalChallenge(principal, { verb: "land", task: "t-fin-land" })).rejects.toThrow(/already landed/);
    expect(getPasskeyChallenge(store.handle, again.challenge)?.consumedAt).not.toBeNull();
  });

  test("a checked-out branch that diverged after review stays untouched", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const task = "t-diverged";
    await accepted(task, key);
    const ch = await actions.approvalChallenge(principal, { verb: "land", task }) as { challenge: string; binding: { planKey: string } };
    execFileSync("git", ["-C", REPO, "commit", "-q", "--allow-empty", "-m", "other work"]);
    const moved = mainHead();
    await expect(actions.taskLand(principal, { task, key: ch.binding.planKey, challenge: ch.challenge,
      idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toThrow(/moved/);
    expect(mainHead()).toBe(moved);
    expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
  });

  test("a merge challenge carries the bound pull request, head and method; a method that changed is refused as changed and merges nothing", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-ship");
    seedPullRequest("t-fin-ship", runId, headSha);
    const merges: string[] = [];
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
    const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; freshApproved: boolean;
      terms: { kind: string; title: string; pr: number; head: string; method: string; base: string | null; lines: string[] } };
    expect(ch.freshApproved).toBe(false);
    expect(ch.terms).toMatchObject({ kind: "merge", title: "Merge pull request #42", pr: 42, head: headSha, method: "squash", base: "main",
      lines: ["Squash-merges PR #42 into main and deletes its branch."] });
    // The project's merge method changes after the phone read it: the signed method is no longer the one that would run.
    store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"],
      selector: "ours", draft: false, grantedBy: "alex", merge: true, mergeMethod: "merge", mergeDeleteBranch: false }, now);
    await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
      .rejects.toMatchObject({ code: "changed" });
    expect(merges).toEqual([]);
    expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
  });

  test("Codex R1 #1: a publish binds where it opens; a destination changed after the challenge is refused as changed, publishes nothing, consumes nothing", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, receiptDigest } = seedReviewableResult("t-fin-pub");
    const grant = (base: string, githubRepo = "ap9000/toolroll") => store.savePublicationGrant({ repo: REPO, githubRepo, remote: "origin", headPrefix: "toolroll/", base,
      capabilities: ["push-branch", "open-pr"], selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
    grant("main");
    const ch = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-fin-pub", runId, receiptDigest, publish: true, forceFresh: true })) as {
      challenge: string; binding: { destination: { githubRepo: string; base: string; remote: string } | null }; terms: { target: string; lines: string[] } };
    expect(ch.binding.destination).toMatchObject({ githubRepo: "ap9000/toolroll", remote: "origin", base: "main" });
    expect(ch.terms.target).toBe("ap9000/toolroll into main");
    for (const moved of [() => grant("release"), () => grant("main", "someone-else/toolroll")]) {
      moved();
      await expect(actions.taskAccept(principal, { task: "t-fin-pub", runId, receiptDigest, publish: true, challenge: ch.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).rejects.toMatchObject({ code: "changed" });
      expect(store.publicationForRun(runId)).toBeNull();
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
      expect(assignmentOf(store, "t-fin-pub", now, { principal: "operator", repos: [REPO] }, evidenceRoot)?.state).toBe("ready-to-check");
    }
    // The same destination as shown publishes there.
    grant("main");
    const again = (await actions.approvalChallenge(principal, { verb: "accept", task: "t-fin-pub", runId, receiptDigest, publish: true, forceFresh: true })) as { challenge: string };
    expect(await actions.taskAccept(principal, { task: "t-fin-pub", runId, receiptDigest, publish: true, challenge: again.challenge, idempotencyKey: randomUUID(),
      assertion: buildAssertionPayload(key, again.challenge, userHandle()) })).toMatchObject({ accepted: true, published: true });
    expect(store.publicationForRun(runId)).toMatchObject({ githubRepo: "ap9000/toolroll", base: "main" });
  });

  test("Codex R1 #2: a merge binds the pull request's base as GitHub reads it; a base retargeted after the challenge is refused as changed and merges nothing", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-base");
    seedPullRequest("t-fin-base", runId, headSha);
    let base = "develop";
    const merges: string[] = [];
    const exec: PublishExec = async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
      return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merges.length > 0 ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: base,
        url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merges.length > 0 ? { oid: "c".repeat(40) } : null,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
    };
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
    // The base shown and signed is GitHub's (develop), not the one recorded when the pull request opened (main).
    const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; binding: { base: string; githubRepo: string }; terms: { base: string; lines: string[] } };
    expect(ch.binding).toMatchObject({ base: "develop", githubRepo: "ap9000/toolroll" });
    expect(ch.terms.base).toBe("develop");
    expect(ch.terms.lines).toEqual(["Squash-merges PR #42 into develop and deletes its branch."]);
    // Retargeted on GitHub after the person looked: refused as a change, nothing merges, nothing is consumed.
    base = "main";
    await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
      .rejects.toMatchObject({ code: "changed" });
    expect(merges).toEqual([]);
    expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).toBeNull();
    // Read again, the new base is what is signed, and it merges.
    const again = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string; binding: { base: string } };
    expect(again.binding.base).toBe("main");
    expect(await ship.taskShip(principal, { runId, challenge: again.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, again.challenge, userHandle()) }))
      .toMatchObject({ shipped: true });
    expect(merges).toHaveLength(1);
    expect(merges[0]).toContain(`--match-head-commit ${headSha}`);
  });

  test("Codex R1 #2: a base GitHub changed between its fresh read and the merge is reported as merged elsewhere, never as this merge", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-race");
    seedPullRequest("t-fin-race", runId, headSha);
    let merged = false;
    const exec: PublishExec = async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("pr merge")) { merged = true; return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
      return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: headSha, baseRefName: merged ? "release" : "main",
        url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: merged ? { oid: "c".repeat(40) } : null,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
    };
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
    const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
    await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
      .rejects.toMatchObject({ code: "merged_elsewhere", message: expect.stringContaining("It merged into release, not main") });
    // Codex R2 C: kept on the task as a merge that happened and needs a person, never as this merge.
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGED_ELSEWHERE_ACTION)).toEqual({ outcome: "needs-person" });
    expect(pullRequestViewOf(store, runId)).toMatchObject({ state: "failed", label: "Merged into another branch", mergeCommit: null, canMerge: false });
  });

  test("Codex R2 A: Merge from the phone is off: the challenge and the merge are refused before anything reaches GitHub", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-off");
    seedPullRequest("t-fin-off", runId, headSha);
    const calls: string[] = [];
    const exec: PublishExec = async (_cmd, args) => { calls.push(args.join(" ")); return { timedOut: false, notFound: false, code: 0, stdout: "{}", stderr: "" }; };
    const off = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", publishExec: exec });
    await expect(off.approvalChallenge(principal, { verb: "ship", runId })).rejects.toMatchObject({ code: "refused", message: PHONE_MERGE_OFF });
    await expect(off.taskShip(principal, { runId, challenge: "x", idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, "x", userHandle()) }))
      .rejects.toMatchObject({ code: "refused", message: PHONE_MERGE_OFF });
    expect(calls).toEqual([]);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGE_PROVED_ACTION)).toEqual({ n: 0 });
  });

  test("Codex R2 B: a pull request retargeted and merged by someone else after the challenge is never reported or recorded as this merge", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-taken");
    seedPullRequest("t-fin-taken", runId, headSha);
    let view = { state: "OPEN", base: "main", head: headSha };
    const merges: string[] = [];
    const exec: PublishExec = async (_cmd, args) => {
      const joined = args.join(" ");
      if (joined.includes("pr merge")) { merges.push(joined); return { timedOut: false, notFound: false, code: 0, stdout: "", stderr: "" }; }
      return { timedOut: false, notFound: false, code: 0, stdout: JSON.stringify({ state: view.state, isDraft: false, headRefOid: view.head, baseRefName: view.base,
        url: "https://github.com/ap9000/toolroll/pull/42", mergeCommit: view.state === "MERGED" ? { oid: "d".repeat(40) } : null,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }), stderr: "" };
    };
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: exec });
    for (const [taken, words] of [[{ state: "MERGED", base: "release", head: headSha }, "It merged into release, not main"],
      [{ state: "MERGED", base: "main", head: "e".repeat(40) }, "It merged at eeeeeee, not the approved"]] as const) {
      view = { state: "OPEN", base: "main", head: headSha };
      const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
      view = { ...taken };
      await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
        .rejects.toMatchObject({ code: "merged_elsewhere", message: expect.stringContaining(words) });
      expect(merges).toEqual([]);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE run_id = ? AND action = ?").get(runId, MERGED_ACTION)).toEqual({ n: 0 });
      expect(pullRequestViewOf(store, runId)).toMatchObject({ state: "failed", label: "Merged into another branch", mergeCommit: null });
    }
  });

  test("paired landing, merge and publication reject stale review terms", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    await accepted("t-fin-lease-land", key);
    const unlockCh = (await actions.approvalChallenge(principal, { verb: "unlock" })) as { challenge: string };
    expect(await actions.passkeyUnlock(principal, { challenge: unlockCh.challenge, assertion: buildAssertionPayload(key, unlockCh.challenge, userHandle()) })).toMatchObject({ unlocked: true });
    const landCh = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-lease-land" })) as { challenge: string; freshApproved: boolean; binding: { planKey: string } };
    expect(landCh).toMatchObject({ freshApproved: false });
    expect(landCh.challenge).not.toBe("");
    const before = mainHead();
    await expect(actions.taskLand(principal, { task: "t-fin-lease-land", key: "stale", idempotencyKey: randomUUID(), useFreshSession: true }))
      .rejects.toMatchObject({ code: "changed" });
    expect(mainHead()).toBe(before);
    expect(landingOf(store, "t-fin-lease-land")).toBeNull();

    const { runId: shipRun, headSha } = seedReviewableResult("t-fin-lease-ship");
    seedPullRequest("t-fin-lease-ship", shipRun, headSha);
    const merges: string[] = [];
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
    const shipCh = (await ship.approvalChallenge(principal, { verb: "ship", runId: shipRun })) as { challenge: string; freshApproved: boolean };
    expect(shipCh).toMatchObject({ freshApproved: false });
    expect(shipCh.challenge).not.toBe("");
    await expect(ship.taskShip(principal, { runId: shipRun, challenge: landCh.challenge, idempotencyKey: randomUUID(), useFreshSession: true })).rejects.toMatchObject({ code: "changed" });
    expect(merges).toEqual([]);
    const { runId, receiptDigest } = seedReviewableResult("t-fin-lease-pub");
    await expect(ship.taskAccept(principal, { task: "t-fin-lease-pub", runId, receiptDigest: receiptDigest + "stale", publish: true, idempotencyKey: randomUUID(), useFreshSession: true }))
      .rejects.toMatchObject({ code: "refused" });
  });

  test("a viewer's phone and a removed phone can't land or merge, or even read the terms", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const { runId, headSha } = seedReviewableResult("t-fin-who");
    seedPullRequest("t-fin-who", runId, headSha);
    const merges: string[] = [];
    const ship = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", phoneMerge: true, publishExec: gh(headSha, merges) });
    expect(addApprover(store, "vic", now, { name: "alex", token: alexToken }).ok).toBe(true);
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run("vic");
    const viewer = pairDevice(DEVICE_2, "vic");
    await expect(ship.approvalChallenge(viewer, { verb: "ship", runId })).rejects.toMatchObject({ code: "refused" });
    await expect(ship.approvalChallenge(viewer, { verb: "land", task: "t-fin-who" })).rejects.toMatchObject({ code: "refused" });
    await expect(ship.taskShip(viewer, { runId, challenge: "x", idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, "x", userHandle()) }))
      .rejects.toMatchObject({ code: "refused" });
    // The approver's own challenge, then the phone is removed before the passkey is used: nothing merges.
    const ch = (await ship.approvalChallenge(principal, { verb: "ship", runId })) as { challenge: string };
    expect(revokePairedDeviceRecord(store.handle, DEVICE_1, now, "removed")).toBe(true);
    await expect(ship.taskShip(principal, { runId, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()) }))
      .rejects.toMatchObject({ code: "standing_revoked" });
    await expect(ship.approvalChallenge(principal, { verb: "land", task: "t-fin-who" })).rejects.toMatchObject({ code: "standing_revoked" });
    expect(merges).toEqual([]);
  });

  test("the finishing step the phone reads: Accept and open a pull request, Open pull request, Merge, Land and Undo", async () => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const read = (taskId: string, viewer = "alex") => phoneFinishOf(store, store.taskFamilyOf(taskId, null, true)!, viewer,
      { now, access: { principal: "operator", repos: [REPO], includeUnplaced: false, viewer: null }, evidenceRoot, git: (cwd, args) => {
        try { return execFileSync("git", ["-C", cwd, ...args]).toString("utf8").trim(); } catch { return null; }
      } });
    // A project without pull requests: Land once accepted, then Undo.
    await accepted("t-fin-read-land", key);
    expect(read("t-fin-read-land")).toMatchObject({ step: "land", canLand: true, canUndo: false, landed: null, canAct: true });
    // The folder stands on another branch, so main itself moves (no handoff), and Undo is offered.
    const base = mainHead();
    execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "elsewhere"]);
    const ch = (await actions.approvalChallenge(principal, { verb: "land", task: "t-fin-read-land", into: "main" })) as { challenge: string; binding: { planKey: string } };
    expect(await actions.taskLand(principal, { task: "t-fin-read-land", key: ch.binding.planKey, into: "main", challenge: ch.challenge, idempotencyKey: randomUUID(),
      assertion: buildAssertionPayload(key, ch.challenge, userHandle()) })).toMatchObject({ landed: true, mode: "ref" });
    expect(read("t-fin-read-land")).toMatchObject({ step: "land", branch: "main", canLand: false, canUndo: true });
    // Back to the start, for the next result.
    execFileSync("git", ["-C", REPO, "update-ref", "refs/heads/main", base]);
    execFileSync("git", ["-C", REPO, "checkout", "-q", "main"]);
    const { runId, headSha } = seedReviewableResult("t-fin-read-pr");
    // With pull requests: a waiting result offers Accept and open one; a result with one offers Merge (not to a viewer).
    store.savePublicationGrant({ repo: REPO, githubRepo: "ap9000/toolroll", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"],
      selector: "all", draft: false, grantedBy: "alex", merge: false, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete" }, now);
    expect(read("t-fin-read-pr")).toMatchObject({ step: "open-pr", accepted: false, run: runId, target: "ap9000/toolroll into main" });
    seedPullRequest("t-fin-read-pr", runId, headSha);
    store.handle.prepare("UPDATE publication SET last_check_state = 'passing' WHERE run = ?").run(runId);
    expect(read("t-fin-read-pr")).toMatchObject({ step: "merge", pr: 42, state: "ready", canMerge: true, method: "squash" });
    expect(addApprover(store, "vic", now, { name: "alex", token: alexToken }).ok).toBe(true);
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run("vic");
    expect(read("t-fin-read-pr", "vic")).toMatchObject({ step: "merge", canMerge: false, canAct: false });
  });
});
