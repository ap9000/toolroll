/**
 * Plain words for a builder's self-check on current main (builder-self-check.ts), shared by the result page,
 * `task show` and the lead's debrief so each says the same thing. Pure: safe for the browser bundle.
 */
import type { HandoffSelfCheckRecord } from "./contracts/handoff.js";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/**
 * One plain line for a build's self-check: base/main state, approved quick check outcome, and any reason or notes.
 * Null on handoffs written before the self-check existed.
 */
export function selfCheckLine(check: HandoffSelfCheckRecord | undefined | null): string | null {
  if (check === undefined || check === null) return null;
  const short = (check.main ?? check.base).slice(0, 8);
  const where = check.baseState === "merged" ? `Checked on main ${short} (merged in)`
    : check.baseState === "current" ? `Checked on main ${short}`
    : check.baseState === "conflict" ? `Checked on ${check.base.slice(0, 8)}, not merged with main ${short}`
    : `Checked on ${check.base.slice(0, 8)}; not brought up to date with main`;
  if (!check.ran && check.checkStatus === "not-run") {
    const baseNote = check.baseState === "merged" || check.baseState === "current" ? ` · on main ${short}` : "";
    return `Not checked: ${check.reason ?? "the self-check didn't run"}${baseNote}`;
  }
  const quick = check.checkStatus === "passed"
    ? (check.repairAttempted ? "quick check passed after 1 retry" : check.retried ? "Passed on the second try" : "quick check passed")
    : check.checkStatus === "failed"
      ? check.retried && !check.repairAttempted && check.checkExitCode === 0 ? "Retry result unavailable"
        : `quick check failed${check.checkExitCode === null ? "" : ` (exit ${check.checkExitCode})`}${check.repairAttempted ? " after 1 retry" : ""}`
      : null;
  const failed = check.tests.filter(one => one.result === "failed").length;
  const passed = check.tests.filter(one => one.result === "passed").length;
  const notRun = check.tests.length - failed - passed;
  const tests = check.tests.length === 0 ? null
    : [failed > 0 ? `${plural(failed, "test")} failed` : null, passed > 0 ? `${plural(passed, "test")} passed` : null, notRun > 0 ? `${notRun} not run` : null].filter(Boolean).join(", ");
  return [
    where,
    ...(quick === null ? [] : [quick]),
    ...(tests === null ? [] : [tests]),
    ...(check.notes.length === 0 ? [] : [plural(check.notes.length, "note")]),
    ...(check.reason === null ? [] : [check.reason]),
  ].join(" · ");
}
