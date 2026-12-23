import { dirname, join } from "node:path";
import { assignmentOf } from "../src/assignment.js";
import { candidateReviewStanding } from "../src/findings.js";
import { reviewStandingBlockers } from "../src/task-status.js";
import * as installedScope from "../src/scope.js";
import { recordRunCheckLevel } from "../src/check-levels.js";
import { CHECK_INVENTORY_CAPTURE, CHECK_REPORT_CAPTURE, prepareCheckAttempt, sealCheckOutcome, type PreparedAttempt } from "../src/check-report.js";
import { storeEvidence } from "../src/evidence.js";
import { settleCoverage } from "../src/release-recheck.js";
import { effectiveCheckFacts, sealVerificationReceipt, verificationEvidence } from "../src/verification-evidence.js";
import { deploymentCandidate } from "../scripts/deploy-candidate.mjs";
import { RELEASE_NOW, startNoChangeRun, type ReleaseFixture } from "./release-fixture.js";

type Project = Pick<ReleaseFixture, "store" | "taskId" | "repo" | "approved" | "databaseFile">;
export const evidenceRoot = (f: Project) => join(dirname(f.databaseFile), "evidence");

/** Share the real attempt, coverage and receipt between the gate tests and Nightly.
 * Only the tests supply a synthetic check report. */
export function checkMain(f: Project, copy: string, check: (attempt: PreparedAttempt) => { stdout: string; exitCode: number }, head = f.approved, base = head) {
  const store = f.store, root = evidenceRoot(f);
  const run = startNoChangeRun(f, root, head, base);
  const { runId } = run;
  recordRunCheckLevel(store, { id: runId, taskId: f.taskId, repo: f.repo }, "full", "project", RELEASE_NOW);
  const command = store.liveVerifyCommand(f.repo)!;
  const prepared = prepareCheckAttempt(store, root, { runId, repo: f.repo, head, command, access: "unsandboxed", authority: null, watch: [], release: true, deploy: { copy } }, RELEASE_NOW);
  if (prepared?.mode !== "deploy") throw new Error("Could not prepare the deploy check for " + head);
  const { stdout, exitCode } = check(prepared);
  sealCheckOutcome(store, root, prepared, { stdout, exitCode }, RELEASE_NOW);
  const settled = settleCoverage(store, root, { runId, taskId: f.taskId, exitCode, now: RELEASE_NOW }, run => { const gate = verificationEvidence(store, root, run); return gate.ok ? gate.digest : null; });
  storeEvidence(store, root, runId, "check-log", "check-log.txt", Buffer.from(stdout), command.command, RELEASE_NOW, { captureStatus: "ok" });
  const sha = (capture: string) => store.artifactsFor(runId).find(a => a.kind === "structured-output" && a.capture === capture)?.sha256 ?? null;
  const effective = effectiveCheckFacts({ configured: true, ran: true, exitCode }, { coverage: settled.coverage, check: { attempt: "full", report: sha(CHECK_REPORT_CAPTURE), inventory: sha(CHECK_INVENTORY_CAPTURE), retried: [] }, composed: settled.composed });
  sealVerificationReceipt(store, root, runId, head, command, effective.result, RELEASE_NOW, undefined, effective.facts ?? undefined);
  const result = effective.result;
  const code = result.configured && result.ran ? result.exitCode : null;
  store.recordRunCheck(runId, { status: code === 0 ? "passed" : "failed", exitCode: code, suites: [] }, RELEASE_NOW);
  run.finish();
  return { runId, coverage: settled.coverage, receipt: verificationEvidence(store, root, runId) };
}

export function scriptGate(f: Project, runId: number, head: string, now: Date,
  coordinator?: { releaseFlow: boolean; nightlyRefreshed: boolean; installedNightly: typeof import("../src/nightly-github.js") }) {
  return deploymentCandidate(f.store, { runId, head, evidenceRoot: evidenceRoot(f), now,
    releaseFlow: coordinator?.releaseFlow ?? false, nightlyRefreshed: coordinator?.nightlyRefreshed ?? false },
    { assignmentOf, verificationEvidence, installedScope, installedNightly: coordinator?.installedNightly, installedStanding: { candidateReviewStanding, reviewStandingBlockers } });
}
