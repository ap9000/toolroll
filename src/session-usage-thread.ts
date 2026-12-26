import { execFileSync } from "node:child_process";
import { parentPort, type MessagePort } from "node:worker_threads";
import { currentBootId } from "./boot-identity.js";
import { isThisMachine, thisMachine } from "./machine-identity.js";
import { lstartToIso } from "./process-identity.js";
import type { GroupWitness, SessionUsage } from "./session-usage.js";

type Group = SessionUsage & { started?: number };

// Both Darwin and procps report RSS in KiB. CPU is ps's percentage of
// one core (a lifetime average on Linux), so a group can exceed 100%.
function groupUsage(table: string): Map<number, Group> {
  const groups = new Map<number, Group>();
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || /^[ZX]/.test(match[5]!)) continue;
    const pid = Number(match[1]), pgid = Number(match[2]);
    const cpu = Number(match[3]), bytes = Number(match[4]) * 1024;
    if (pgid <= 1 || !Number.isFinite(cpu) || !Number.isSafeInteger(bytes)) continue;
    const group = groups.get(pgid) ?? { cpuPercent: 0, rssBytes: 0 };
    group.cpuPercent = Math.round((group.cpuPercent + cpu) * 10) / 10;
    group.rssBytes += bytes;
    if (pid === pgid) group.started = Date.parse(lstartToIso(match[6]!) ?? "");
    groups.set(pgid, group);
  }
  return groups;
}

export function groupSampler(ps: () => string, now: () => number) {
  let sampledAt = -Infinity;
  let groups = new Map<number, Group>();
  return (rows: GroupWitness[]): Map<number, SessionUsage> => {
    const result = new Map<number, SessionUsage>();
    const here = thisMachine();
    const local = rows.filter(row => isThisMachine(row, here) && (row.bootId === null || row.bootId === currentBootId()));
    if (!local.length) return result;
    // One snapshot for concurrent viewers, even across different access scopes.
    // Never ask ps for arguments, command names, paths or environment variables.
    if (now() - sampledAt >= 2_000) {
      sampledAt = now();
      groups.clear();
      groups = groupUsage(ps());
    }
    for (const row of local) {
      const group = groups.get(row.pid);
      // A reservation can precede spawn. Reject a missing, zombie or later
      // leader instead of attributing a recycled group to the old run.
      if (group?.started === undefined || !(group.started >= Date.parse(row.runStart) - 1_000
        && group.started <= Date.parse(row.observed) + 2_000)) continue;
      result.set(row.id, { cpuPercent: group.cpuPercent, rssBytes: group.rssBytes });
    }
    return result;
  };
}

const sample = groupSampler(() => execFileSync("/bin/ps", ["-A", "-o", "pid=,pgid=,pcpu=,rss=,stat=,lstart="], {
  env: { LC_ALL: "C", TZ: "UTC" }, cwd: "/", encoding: "utf8", timeout: 500, killSignal: "SIGKILL",
  stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024,
}), () => performance.now());

parentPort?.on("message", ({ rows, reply }: { rows: GroupWitness[]; reply: MessagePort }) => {
  try { reply.postMessage(sample(rows)); }
  catch { reply.postMessage(new Map()); }
  finally { reply.close(); }
});
