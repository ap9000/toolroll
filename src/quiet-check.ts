/**
 * An agent that has said nothing for its whole quiet limit: is it stuck, or is it running something long? Silence alone
 * can't say, so its processes are measured for a minute. A test suite or a compiler uses the processor; an agent whose
 * provider hung does not. Only the second is stopped.
 */

import { execFile } from "node:child_process";
import { withoutLeadTokenEnv } from "./names.js";

/** How long the processes are measured once the quiet limit is reached. */
export const QUIET_SAMPLE_MS = 60_000;
/** Looks taken in that minute, so a compiler that starts and ends inside it is seen. */
export const QUIET_LOOKS = 12;
/** The share of one processor that counts as work; an agent only waiting for its provider uses far less. */
const WORKING_SHARE = 0.05;
/** The longest silence busy processes can excuse: a program stuck in a loop is busy forever. */
export const QUIET_CEILING_MS = 3 * 60 * 60_000;

/** Processor time so far, by process id, for a process, everything it started and everything in its group. */
export type CpuSample = ReadonlyMap<number, number>;

/** `[[dd-]hh:]mm:ss[.cc]`, as ps prints processor time on macOS and Linux, in milliseconds. */
function cpuMs(text: string): number {
  const [clock = "", days = "0"] = text.split("-").reverse();
  const seconds = clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

/** The processes under `root` in `ps -A -o pid=,ppid=,pgid=,time=` output. */
export function cpuUnder(table: string, root: number): CpuSample {
  const rows = table.split("\n").map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s*$/.exec(line)).filter(row => row !== null)
    .map(row => ({ pid: Number(row[1]), parent: Number(row[2]), group: Number(row[3]), cpu: cpuMs(row[4]!) }));
  const inside = new Set([root]);
  for (let before = 0; before !== inside.size;) {
    before = inside.size;
    for (const row of rows) if (inside.has(row.parent) || row.group === root) inside.add(row.pid);
  }
  return new Map(rows.filter(row => inside.has(row.pid)).map(row => [row.pid, row.cpu]));
}

/** True when the looks, `ms` from first to last, show work: processor time growing, or programs starting and ending
 * (one that ended takes its own time with it, so it counts by itself). */
export function usedProcessor(looks: readonly CpuSample[], ms: number): boolean {
  let used = 0;
  for (let at = 1; at < looks.length; at++) {
    const before = looks[at - 1]!, after = looks[at]!;
    for (const pid of before.keys()) if (!after.has(pid)) return true;
    for (const [pid, cpu] of after) {
      if (!before.has(pid)) return true;
      used += Math.max(0, cpu - before.get(pid)!);
    }
  }
  return used >= ms * WORKING_SHARE;
}

/** One sample, or null when this computer can't say (Windows, ps failed): silence then decides, as it always did. */
export function sampleCpu(pid: number | undefined): Promise<CpuSample | null> {
  if (pid === undefined || process.platform === "win32") return Promise.resolve(null);
  return new Promise(resolve => {
    execFile("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,time="], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: { ...withoutLeadTokenEnv(process.env), LC_ALL: "C" } },
      (error, stdout) => { resolve(error === null ? cpuUnder(stdout, pid) : null); });
  });
}
