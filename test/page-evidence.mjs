/** Synthetic result shared by the HTTP, paired and isolated browser journeys.
 * @param {import("../src/store.js").Store} store
 * @param {string} repo
 * @param {string} root
 * @param {Date} now
 * @param {string} task
 * @param {typeof import("../src/evidence.js").storeEvidence} storeEvidence
 * @param {typeof import("../src/verification-evidence.js").sealVerificationReceipt} sealVerificationReceipt
 */
export function citationRun(store, repo, root, now, task, storeEvidence, sealVerificationReceipt, { extraPatch = /** @type {string | ((before: number) => string)} */ (""), exitCode = 0, command = "npm test" } = {}) {
  const head = "a".repeat(40);
  const taskRef = store.lookupRef(task).id;
  const start = new Date(now.getTime() - 720_000);
  const current = store.liveVerifyCommand(repo);
  const cmd = current?.command === command && current.approvedAt <= start.toISOString() ? current :
    store.setVerifyCommand({ repo, command, timeoutMs: 1000, approvedBy: "operator" }, start);
  const run = store.startRun({ taskRef, leaseId: task, runner: "local", branch: "checkout", worktree: repo,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "test", chosen: "legacy" }, now: start });
  store.stampRun(run, { baseRevision: "b".repeat(40), scopeDigest: "c".repeat(64) });
  store.recordOutcomeFacts(run, { headRevision: head, handoff: "done" });
  store.finishRun(run, { outcome: "built", committed: true, now });
  const patch = "diff --git a/cart b/cart\n--- a/cart\n+++ b/cart\n@@ -1 +1 @@\n-old\n+discount\n" +
    "diff --git a/orders b/orders\n--- a/orders\n+++ b/orders\n@@ -0,0 +1,2501 @@\n" +
    "+Include each item and its discount on the receipt.\n".repeat(2500) + "+last receipt\n";
  storeEvidence(store, root, run, "terminal-diff", "changes.patch", Buffer.from(patch + (typeof extraPatch === "function" ? extraPatch(patch.length) : extraPatch)), "git diff", now, { captureStatus: "ok" });
  storeEvidence(store, root, run, "check-log", "log", Buffer.from(exitCode ? "Failed" : "Passed"), cmd.command, now, { captureStatus: "ok" });
  sealVerificationReceipt(store, root, run, head, cmd, { configured: true, ran: true, exitCode }, now);
  const githubRepo = "example/shop", remote = "origin", base = "main";
  store.savePublicationGrant({ repo, githubRepo, remote, base, headPrefix: "work/", capabilities: [], selector: "all", draft: false, grantedBy: "operator" }, now);
  const id = store.createPublicationIntent({ run, taskRef, githubRepo, remote, head: "work/checkout", base, headSha: head, bodyHash: "hash", draft: false }, now);
  store.markPublicationPushed(id, now);
  store.markPublicationOpened(id, 17, "https://github.com/example/shop/pull/17", now);
  return run;
}
