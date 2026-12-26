/** Display only. Keep each attempt with its own output. An assignment's overall status can
 * include a later check, a temporary merge or a release containing this commit. */
import type { TaskResult } from "./contracts/engine-api.js";
import { readVerificationView } from "./contracts/verification-view.js";
import { isVerificationReceipt, verificationEvidence } from "./verification-evidence.js";
import { followUpChecksOf, FOLLOW_UP_LOG, FOLLOW_UP_RECEIPT } from "./result-follow-ups.js";
import { runCheckLevel } from "./check-levels.js";
import { readVerifiedArtifact } from "./evidence.js";
import type { Artifact, Run, Store } from "./store.js";

type Row = NonNullable<TaskResult["proof"]>[number];
const revision = (value: string | null | undefined) => value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : null;
const other = (head: string) => `Another version (${head.slice(0, 8)})`;
const failed = (exit: number | null) => exit === 0 ? "Incomplete" : exit === null ? "Failed" : `Failed (exit ${exit})`;
const unavailable = "Result unavailable";

function buildRows(store: Store, root: string, run: Run, artifacts: Artifact[]): Row[] {
  const saved = store.runCheckFor(run.id);
  const logs = artifacts.filter(one => one.kind === "check-log");
  const log = logs.length === 1 ? logs[0] : undefined;
  const level = runCheckLevel(store, run.id);
  const name = level === "quick" ? "Quick check" : "Project check";
  const head = revision(run.headRevision);
  const gate = verificationEvidence(store, root, run.id);
  const view = gate.ok && gate.bytes !== null ? readVerificationView(gate.bytes) : null;
  const receipt = view?.ok ? view.value : null;
  const artifact = log && (receipt || readVerifiedArtifact(root, log).ok) ? log.id : null;
  const row = (result: string, label = name): Row => ({ label, result, artifact });
  if (!receipt) {
    // A rejected receipt can explain a mismatch. It can never establish success.
    const sealed = artifacts.filter(isVerificationReceipt);
    if (sealed.length === 1) {
      const read = readVerifiedArtifact(root, sealed[0]!);
      const previous = read.ok ? readVerificationView(read.content.toString("utf8")) : null;
      const tested = previous?.ok && previous.value.run === run.id ? revision(previous.value.head) : null;
      if (head && tested && tested !== head) return [row(other(tested))];
    }
    if (saved?.status === "failed") return [row(failed(saved.exitCode))];
    if (level === "off" || saved?.status === "not-run") return [row("Skipped")];
    return [row(!logs.length && !sealed.length && !saved ? "No check recorded" : unavailable)];
  }
  const result = receipt.result;
  if (!head || receipt.head !== head || receipt.run !== run.id || receipt.log.artifactId !== artifact) return [row(unavailable)];
  if (!result.configured || level === "off") return [row("Skipped")];
  if (!result.ran) {
    const reason = result.failure;
    return [row(reason === "timed-out" || reason === "retry-timed-out" ? "Cut short (timed out)"
      : reason === "checkout-moved" || reason === "tracked-files-changed" ? "Version changed"
      : reason === "stopped-by-toolroll" || reason === "custody-lost" || reason === "no-result" ? "Cut short"
      : reason === "coverage-incomplete" ? "Incomplete" : "Couldn’t run")];
  }
  if ("executedHere" in receipt && receipt.executedHere === false) return [row("Reused from an earlier run")];
  if ("coverage" in receipt && receipt.coverage === "composed") return [row("Includes checks from another version")];
  const suites = saved?.suites.length ? saved.suites : [{ name, status: saved?.status, exitCode: result.exitCode }];
  const passed = result.exitCode === 0 && (!saved || (saved.status === "passed" && saved.exitCode === 0));
  const details: Row[] = [];
  const progress = store.checkProgress(run.id);
  if (progress) for (const [key, suite] of Object.entries(progress.suites)) {
    if (suite.total === null && !suite.passed && !suite.failed && !suite.skipped && !suite.groups && (suite.state === "pending" || suite.state === "unknown")) continue;
    const cut = !progress.final || suite.state === "unknown" || suite.state === "running"
      || (suite.total !== null && suite.passed + suite.failed + suite.skipped < suite.total)
      || (suite.groups && suite.groups.passed + suite.groups.failed < suite.groups.total);
    const counts = [suite.failed ? `${suite.failed} failed` : (suite.state === "failed" || suite.groups?.failed) && "Failed",
      suite.skipped && `${suite.skipped} skipped`, cut && "Cut short"].filter(Boolean);
    details.push(row(counts.join(", ") || (passed && !log?.truncated && suite.state === "passed" && suite.passed > 0 ? "Passed" : unavailable),
      key === "unit" ? "Unit tests" : key === "flows" ? "Flow tests" : "App tests"));
  }
  const incomplete = details.some(one => one.result !== "Passed");
  const rows = suites.map(one => row(one.status === "not-run" || saved?.status === "not-run" ? "Skipped"
    : one.status === "failed" || one.exitCode !== 0 ? failed(one.exitCode)
    : !passed ? unavailable : log?.truncated ? "Output shortened" : incomplete ? "Incomplete" : "Passed", one.name));
  if (result.exitCode !== 0 && !suites.some(one => one.exitCode === result.exitCode)) rows.push(row(failed(result.exitCode)));
  rows.push(...details);
  return rows;
}

export function resultProof(store: Store, root: string, run: Run, artifacts: Artifact[], now: Date): Pick<TaskResult, "revision" | "proof"> {
  if (run.role !== "builder" || run.finishedAt === null) return {};
  const head = revision(run.headRevision);
  try {
    const proof = buildRows(store, root, run, artifacts);
    // The general follow-up reader also accepts historical receipts with implicit
    // targets. Only claim a pass here when the saved request names this exact run and log.
    const receipts = new Map<number, { digest: string; log: number } | null>();
    for (const file of artifacts.filter(one => one.kind === "structured-output" && one.capture === FOLLOW_UP_RECEIPT)) {
      if (file.truncated || file.captureStatus === "failed") continue;
      const read = readVerifiedArtifact(root, file);
      if (!read.ok) continue;
      try {
        const body = JSON.parse(read.content.toString("utf8"));
        const log = artifacts.find(one => one.id === body.log?.artifactId);
        receipts.set(body.request, !receipts.has(body.request) && body.run === run.id && body.head === head &&
          log && log.sha256 === body.log.sha256 && body.command?.digest && body.result?.ran === true && body.result.exitCode === 0
          ? { digest: body.command.digest, log: log.id } : null);
      } catch { /* Unreadable receipts cannot establish success. */ }
    }
    for (const check of followUpChecksOf(store, run.id, now, root)) {
      const log = artifacts.find(one => one.id === check.logArtifactId && one.kind === "structured-output" && one.capture === FOLLOW_UP_LOG);
      const tested = revision(check.tested);
      const binding = receipts.get(check.request);
      const artifact = log && (check.state === "passed" || readVerifiedArtifact(root, log).ok) ? log.id : null;
      const result = check.state === "waiting" ? "Waiting" : check.state === "running" ? "Running"
        : tested && tested !== head ? other(tested)
        : check.state === "not-run" ? /didn't finish|ran out of time/i.test(check.note ?? "") ? "Cut short" : check.note?.includes("verified") ? unavailable : "Skipped"
        : !head || check.head !== head || tested !== head || check.outdated || artifact === null ? unavailable
        : check.state === "failed" ? failed(check.exitCode) : check.exitCode !== 0 || binding?.digest !== check.digest || binding.log !== artifact ? unavailable
        : log?.truncated ? "Output shortened" : "Passed";
      proof.push({ label: check.level === "quick" ? "Quick recheck" : "Full recheck", result, artifact });
    }
    return { revision: head, proof };
  } catch {
    return { revision: head, proof: [{ label: "Project check", result: unavailable, artifact: null }] };
  }
}
