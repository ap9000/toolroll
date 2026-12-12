/**
 * Finish green results automatically (Neon flow audit, incident 11): in Fast mode, a project's Ready result whose
 * checks passed, with no unresolved HIGH finding and nothing only a person can check, is finished as `task accept
 * --finish` would finish it, recorded as finished automatically, and dispatch wakes for the next task.
 *
 * The setting is per project, one ledger row like the release approval (release-authority.ts): no row means on, and
 * it only ever acts in Fast mode (owner-mode.ts). Secure mode never finishes anything automatically. An unreadable
 * setting is off. Turning it on is an approver's act proven by the caller (a password typed now); off is one click.
 *
 * The completion itself is assignment.ts finishAutomatically: the same exact-receipt completion as a person's Accept,
 * by a machine actor that is never a person, so every rule a person's yes is needed for still waits for one.
 */
import { createHash } from "node:crypto";
import { assignmentOf, finishAutomatically, notGreenReason } from "./assignment.js";
import { AUTO_FINISH_ACTION, autoFinishApplies, autoFinishSetting } from "./auto-finish-setting.js";
import { dataVersionThisTurn, writesSoFar } from "./sqlite-telemetry.js";
import type { Store } from "./store.js";
import { moveSweepCursor, sweepIfMoved } from "./sweep-gate.js";
import { outsideWorkReads, readerOf, withWorkReads } from "./work-reads.js";
import { prefetchResultRuns } from "./work-index.js";

export { AUTO_FINISH_ACTION, autoFinishApplies, autoFinishSetting } from "./auto-finish-setting.js";
/** The setting's name, said once. */
const AUTO_FINISH_WORDS = "Finish green results automatically";
/** Only results that finished this recently are finished automatically: a backlog from before stays for a person. */
const AUTO_FINISH_WINDOW_MS = 7 * 86_400_000;
/** How many results one pass reads. */
const PAGE = 50;

/** Change the setting: an approver's act, proven by the caller (on: a password typed now; off: one click). */
export function setAutoFinish(store: Store, repo: string, on: boolean, by: string, now: Date): { changed: boolean } {
  return store.transact(() => {
    const before = autoFinishSetting(store, repo);
    if (before.explicit && before.on === on) return { changed: false };
    store.recordAction({ at: now.toISOString(), actor: by, repo, taskId: null, runId: null, action: AUTO_FINISH_ACTION, outcome: on ? "on" : "off", source: "policy",
      detail: `${AUTO_FINISH_WORDS}: ${before.on ? "on" : "off"} → ${on ? "on" : "off"}` });
    return { changed: before.on !== on };
  });
}

export type AutoFinishReport = { finished: string[]; kept: { taskId: string; why: string }[] };

/**
 * One pass of the worker beat: each eligible Ready result of these projects, by its current receipt digest. Results
 * are walked by service cursor (a page per pass, wrapping), and a pass with nothing moved since the last full cycle is
 * skipped (sweep-gate.ts). Each finish is its own transaction; a refusal leaves the result Ready.
 */
export function finishGreenResults(store: Store, now: Date, repos: readonly string[], root?: string): AutoFinishReport {
  const report: AutoFinishReport = { finished: [], kept: [] };
  const projects = [...new Set(repos)].filter(repo => autoFinishApplies(store, repo, now)).sort();
  if (projects.length === 0) return report;
  const key = `auto-finish:${createHash("sha256").update(JSON.stringify(projects)).digest("hex").slice(0, 16)}`;
  sweepIfMoved(store, key, now, () => {
    const cursor = store.serviceCursor(key);
    // Read ids as text so even an out-of-range id fails in page order, not in SQLite's bulk conversion.
    const rows = store.handle.prepare(`SELECT CAST(r.id AS TEXT) AS id, t.external_id FROM run r JOIN task_ref t ON t.id = r.task_ref
      WHERE t.backend = 'built-in' AND t.repo IN (SELECT value FROM json_each(?)) AND r.id > ?
        AND r.role = 'builder' AND r.finished_at IS NOT NULL AND r.finished_at >= ? AND r.outcome IN ('built', 'no-change')
        AND r.id = (SELECT MAX(o.id) FROM run o WHERE o.task_ref = r.task_ref AND o.role IN ('builder', 'scout'))
      ORDER BY r.id LIMIT ?`).all(JSON.stringify(projects), cursor, new Date(now.getTime() - AUTO_FINISH_WINDOW_MS).toISOString(), PAGE);
    const page = rows.map(row => ({ taskId: String(row["external_id"]), runId: Number(row["id"]) }));
    const kept = new Map<Candidate, AutoFinishReport["kept"][number]>();
    const visit = (reader: Store, candidates: Candidate[]): Candidate[] => {
      const rejected: Candidate[] = [];
      for (const candidate of candidates) {
        const { taskId, runId } = candidate;
        if (!Number.isSafeInteger(runId)) throw new RangeError("Run id outside the safe integer range");
        kept.delete(candidate);
        const family = reader.taskFamilyOf(taskId, projects, false);
        if (family?.current.id !== taskId || family.current.state !== "done") continue;
        const assignment = assignmentOf(reader, taskId, now, { principal: "operator", repos: projects }, root);
        if (assignment?.state !== "ready-to-check" || assignment.receipt?.runId !== runId) {
          rejected.push(candidate);
          continue;
        }
        const { rootId, receipt } = assignment;
        const problem = notGreenReason(reader, receipt, assignment);
        if (problem !== null) {
          kept.set(candidate, { taskId: rootId, why: problem.message });
          rejected.push(candidate);
          continue;
        }
        const done = outsideWorkReads(() => finishAutomatically(store, rootId, receipt.digest, now, root));
        if (done.ok) report.finished.push(rootId);
        else {
          kept.set(candidate, { taskId: rootId, why: done.message });
          if (done.reason === "not-ready" || done.reason === "stale") rejected.push(candidate);
        }
      }
      return rejected;
    };
    const batch = (candidates: Candidate[]) => outsideWorkReads(() => withWorkReads(() => {
      const reader = readerOf(store);
      try { prefetchPage(store, reader, candidates, projects); }
      catch {
        // Discard partial reads. Let a bad row throw in order, after earlier finishes
        // have committed and before the cursor moves. Never catch a failed finish here.
        return outsideWorkReads(() => visit(store, candidates));
      }
      return visit(reader, candidates);
    }));
    // The request cache normally samples other connections once per event-loop turn. A review
    // can finish within this turn, and the next sweep may be outside the seven-day window.
    const version = dataVersionThisTurn(store.handle, true);
    const writes = writesSoFar();
    const rejected = batch(page);
    if (rejected.length > 0 && (version === null || dataVersionThisTurn(store.handle, true) !== version || writesSoFar() !== writes)) {
      batch(rejected);
    }
    report.kept = [...kept.values()];
    moveSweepCursor(store, key, rows.length < PAGE ? 0 : Number(rows.at(-1)!["id"]), now);
  });
  return report;
}

type Candidate = { taskId: string; runId: number };

/** Only the current version can finish, but assignmentOf also reads every earlier attempt. */
function prefetchPage(store: Store, reader: Store, page: Candidate[], projects: string[]): void {
  const results: number[] = [];
  for (const { taskId } of page) {
    const family = reader.taskFamilyOf(taskId, projects, false);
    if (family?.current.id !== taskId || family.current.state !== "done") continue;
    for (const version of family.versions) {
      const result = reader.runsFor(version.refId).find(run => run.finishedAt !== null && (run.role === "builder" || run.role === "scout"));
      if (result !== undefined) results.push(result.id);
    }
  }
  prefetchResultRuns(store, results);
}
