import type { AssignmentSnapshot } from "../assignment.js";
import { canRetryBuildReview } from "../build-review.js";
import type { StepCards } from "../contracts/engine-api.js";
import { FINDINGS_MAX } from "../contracts/review-findings.js";
import { cleanFindingText, FINDING_TEXT_LIMIT, findingFromWords, getFinding, type Finding } from "../findings.js";
import { NEEDS } from "../needs-you.js";
import { revisionSourceOf } from "../result-review.js";
import { readingFleet } from "../fleet-schema.js";
import type { Store, TaskFamily } from "../store.js";
import { receiptChecksOf, type TaskStatus } from "../task-status.js";
import { viewedGitSync } from "../teardown-git.js";

export function phoneFindings(store: Store, family: TaskFamily, account: string) {
  const { current, root } = family;
  const rows = readingFleet(() => {
    const read = store.handle.prepare(`SELECT id, source, sent_by, severity, file, line, summary, state, task_id, source_run, revision
      FROM finding INDEXED BY finding_family WHERE family_root=? AND state=? AND repo=?
      AND (sent_by=? OR (source='build-review' AND sent_by='automatic review')) ORDER BY id DESC LIMIT ?`);
    const result = read.all(root.id, "with-person", current.repo, account, FINDINGS_MAX);
    for (const state of ["open", "rejected", "accepted", "closed"]) {
      if (result.length === FINDINGS_MAX) break;
      result.push(...read.all(root.id, state, current.repo, account, FINDINGS_MAX - result.length));
    }
    return result;
  }, []);
  const earlier: number[] = [];
  const run = store.lastBuilderRun(current.refId);
  const findings = rows.map(row => {
    const id = Number(row.id), source = row.source as Finding["source"], state = row.state as Finding["state"];
    if (row.task_id !== current.id || (run && (row.source_run != null ? row.source_run !== run.id :
        row.revision != null && row.revision !== run.headRevision))) earlier.push(id);
    return { id, source, state, from: cleanFindingText(findingFromWords({ source, sentBy: String(row.sent_by) }), 200),
      severity: row.severity as Finding["severity"], file: row.file ? cleanFindingText(String(row.file), 500) : null,
      line: row.line == null ? null : Number(row.line), summary: cleanFindingText(String(row.summary), FINDING_TEXT_LIMIT) };
  });
  return { findings, earlier };
}

// Only compare the decision being shown. An unreadable revision is never evidence of a deletion.
export function changedReference(store: Store, one: Finding, repo: string, head: string) {
  const path = one.file, old = one.sourceRun == null ? null : store.getRun(one.sourceRun);
  const base = old?.headRevision ?? one.revision;
  if ((store.handle as { isTransaction?: boolean }).isTransaction !== false || !path || path.length > 500 ||
      /[\x00-\x1f\x7f]/.test(path) || path.split("/").some(p => !p || p === "." || p === "..") ||
      !base || base === head || ![base, head].every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
      (old && store.lookupRef(store.externalIdFor(old.taskRef) ?? "")?.repo !== repo)) return;
  const read = (sha: string) => {
    const options = { timeoutMs: 1500, maxBuffer: 512 * 1024, binding: { repo }, buffer: true as const };
    const tree = viewedGitSync(repo, ["--no-replace-objects", "--literal-pathspecs", "ls-tree", "-z", "-l", "--full-tree", sha, "--", path], options);
    if (tree.status !== 0) return;
    if (!tree.stdout.length) return null;
    const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t(.+)\0$/s.exec(tree.stdout.toString());
    if (!match || match[3] !== path || Number(match[2]) > options.maxBuffer) return;
    const blob = viewedGitSync(repo, ["--no-replace-objects", "cat-file", "blob", match[1]!], options);
    if (blob.status === 0 && blob.stdout.length === Number(match[2]) && !blob.stdout.includes("\0")) return blob.stdout.toString().replaceAll("\r\n", "\n");
  };
  try {
    const before = read(base);
    if (before == null) return;
    const after = read(head);
    if (after === null) return "The file this points to is gone in this version.";
    if (after === undefined) return;
    const quote = one.excerpt?.trim();
    if (quote && before.includes(quote)) return after.includes(quote) ? undefined : "The quoted lines changed in this version.";
    const line = one.line && before.split("\n")[one.line - 1]?.trim();
    if (line && !after.split("\n").some(row => row.trim() === line)) return "The line this points to changed in this version.";
  } catch { return undefined; }
}

export function resultStep(store: Store, cards: StepCards, status: TaskStatus, assignment: AssignmentSnapshot, repo: string | null) {
  if (cards.task.state !== "done" || cards.movedToRoadmap) return;
  const receipt = assignment.receipt;
  const target = receipt && receipt.taskId === cards.task.id ? { run: receipt.runId, source: revisionSourceOf(cards.scopeDigest ?? null) } : {};
  const step = (act: string, label: string, sentence = status.sentence) => ({ ...target, act, label, sentence });
  const wait = (sentence?: string) => step("wait", "", sentence);
  const review = cards.review, ask = cards.recovery;
  if (status.headline === "Waiting") return wait();
  if (status.need?.key === "answer" || status.need?.key === "questions") return step("task", "");
  if (status.headline === "Reviewing" || assignment.review?.state === "pending") return wait("The automatic review is running or queued.");
  if (ask?.kind === "plan") return step("task", "");
  if (status.need?.key === "earlier-version" || status.need?.key === "history") return step("mac", "Open on your Mac");
  if (status.headline === "Stopped") return cards.stopped || cards.held ? step("task", "") : step("mac", "Open on your Mac");
  if (ask?.kind === "finding" && ask.finding) {
    const one = getFinding(store, ask.finding);
    const shown = assignment.receipt?.runId;
    if (one && repo && one.repo === repo && ask.run === shown && ask.head && ask.digest === cards.scopeDigest) {
      const changed = changedReference(store, one, repo, ask.head);
      return { ...step("decide", "Decide", NEEDS.finding.sentence({})), changed,
        reply: one.answer?.round === one.rounds ? cleanFindingText(one.answer.detail, FINDING_TEXT_LIMIT) : null };
    }
    return step("mac", "Open on your Mac", "Open the original finding on your Mac to check its version.");
  }
  if (status.need?.key === "finding") return wait("Another approver needs to decide a finding.");
  if (assignment.state === "complete") return;
  if (ask || cards.held || cards.retry || cards.stopped || status.need?.key === "approval" || status.need?.key === "replan") return step("task", "");
  if (!review) return ["Checking", "Building"].includes(status.headline) ? wait() : step("mac", "Open on your Mac");
  const pins = { head: assignment.receipt?.head, digest: assignment.receipt?.scopeDigest };
  const blockers = assignment.readiness?.blockers ?? [];
  const checks = assignment.receipt && receiptChecksOf(assignment.receipt);
  if (status.check === "running" || checks?.running || checks?.batch?.state === "waiting") return wait("Project checks are running or queued.");
  if (blockers.some(b => b.key === "check-failed" || b.key === "high")) return step("fix", "Send back to fix", blockers.some(b => b.key === "check-failed")
    ? "Checks failed, so send this back for a fix." : "The reviewer found a serious problem that needs a fix.");
  if (blockers.some(b => b.key === "review-standing" || b.key === "review-final")) {
    const pass = store.handle.prepare("SELECT state, reason FROM review_pass WHERE source_run=? ORDER BY id DESC LIMIT 1").get(review.run);
    if (pass?.state === "pending") return wait("The final review is running.");
    if (String(pass?.reason).startsWith("Final review blocked:")) return step("models", "Choose review model", "Choose a different model for the final review.");
    const retry = canRetryBuildReview(store, review.run);
    if (retry) return { ...pins, ...step("review", "Run the review again", "The review didn’t finish, so run it again before accepting."), attempt: retry.attempts, pass: retry.passKind };
    return step("fix", "Send back to fix", "The review couldn’t pass on this version, so send it back.");
  }
  if (cards.runChecks && (status.check !== "not-run" || blockers.some(b => b.key === "check-missing"))) return { ...pins, ...step("checks", "Run checks", "Run the project checks to verify this version.") };
  if (blockers.some(b => b.key === "check-missing")) return step("mac", "Open on your Mac");
  if (review.accept.needs) return step("mac", "Open on your Mac", review.accept.needs);
  if (review.accept.owed === "exception") return step("accept", "Accept with reason", "Explain why you accept this result or send it back.");
  return step("accept", "Accept result", review.accept.owed === "person-check" ? status.sentence :
    receipt?.completionKind === "research-report" ? "Read the report, then accept it or send it back." : "Review this result before accepting it as complete.");
}
