import { execEngineLivenessSync } from "./engine-launch.js";
import { answerTo } from "./asked-first.js";

type HistoricalWitness = { observedAt: unknown; finishedAt: unknown; exitedAt?: unknown };

/** Native macOS reuse check via Rust `toolroll-engine liveness darwin-reused` (libproc, zero `/bin/ps` spawn). */
function darwinProvenReused(pid: number, group: boolean, witness: HistoricalWitness | undefined): boolean {
  if (process.platform !== "darwin" || witness === undefined) return false;
  if (typeof witness.observedAt !== "string" || typeof witness.finishedAt !== "string") return false;
  // A process counts as newer only when it was born in a whole second after the finish (liveness.rs proven_newer_birth_at).
  // For a run ending right now there is none yet, so there is nothing to ask.
  if (Math.floor(Date.now() / 1000) * 1000 <= Date.parse(witness.finishedAt)) return false; // wall-clock: compared with the birth times the OS keeps
  const args = [
    "darwin-reused",
    "--pid", String(pid),
    ...(group ? ["--group"] : []),
    "--observed", witness.observedAt,
    "--finished", witness.finishedAt,
    ...(typeof witness.exitedAt === "string" ? ["--exited", witness.exitedAt] : []),
  ];
  // "Gone" never becomes false for one saved process; "may still run" only makes a save wait for the next look.
  return answerTo(() => args, () => execEngineLivenessSync<{ reused?: boolean }>(args)?.reused === true);
}

/** Read-only checks of retained process witnesses. Saved PIDs authorize no
 * signal. ESRCH or proven macOS PID/PGID reuse establishes absence; everything
 * unknown stays occupied. This concerns the historical identity, not whether
 * the numeric PID/PGID is currently populated by unrelated processes. */
export function processMayBeAlive(pid: number, group: boolean, witness?: HistoricalWitness): boolean {
  // A recorded single-process exit is final: this number can now belong to
  // someone else, even before the run ends. A leader's exit proves nothing
  // about its group's remaining members, so groups keep the OS probe.
  if (!group && witness?.exitedAt != null) return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (group && process.platform !== "win32") {
    let absent = false;
    try { process.kill(-pid, 0); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") absent = true;
      else if (code !== "EPERM") return true;
    }
    // Darwin's forkproc excludes existing PIDs, PGIDs and session IDs under
    // proc_list_lock. A proven newer PID EQUAL to the saved PGID (or every
    // current group member born after the group's recorded exit) implies the
    // old group ended before allocation. Evaluated natively by Rust libproc.
    if (!absent) return !darwinProvenReused(pid, true, witness);
  }
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") return true;
    // Signal permission and readable birth identity are independent. EPERM
    // alone proves nothing; an ambiguous lookup still stays occupied.
  }
  return !darwinProvenReused(pid, false, witness);
}
