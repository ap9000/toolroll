/**
 * Process custody, launch lifecycle, relay grants, and authority-end stop requirements for `agent-thread`.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { constants, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { currentBootId, provenDeadByBootChange } from "../boot-identity.js";
import { flexibleAvailable, interruptFlexibleThreadTurns, interruptTurnRow, relayCancel, withdrawTurn, type FlexibleClock, type FlexibleCostBasis, type FlexibleLevel } from "./guards.js";
import { currentMachineId } from "../machine-identity.js";
import { inRehearsal } from "../rehearsal.js";
import type { Store } from "../store.js";

// 1. OS Process Custody
export type ProcessWitness = { pid: number; start: string };
export type LaunchCustody = { host: string; machineId: string | null; bootId: string | null; leader: ProcessWitness | null; namespaces: readonly string[]; witnesses: readonly ProcessWitness[]; folder: string };
export type ProcRow = { pid: number; ppid: number; pgid: number; uid: number; start: string | null; zombie: boolean };
export type SignalResult = "sent" | "gone" | "changed" | "denied" | "unavailable";
export type CustodyIO = { platform: NodeJS.Platform; self: number; table(): ProcRow[] | null; namespaceOf(pid: number): string | null | "unreadable"; holdersOf(folder: string): number[] | null; signal(targets: readonly ProcessWitness[], signal: NodeJS.Signals): Map<number, SignalResult>; identityBound: boolean; bootId(): string | null; sleep(ms: number): Promise<void> };
type CustodyBlocker = { pid: number; why: "in-folder" | "orphaned-group" | "unidentified" };
export type CustodyScan = { members: (ProcRow & { start: string })[]; blockers: CustodyBlocker[]; incomplete: string | null; namespaces: string[]; witnesses: ProcessWitness[]; table: ProcRow[] };
export type CustodyOutcome =
  | { verified: true; how: "boot-changed" | "none-left" | "best-effort"; namespaces: string[]; witnesses: ProcessWitness[] }
  | { verified: false; survivors: number[]; blockers: CustodyBlocker[]; why: string; namespaces: string[]; witnesses: ProcessWitness[] };

const startValue = (s: string | null): number | null => { const m = s === null ? null : /^[ts](\d{1,20})$/.exec(s); return m === null ? null : Number(m[1]); };
function bornSinceLeader(row: ProcRow, leader: ProcessWitness | null): boolean {
  if (leader === null) return false;
  const born = startValue(row.start), since = startValue(leader.start);
  return born !== null && since !== null && born >= since && row.start!.charAt(0) === leader.start.charAt(0);
}
/**
 * Which pid namespace each live process is in, as `<number>@<when it began>`. Linux gives an ended namespace's number to
 * the next one at once, so the number alone would name another job's processes. A namespace began when its oldest
 * process did: its first process outlives every other in it.
 */
function namespacesOf(rows: readonly ProcRow[], live: (r: ProcRow) => boolean, io: CustodyIO): (pid: number) => ReturnType<CustodyIO["namespaceOf"]> {
  const read = new Map<number, string | null>(), began = new Map<string, string>();
  for (const r of rows) {
    if (!live(r)) continue;
    const ns = io.namespaceOf(r.pid);
    read.set(r.pid, ns);
    const at = startValue(r.start);
    if (ns === null || ns === "unreadable" || at === null) continue;
    const first = startValue(began.get(ns) ?? null);
    if (first === null || at < first) began.set(ns, r.start!);
  }
  return pid => {
    const ns = read.get(pid) ?? null;
    if (ns === null || ns === "unreadable") return ns;
    return began.has(ns) ? `${ns}@${began.get(ns)!}` : "unreadable";
  };
}
export function scanCustody(custody: LaunchCustody, io: CustodyIO, options: { holders?: boolean } = {}): CustodyScan {
  const rows = io.table();
  if (rows === null) return { members: [], blockers: [], incomplete: "the process table couldn't be read", namespaces: [], witnesses: [], table: [] };
  const byPid = new Map(rows.map(r => [r.pid, r])), live = (r: ProcRow | undefined): r is ProcRow => r !== undefined && !r.zombie && r.pid !== io.self && r.pid > 1;
  const members = new Map<number, ProcRow>(), blockers = new Map<number, CustodyBlocker["why"]>(), leader = custody.leader;
  if (leader !== null) {
    const holder = byPid.get(leader.pid), leaderLives = live(holder) && holder.start === leader.start;
    for (const r of rows) if (live(r) && r.pgid === leader.pid) {
      if (leaderLives && (r.pid === leader.pid || bornSinceLeader(r, leader))) members.set(r.pid, r);
      else if (!leaderLives && bornSinceLeader(r, leader)) blockers.set(r.pid, "orphaned-group");
    }
  }
  for (const w of custody.witnesses) { const r = byPid.get(w.pid); if (live(r) && r.start === w.start) members.set(r.pid, r); }
  let incomplete: string | null = null;
  const namespaces = new Set(custody.namespaces);
  const namespaceOf = io.platform === "linux" ? namespacesOf(rows, live, io) : () => null;
  if (io.platform === "linux" && namespaces.size > 0) {
    for (const r of rows) {
      if (!live(r) || members.has(r.pid)) continue;
      const ns = namespaceOf(r.pid);
      if (ns === "unreadable") { if (r.uid === process.getuid?.() && bornSinceLeader(r, leader)) incomplete ??= `process ${r.pid}'s namespace couldn't be read`; continue; }
      if (ns === null) continue;
      if (namespaces.has(ns)) members.set(r.pid, r);
      // Saved by an older version, without when it began: perhaps the agent's, so it is never signalled nor called gone.
      else if (namespaces.has(ns.slice(0, ns.indexOf("@")))) incomplete ??= `process ${r.pid} may be the agent's, but that can't be proven`;
    }
  }
  for (let grew = true; grew;) { grew = false; for (const r of rows) if (live(r) && !members.has(r.pid) && members.has(r.ppid)) { members.set(r.pid, r); grew = true; } }
  if (options.holders !== false) {
    const holding = io.holdersOf(custody.folder);
    if (holding === null) incomplete ??= "the programs using the thread's folder couldn't all be listed";
    else for (const pid of holding) {
      if (pid === io.self) continue;
      const r = byPid.get(pid);
      if (r === undefined) { incomplete ??= `process ${pid} appeared while the scan ran`; continue; }
      if (live(r) && !members.has(pid)) blockers.set(pid, "in-folder");
    }
  }
  for (const [pid, r] of members) if (r.start === null) { members.delete(pid); blockers.set(pid, "unidentified"); }
  for (const pid of members.keys()) blockers.delete(pid);
  const known = new Set(custody.witnesses.map(o => `${o.pid}:${o.start}`)), proven = [...members.values()] as (ProcRow & { start: string })[];
  const witnesses = proven.filter(r => !known.has(`${r.pid}:${r.start}`)).map(r => ({ pid: r.pid, start: r.start })), freshNamespaces: string[] = [];
  if (io.platform === "linux") {
    // Toolroll's own namespace holds every other program too: when it can't be read, nothing is learned.
    const own = io.namespaceOf(io.self);
    if (own !== null && own !== "unreadable") for (const r of proven) {
      const ns = namespaceOf(r.pid);
      if (ns !== null && ns !== "unreadable" && !ns.startsWith(`${own}@`) && !namespaces.has(ns)) { namespaces.add(ns); freshNamespaces.push(ns); }
    }
  }
  return { members: proven.sort((a, b) => a.pid - b.pid), blockers: [...blockers].map(([pid, why]) => ({ pid, why })).sort((a, b) => a.pid - b.pid), incomplete, namespaces: freshNamespaces, witnesses, table: rows };
}
export const observeCustody = (custody: LaunchCustody, io: CustodyIO): { namespaces: string[]; witnesses: ProcessWitness[] } => {
  const s = scanCustody(custody, io, { holders: false }); return { namespaces: s.namespaces, witnesses: s.witnesses };
};
const bootChanged = (c: Pick<LaunchCustody, "host" | "bootId" | "machineId">, curBootId: string | null) =>
  provenDeadByBootChange({ host: c.host, bootId: c.bootId, machineId: c.machineId }, { bootId: curBootId });
const BLOCKER_WORDS: Readonly<Record<CustodyBlocker["why"], string>> = Object.freeze({
  "in-folder": "is using the thread's folder and isn't proven to be the agent's, so it wasn't stopped. Close it, then try again",
  "orphaned-group": "is left in the agent's process group after the agent ended, and can't be proven to be the agent's, so it wasn't stopped. Stop it, then try again",
  unidentified: "couldn't be identified well enough to stop safely. Stop it, then try again",
});
function whyUnsettled(scan: Pick<CustodyScan, "members" | "blockers" | "incomplete">, problem: string | null): string {
  if (problem !== null) return problem;
  if (scan.incomplete !== null) return scan.incomplete;
  if (scan.members.length > 0) return `${scan.members.length === 1 ? "1 of the agent's processes is" : `${scan.members.length} of the agent's processes are`} still running`;
  const first = scan.blockers[0]!;
  return `process ${first.pid} ${BLOCKER_WORDS[first.why]}${scan.blockers.length > 1 ? ` (and ${scan.blockers.length - 1} more)` : ""}`;
}
export function custodySettled(custody: LaunchCustody, io: CustodyIO): CustodyOutcome {
  if (bootChanged(custody, io.bootId())) return { verified: true, how: "boot-changed", namespaces: [], witnesses: [] };
  const s = scanCustody(custody, io);
  return s.members.length === 0 && s.blockers.length === 0 && s.incomplete === null
    ? { verified: true, how: "none-left", namespaces: s.namespaces, witnesses: s.witnesses }
    : { verified: false, survivors: s.members.map(r => r.pid), blockers: s.blockers, why: whyUnsettled(s, null), namespaces: s.namespaces, witnesses: s.witnesses };
}
export async function stopCustody(custody: LaunchCustody, io: CustodyIO, options: { deadlineMs?: number; leaderSignal?: (signal: NodeJS.Signals) => SignalResult } = {}): Promise<CustodyOutcome> {
  if (bootChanged(custody, io.bootId())) return { verified: true, how: "boot-changed", namespaces: [], witnesses: [] };
  const deadline = Date.now() + (options.deadlineMs ?? 10_000), seenNamespaces: string[] = [], seenWitnesses: ProcessWitness[] = [];
  let current: LaunchCustody = custody, problem: string | null = null, bare = false, full = true, unclear = 0;
  const frozen = new Map<number, string>(), signalled = new Map<number, string>();
  const learn = (s: CustodyScan) => {
    seenNamespaces.push(...s.namespaces); seenWitnesses.push(...s.witnesses);
    current = { ...current, namespaces: [...current.namespaces, ...s.namespaces], witnesses: [...current.witnesses, ...s.witnesses] };
  };
  const send = (targets: readonly ProcessWitness[], signal: NodeJS.Signals): Map<number, SignalResult> => {
    const leader = custody.leader, viaHandle = options.leaderSignal !== undefined && leader !== null ? targets.find(o => o.pid === leader.pid && o.start === leader.start) : undefined;
    const rest = viaHandle === undefined ? targets : targets.filter(o => o !== viaHandle);
    const results = rest.length > 0 ? io.signal(rest, signal) : new Map<number, SignalResult>();
    if (viaHandle !== undefined) results.set(viaHandle.pid, options.leaderSignal!(signal));
    for (const t of targets) {
      const r = results.get(t.pid) ?? "unavailable";
      if (r === "sent" && t !== viaHandle && !io.identityBound) bare = true;
      if (r === "sent") signalled.set(t.pid, t.start);
      if (r === "unavailable") problem ??= "this computer can't send a signal bound to a process's identity, so nothing was stopped";
    }
    return results;
  };
  const raced = (table: readonly ProcRow[]) => { for (const r of table) { const was = signalled.get(r.pid); if (was !== undefined && r.start !== was) return `process ${r.pid} was replaced by another while it was being stopped, so the stop can't be proven`; } return null; };
  const unresolved = (s: CustodyScan): CustodyOutcome => {
    for (const [pid, start] of frozen) if (s.members.some(r => r.pid === pid && r.start === start)) io.signal([{ pid, start }], "SIGCONT");
    return { verified: false, survivors: s.members.map(r => r.pid), blockers: s.blockers, why: whyUnsettled(s, problem), namespaces: seenNamespaces, witnesses: seenWitnesses };
  };
  for (;;) {
    const scan = scanCustody(current, io, { holders: full }); learn(scan); problem ??= raced(scan.table);
    if (problem !== null) return unresolved(scan);
    if (scan.members.length === 0) {
      if (!full) { full = true; continue; }
      if (scan.blockers.length === 0 && scan.incomplete === null) return { verified: true, how: bare ? "best-effort" : "none-left", namespaces: seenNamespaces, witnesses: seenWitnesses };
      // Any program is unreadable for a moment while it starts. Look again for up to 2 s: only a whole, clean look settles.
      if (scan.blockers.length === 0 && ++unclear < 20 && Date.now() < deadline) { await io.sleep(100); continue; }
      return unresolved(scan);
    }
    full = false;
    const notYetFrozen = scan.members.filter(r => frozen.get(r.pid) !== r.start);
    if (notYetFrozen.length > 0) { const results = send(notYetFrozen, "SIGSTOP"); for (const r of notYetFrozen) if (results.get(r.pid) === "sent") frozen.set(r.pid, r.start); }
    else send(scan.members, "SIGKILL");
    if (problem !== null) return unresolved(scan);
    if (Date.now() >= deadline) {
      const last = scanCustody(current, io); learn(last); problem ??= raced(last.table);
      return problem === null && last.members.length === 0 && last.blockers.length === 0 && last.incomplete === null ? { verified: true, how: bare ? "best-effort" : "none-left", namespaces: seenNamespaces, witnesses: seenWitnesses } : unresolved(last);
    }
    await io.sleep(notYetFrozen.length > 0 ? 20 : 100);
  }
}

// 2. Real OS Custody IO & Shared Spawn/Assessment Helpers
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function lstartSeconds(text: string): number | null {
  const m = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text.trim());
  if (m === null) return null;
  const ms = Date.UTC(Number(m[6]), MONTHS.indexOf(m[1]!), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
function macTable(): ProcRow[] | null {
  let text: string;
  try { text = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,uid=,stat=,lstart="], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }); } catch { return null; }
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m === null) return null;
    const s = lstartSeconds(m[6]!);
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), zombie: m[5]!.startsWith("Z"), start: s === null ? null : `s${s}` });
  }
  return rows;
}
export type ProcFs = { readdir: (path: string) => string[]; readFile: (path: string) => string; statUid: (path: string) => number };
const REAL_PROC_FS: ProcFs = { readdir: p => readdirSync(p), readFile: p => readFileSync(p, "utf8"), statUid: p => statSync(p).uid };
const goneCode = (e: unknown): boolean => { const c = (e as NodeJS.ErrnoException).code; return c === "ENOENT" || c === "ESRCH"; };

export function linuxTable(fs: ProcFs = REAL_PROC_FS): ProcRow[] | null {
  let names: string[];
  try { names = fs.readdir("/proc").filter(n => /^\d+$/.test(n)); } catch { return null; }
  const rows: ProcRow[] = [];
  for (const name of names) {
    let stat: string;
    try { stat = fs.readFile(`/proc/${name}/stat`); } catch (e) { if (goneCode(e)) continue; return null; }
    const close = stat.lastIndexOf(")"), fields = stat.slice(close + 2).trim().split(/\s+/);
    if (close < 0 || fields.length < 20) return null;
    let uid: number;
    try { uid = fs.statUid(`/proc/${name}`); } catch (e) { if (goneCode(e)) continue; return null; }
    rows.push({ pid: Number(name), ppid: Number(fields[1]), pgid: Number(fields[2]), uid, zombie: fields[0] === "Z" || fields[0] === "X", start: /^\d+$/.test(fields[19]!) ? `t${fields[19]}` : null });
  }
  return rows;
}
const linuxNamespace = (pid: number): string | null | "unreadable" => { try { return readlinkSync(`/proc/${pid}/ns/pid`); } catch (e) { return goneCode(e) ? null : "unreadable"; } };
const insideOf = (folder: string) => (path: string) => path === folder || path.startsWith(`${folder}/`);
function linuxHolders(folder: string): number[] | null {
  const inside = insideOf(folder);
  let names: string[];
  try { names = readdirSync("/proc").filter(n => /^\d+$/.test(n)); } catch { return null; }
  const found: number[] = [], uid = process.getuid?.();
  for (const name of names) {
    const links: string[] = [];
    try { links.push(readlinkSync(`/proc/${name}/cwd`)); for (const fd of readdirSync(`/proc/${name}/fd`)) { try { links.push(readlinkSync(`/proc/${name}/fd/${fd}`)); } catch { /* closed */ } } }
    catch (e) { if (!goneCode(e)) { try { if (statSync(`/proc/${name}`).uid !== uid) continue; } catch { continue; } } continue; }
    if (links.some(inside)) found.push(Number(name));
  }
  return found;
}
function macHolders(folder: string): number[] | null {
  const inside = insideOf(folder);
  const out = spawnSync("/usr/sbin/lsof", ["-n", "-P", "-w", "-u", String(process.getuid?.() ?? ""), "-F", "pn"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C" }, timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024 });
  if (out.error !== undefined || out.signal !== null || out.status !== 0) return null;
  const found = new Set<number>();
  let pid = 0;
  for (const line of out.stdout.split("\n")) { if (line.startsWith("p")) pid = Number(line.slice(1)); else if (line.startsWith("n") && pid > 0 && inside(line.slice(1))) found.add(pid); }
  return [...found];
}

const PIDFD_HELPER = `import json, os, signal, sys
req = json.load(sys.stdin); out = {}
for t in req["targets"]:
    pid, start = t["pid"], t["start"]
    try: fd = os.pidfd_open(pid)
    except ProcessLookupError: out[str(pid)] = "gone"; continue
    except OSError: out[str(pid)] = "denied"; continue
    try:
        try:
            with open("/proc/%d/stat" % pid) as h: stat = h.read()
        except OSError: out[str(pid)] = "gone"; continue
        if "t" + stat[stat.rindex(")") + 2:].split()[19] != start: out[str(pid)] = "changed"; continue
        try: signal.pidfd_send_signal(fd, req["signal"]); out[str(pid)] = "sent"
        except ProcessLookupError: out[str(pid)] = "gone"
        except OSError: out[str(pid)] = "denied"
    finally: os.close(fd)
print(json.dumps(out))`;

const TRUSTED_PYTHONS: readonly string[] = Object.freeze(["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]);
let pinnedPython: string | null | undefined;
export function trustedPython(candidates: readonly string[] = TRUSTED_PYTHONS): string | null {
  if (pinnedPython !== undefined && candidates === TRUSTED_PYTHONS) return pinnedPython;
  const uid = process.getuid?.(), safe = (p: string) => { try { const h = statSync(p); return (h.uid === 0 || h.uid === uid) && (h.mode & 0o022) === 0; } catch { return false; } };
  let found: string | null = null;
  for (const c of candidates) {
    try { const r = realpathSync(c); if (statSync(r).isFile() && (statSync(r).mode & 0o111) !== 0 && safe(r) && safe(dirname(r))) { found = r; break; } } catch { /* absent */ }
  }
  if (candidates === TRUSTED_PYTHONS) pinnedPython = found;
  return found;
}
function linuxSignal(targets: readonly ProcessWitness[], signal: NodeJS.Signals): Map<number, SignalResult> {
  const results = new Map<number, SignalResult>(targets.map(o => [o.pid, "unavailable"]));
  const python = targets.length === 0 ? null : trustedPython();
  if (python === null) return results;
  const ran = spawnSync(python, ["-I", "-c", PIDFD_HELPER], { input: JSON.stringify({ targets, signal: constants.signals[signal] }), encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  if (ran.error !== undefined || ran.status !== 0) return results;
  try {
    const answer = JSON.parse(ran.stdout) as Record<string, unknown>;
    for (const o of targets) { const s = answer[String(o.pid)]; if (s === "sent" || s === "gone" || s === "changed" || s === "denied") results.set(o.pid, s); }
  } catch { /* unreadable answer */ }
  return results;
}
function macSignal(targets: readonly ProcessWitness[], signal: NodeJS.Signals): Map<number, SignalResult> {
  const results = new Map<number, SignalResult>();
  for (const o of targets) {
    const ran = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(o.pid)], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, timeout: 2_000, killSignal: "SIGKILL" });
    if (ran.error !== undefined || ran.signal !== null) { results.set(o.pid, "unavailable"); continue; }
    if (ran.stdout.trim() === "") { results.set(o.pid, "gone"); continue; }
    const s = lstartSeconds(ran.stdout);
    if (s === null || `s${s}` !== o.start) { results.set(o.pid, "changed"); continue; }
    try { process.kill(o.pid, signal); results.set(o.pid, "sent"); } catch (e) { results.set(o.pid, (e as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "denied"); }
  }
  return results;
}

export function realCustodyIO(bootId: () => string | null): CustodyIO {
  const platform = process.platform;
  return {
    platform, self: process.pid, identityBound: platform === "linux",
    table: () => platform === "linux" ? linuxTable() : platform === "darwin" ? macTable() : null,
    namespaceOf: pid => platform === "linux" ? linuxNamespace(pid) : null,
    holdersOf: folder => platform === "linux" ? linuxHolders(folder) : platform === "darwin" ? macHolders(folder) : null,
    signal: (targets, signal) => {
      if (inRehearsal()) return new Map(targets.map(o => [o.pid, "denied" as const]));
      const safe = targets.filter(o => Number.isSafeInteger(o.pid) && o.pid > 1 && o.pid !== process.pid);
      const results = platform === "linux" ? linuxSignal(safe, signal) : platform === "darwin" ? macSignal(safe, signal) : new Map(safe.map(o => [o.pid, "unavailable" as const]));
      for (const o of targets) if (!safe.includes(o)) results.set(o.pid, "denied");
      return results;
    },
    bootId, sleep: ms => new Promise(done => setTimeout(done, ms)),
  };
}
export const startIdentityOf = (pid: number, io: Pick<CustodyIO, "table">): string | null => io.table()?.find(r => r.pid === pid && !r.zombie)?.start ?? null;
export function lookupProcessSpawn(custody: Pick<CustodyIO, "table">, pid: number, attempts = 3): { pid: number; pgid: number; startIdentity: string | null } {
  let row: ProcRow | null = null;
  for (let i = 0; i < attempts && row === null; i++) row = custody.table()?.find(o => o.pid === pid) ?? null;
  return { pid, pgid: row?.pgid ?? pid, startIdentity: row?.start ?? null };
}
export function assessProcessCustody(input: { pid: number | null; bootId: string | null; startIdentity: string | null; currentBootId: string | null; tableSnapshot: ProcRow[] | null; custody: CustodyIO; host?: string }): { state: "alive" | "dead" | "unknown"; members: ProcessWitness[] } {
  if (input.pid === null) return { state: "dead", members: [] };
  const host = input.host ?? hostname();
  if (input.bootId !== null && provenDeadByBootChange({ host, bootId: input.bootId }, { host, bootId: input.currentBootId })) return { state: "dead", members: [] };
  if (input.tableSnapshot === null) return { state: "unknown", members: [] };
  // Exited is not reaped: the parent still owns this process until its table entry disappears.
  if (input.tableSnapshot.some(o => o.pid === input.pid && o.start === input.startIdentity && o.zombie)) return { state: "unknown", members: [] };
  if (input.startIdentity === null) return input.tableSnapshot.find(o => o.pid === input.pid && !o.zombie) ? { state: "unknown", members: [] } : { state: "dead", members: [] };
  const leader = { pid: input.pid, start: input.startIdentity };
  const scan = scanCustody({ host, machineId: null, bootId: input.bootId, leader, namespaces: [], witnesses: [leader], folder: "" }, { ...input.custody, table: () => input.tableSnapshot }, { holders: false });
  if (scan.incomplete !== null || scan.blockers.length > 0) return { state: "unknown", members: scan.members.map(m => ({ pid: m.pid, start: m.start })) };
  return scan.members.length > 0 ? { state: "alive", members: scan.members.map(m => ({ pid: m.pid, start: m.start })) } : { state: "dead", members: [] };
}

// 3. Flexible Launch Records, Grants & Settlement
const FLEXIBLE_AGENT_PROVIDERS = ["claude", "codex", "gemini", "openrouter"] as const;
export type FlexibleAgentProvider = (typeof FLEXIBLE_AGENT_PROVIDERS)[number];
type FlexibleLaunchState = "spawning" | "live" | "stopping" | "exited" | "unresolved";
export type FlexibleLaunchRow = { id: string; thread: string; turn: string | null; provider: FlexibleAgentProvider; level: FlexibleLevel; fenceDigest: string; holder: string; host: string; machineId: string | null; bootId: string | null; marker: string; leaderPid: number | null; leaderStart: string | null; namespaces: string[]; witnesses: ProcessWitness[]; state: FlexibleLaunchState; startedAt: string; stopReason: string | null; endedAt: string | null; endDetail: string | null; networkClosedAt: string | null };
const LAUNCH_ID = /^[0-9a-f]{32}$/, text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const jsonList = <T>(json: unknown, valid: (o: unknown) => o is T): T[] => { try { const p = JSON.parse(String(json)) as unknown; return Array.isArray(p) ? p.filter(valid) : []; } catch { return []; } };
const isNamespace = (o: unknown): o is string => typeof o === "string" && /^pid:\[\d{1,20}\](?:@[ts]\d{1,20})?$/.test(o);
const isWitness = (o: unknown): o is ProcessWitness => typeof o === "object" && o !== null && Number.isSafeInteger((o as ProcessWitness).pid) && (o as ProcessWitness).pid > 1 && typeof (o as ProcessWitness).start === "string" && /^[ts]\d{1,20}$/.test((o as ProcessWitness).start);
function readLaunch(r: Record<string, unknown> | undefined): FlexibleLaunchRow | null {
  if (r === undefined) return null;
  return { id: String(r["id"]), thread: String(r["thread"]), turn: text(r["turn"]), provider: String(r["provider"]) as FlexibleAgentProvider, level: String(r["level"]) as FlexibleLevel, fenceDigest: String(r["fence_digest"]), holder: String(r["holder"]), host: String(r["host"]), machineId: text(r["machine_id"]), bootId: text(r["boot_id"]), marker: String(r["marker"]), leaderPid: r["leader_pid"] == null ? null : Number(r["leader_pid"]), leaderStart: text(r["leader_start"]), namespaces: jsonList(r["namespaces"], isNamespace), witnesses: jsonList(r["witnesses"], isWitness), state: String(r["state"]) as FlexibleLaunchState, startedAt: String(r["started_at"]), stopReason: text(r["stop_reason"]), endedAt: text(r["ended_at"]), endDetail: text(r["end_detail"]), networkClosedAt: text(r["network_closed_at"]) };
}
export const flexibleLaunch = (store: Store, id: string): FlexibleLaunchRow | null => LAUNCH_ID.test(id) ? readLaunch(store.handle.prepare("SELECT * FROM flexible_thread_launch WHERE id = ?").get(id) as Record<string, unknown> | undefined) : null;
export const unsettledLaunch = (store: Store, thread: string): FlexibleLaunchRow | null => readLaunch(store.handle.prepare("SELECT * FROM flexible_thread_launch WHERE thread = ? AND state <> 'exited'").get(thread) as Record<string, unknown> | undefined);
const custodyOf = (launch: FlexibleLaunchRow, folder: string): LaunchCustody => ({ host: launch.host, machineId: launch.machineId, bootId: launch.bootId, folder, namespaces: launch.namespaces, witnesses: launch.witnesses, leader: launch.leaderPid === null || launch.leaderStart === null ? null : { pid: launch.leaderPid, start: launch.leaderStart } });
export const defaultCustodyIO = (): CustodyIO => realCustodyIO(currentBootId);
export type FlexibleLaunchMeta = { provider: FlexibleAgentProvider; level: FlexibleLevel; turn: string | null; holder: string };
export function recordSpawning(store: Store, input: { thread: string; meta: FlexibleLaunchMeta; fenceDigest: string; bootId: string | null; clock?: FlexibleClock }): { id: string; marker: string } {
  const id = randomBytes(16).toString("hex"), marker = randomBytes(16).toString("hex");
  // The first lookup probes the OS. The process keeps that identity, including an unknown result.
  currentMachineId();
  store.transact(() => {
    store.handle.prepare("INSERT INTO flexible_thread_launch (id, thread, turn, provider, level, fence_digest, holder, host, machine_id, boot_id, marker, state, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'spawning', ?)").run(id, input.thread, input.meta.turn, input.meta.provider, input.meta.level, input.fenceDigest, input.meta.holder, hostname(), currentMachineId(), input.bootId, marker, (input.clock ?? (() => new Date()))().toISOString());
  });
  return { id, marker };
}
export function recordLive(store: Store, input: { launch: string; thread: string; pid: number; start: string; clock?: FlexibleClock }): boolean {
  return store.transact(() => {
    const at = (input.clock ?? (() => new Date()))().toISOString();
    if (Number(store.handle.prepare("UPDATE flexible_thread_launch SET state = 'live', leader_pid = ?, leader_start = ? WHERE id = ? AND state = 'spawning'").run(input.pid, input.start, input.launch).changes) !== 1) throw new Error("the launch's record moved");
    if (Number(store.handle.prepare("UPDATE flexible_thread SET live_pid = ?, live_since = ? WHERE id = ? AND state = 'ready'").run(input.pid, at, input.thread).changes) !== 1) throw new Error("the thread's record moved");
    return true;
  });
}
export function recordGateShut(store: Store, input: { launch: string; thread: string; pid: number; detail: string; clock?: FlexibleClock }): void {
  store.transact(() => {
    store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ?, end_detail = ? WHERE id = ? AND state = 'live' AND leader_pid = ?").run((input.clock ?? (() => new Date()))().toISOString(), input.detail.slice(0, 2000), input.launch, input.pid);
    store.handle.prepare("UPDATE flexible_thread SET live_pid = NULL, live_since = NULL WHERE id = ? AND live_pid = ?").run(input.thread, input.pid);
  });
}
const LAUNCHED = "flexible agent launched";
export function reserveLaunchOpen(store: Store, input: { launch: string; thread: string; turn: string | null; clock?: FlexibleClock; check: () => string | null }): string | null {
  return store.transact((): string | null => {
    if (!flexibleAvailable(store)) return "interactive agent threads were turned off";
    const why = input.check(); if (why !== null) return why;
    if (store.handle.prepare("SELECT 1 AS live FROM flexible_thread_launch WHERE id = ? AND thread = ? AND state = 'live'").get(input.launch, input.thread) === undefined) return "its launch is no longer live";
    store.recordAction({ at: (input.clock ?? (() => new Date()))().toISOString(), actor: "toolroll", repo: null, taskId: null, runId: null, source: "policy", action: LAUNCHED, outcome: "launched", detail: `turn ${input.turn ?? "none"} · thread ${input.thread} · launch ${input.launch}` });
    return null;
  });
}
export const flexibleTurnLaunched = (store: Store, turn: string): boolean => /^[0-9a-f]{32}$/.test(turn) && store.handle.prepare("SELECT 1 AS hit FROM action_ledger WHERE action = ? AND detail LIKE ? LIMIT 1").get(LAUNCHED, `turn ${turn} · %`) !== undefined;
export function recordNeverStarted(store: Store, launch: string, detail: string, clock: FlexibleClock = () => new Date()): void {
  store.transact(() => { store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ?, end_detail = ? WHERE id = ? AND state = 'spawning'").run(clock().toISOString(), detail.slice(0, 2000), launch); });
}
function recordSeen(store: Store, launch: FlexibleLaunchRow, seen: { namespaces: readonly string[]; witnesses: readonly ProcessWitness[] }): void {
  if (seen.namespaces.length === 0 && seen.witnesses.length === 0) return;
  store.transact(() => {
    const now = flexibleLaunch(store, launch.id); if (now === null || now.state === "exited") return;
    const known = new Set(now.witnesses.map(o => `${o.pid}:${o.start}`));
    store.handle.prepare("UPDATE flexible_thread_launch SET namespaces = ?, witnesses = ? WHERE id = ? AND state <> 'exited'")
      .run(JSON.stringify([...new Set([...now.namespaces, ...seen.namespaces])]), JSON.stringify([...now.witnesses, ...seen.witnesses.filter(o => !known.has(`${o.pid}:${o.start}`))].slice(0, Math.max(1000, now.witnesses.length))), launch.id);
  });
}
export function watchLaunch(store: Store, launchId: string, folder: string, io: CustodyIO = defaultCustodyIO(), everyMs = 500): () => void {
  let busy = false;
  const tick = () => {
    if (busy) return; busy = true;
    void (async () => {
      try {
        const launch = flexibleLaunch(store, launchId);
        if (launch === null || launch.state !== "live") {
          const left = await revokeLaunch(launchId);
          if (left === 0 && launch !== null) markNetworkClosed(store, launchId);
          if (left === 0 && (launch === null || launch.state === "exited")) clearInterval(timer);
          return;
        }
        recordSeen(store, launch, observeCustody(custodyOf(launch, folder), io));
      } catch {} finally { busy = false; }
    })();
  };
  const timer = setInterval(tick, everyMs); timer.unref(); tick();
  return () => clearInterval(timer);
}
const revokers = new Map<string, (() => void | Promise<void>)[]>(), held = new Map<string, ChildProcess>();
export const onLaunchStopped = (launchId: string, revoke: () => void | Promise<void>) => { revokers.set(launchId, [...revokers.get(launchId) ?? [], revoke]); };
export const holdLaunch = (launchId: string, child: ChildProcess) => { held.set(launchId, child); };
const leaderSignalOf = (launchId: string) => {
  const child = held.get(launchId);
  return child === undefined ? undefined : (signal: NodeJS.Signals): "sent" | "gone" | "denied" => child.exitCode !== null || child.signalCode !== null ? "gone" : (() => { try { return child.kill(signal) ? "sent" : "gone"; } catch { return "denied"; } })();
};
const markNetworkClosed = (store: Store, launchId: string, clock: FlexibleClock = () => new Date()) => {
  store.transact(() => { store.handle.prepare("UPDATE flexible_thread_launch SET network_closed_at = ? WHERE id = ? AND network_closed_at IS NULL AND state <> 'exited'").run(clock().toISOString(), launchId); });
};
export async function revokeLaunch(launchId: string): Promise<number> {
  const all = revokers.get(launchId) ?? [], failed: (() => void | Promise<void>)[] = [];
  for (const r of all) { try { await r(); } catch { failed.push(r); } }
  const added = (revokers.get(launchId) ?? []).filter(o => !all.includes(o));
  if (failed.length + added.length === 0) revokers.delete(launchId); else revokers.set(launchId, [...failed, ...added]);
  return failed.length + added.length;
}
const sha256 = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");
export function issueRelayGrant(store: Store, input: { thread: string; turn: string; launch: string; clock?: FlexibleClock }): string {
  const token = `tr-relay-${randomBytes(24).toString("hex")}`;
  store.transact(() => { store.handle.prepare("INSERT INTO flexible_relay_grant (token_digest, thread, turn, launch, issued_at) VALUES (?, ?, ?, ?, ?)").run(sha256(token), input.thread, input.turn, input.launch, (input.clock ?? (() => new Date()))().toISOString()); });
  return token;
}
export const relayGrantLive = (store: Store, token: string): boolean => typeof token === "string" && /^tr-relay-[0-9a-f]{48}$/.test(token)
  && store.handle.prepare("SELECT 1 AS ok FROM flexible_relay_grant g JOIN flexible_thread_launch l ON l.id = g.launch AND l.thread = g.thread WHERE g.token_digest = ? AND g.revoked_at IS NULL AND l.state IN ('spawning', 'live')").get(sha256(token)) !== undefined;
export function revokeRelayGrant(store: Store, token: string, clock: FlexibleClock = () => new Date()): number {
  const d = sha256(token), revoked = store.transact(() => Number(store.handle.prepare("UPDATE flexible_relay_grant SET revoked_at = ? WHERE token_digest = ? AND revoked_at IS NULL").run(clock().toISOString(), d).changes));
  relayCancel({ digest: d }); return revoked;
}
function revokeLaunchGrants(store: Store, launch: string, clock: FlexibleClock = () => new Date()): number {
  const revoked = store.transact(() => Number(store.handle.prepare("UPDATE flexible_relay_grant SET revoked_at = ? WHERE launch = ? AND revoked_at IS NULL").run(clock().toISOString(), launch).changes));
  relayCancel({ launch }); return revoked;
}

export type SettleResult =
  | { ok: true; launch: string | null; how: "nothing-running" | "never-started" | "boot-changed" | "none-left" | "best-effort" | "replaced"; interrupted: number }
  | { ok: false; launch: string; survivors: number[]; blockers: CustodyBlocker[]; why: string };

export async function settleLaunch(store: Store, input: { thread: string; folder: string; reason: string; stop: boolean; clock?: FlexibleClock; io?: CustodyIO; keepTurn?: string; holderGone?: boolean; expect?: { launch: string; holder: string } }): Promise<SettleResult> {
  const clock = input.clock ?? (() => new Date()), launch = unsettledLaunch(store, input.thread);
  if (launch === null) return { ok: true, launch: null, how: "nothing-running", interrupted: 0 };
  if (input.expect !== undefined && (launch.id !== input.expect.launch || launch.holder !== input.expect.holder)) return { ok: true, launch: null, how: "replaced", interrupted: 0 };
  const io = input.io ?? defaultCustodyIO();
  if (launch.state === "spawning" && launch.leaderPid === null) {
    revokeLaunchGrants(store, launch.id, clock);
    recordNeverStarted(store, launch.id, "its start gate never opened, so its agent never ran", clock);
    return { ok: true, launch: launch.id, how: "never-started", interrupted: 0 };
  }
  revokeLaunchGrants(store, launch.id, clock);
  let network: string | null = null;
  if (held.has(launch.id)) {
    const left = await revokeLaunch(launch.id);
    if (left === 0) markNetworkClosed(store, launch.id, clock);
    else network = `${left === 1 ? "1 of its network handles" : `${left} of its network handles`} couldn't be closed yet; Toolroll keeps trying`;
  } else if (input.holderGone === true) markNetworkClosed(store, launch.id, clock);
  if (input.stop) store.transact(() => { store.handle.prepare("UPDATE flexible_thread_launch SET state = 'stopping', stop_reason = COALESCE(stop_reason, ?) WHERE id = ? AND state IN ('live', 'unresolved', 'stopping')").run(input.reason.slice(0, 200), launch.id); });
  const leaderSignal = leaderSignalOf(launch.id);
  const outcome: CustodyOutcome = input.stop ? await stopCustody(custodyOf(launch, input.folder), io, leaderSignal === undefined ? {} : { leaderSignal }) : custodySettled(custodyOf(launch, input.folder), io);
  if (outcome.verified && outcome.how === "boot-changed") markNetworkClosed(store, launch.id, clock);
  if (network === null && flexibleLaunch(store, launch.id)?.networkClosedAt == null) network = "the Toolroll process that started it hasn't confirmed its network handles closed yet";
  return store.transact((): SettleResult => {
    const now = clock(), at = now.toISOString(), found = flexibleLaunch(store, launch.id);
    if (found !== null) recordSeen(store, found, outcome);
    if (!outcome.verified || network !== null) {
      const reason = outcome.verified ? network! : outcome.why;
      store.handle.prepare("UPDATE flexible_thread_launch SET state = 'unresolved', end_detail = ? WHERE id = ? AND state <> 'exited'").run(reason.slice(0, 2000), launch.id);
      store.recordAction({ at, actor: "toolroll", repo: null, taskId: null, runId: null, source: "policy", action: "flexible agent custody unresolved", outcome: "unresolved", detail: `thread ${launch.thread} · launch ${launch.id} · ${reason}` });
      return { ok: false, launch: launch.id, survivors: outcome.verified ? [] : outcome.survivors, blockers: outcome.verified ? [] : outcome.blockers, why: reason };
    }
    held.delete(launch.id);
    const detail = outcome.how === "boot-changed" ? "the computer restarted since it was launched" : outcome.how === "best-effort" ? "every process of it was found stopped (best effort on this computer: a signal went to a process number checked just before)" : "every process of it was found stopped";
    store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ?, end_detail = ? WHERE id = ? AND state <> 'exited'").run(at, detail, launch.id);
    store.handle.prepare("UPDATE flexible_thread SET live_pid = NULL, live_since = NULL WHERE id = ? AND live_pid IS ?").run(launch.thread, launch.leaderPid);
    const turns = interruptFlexibleThreadTurns(store, { thread: launch.thread, detail: `the thread's agent was stopped (${input.reason})`, clock: () => now, ...(input.keepTurn === undefined ? {} : { except: input.keepTurn }) });
    store.recordAction({ at, actor: "toolroll", repo: null, taskId: null, runId: null, source: "policy", action: "flexible agent stopped", outcome: "exited", detail: `thread ${launch.thread} · launch ${launch.id} · ${input.reason} · ${detail}` });
    return { ok: true, launch: launch.id, how: outcome.how, interrupted: turns.ok ? turns.interrupted : 0 };
  });
}

function ownRealFolder(path: string): boolean {
  try { const s = lstatSync(path); return s.isDirectory() && !s.isSymbolicLink() && (process.getuid === undefined || s.uid === process.getuid()); } catch { return false; }
}
function removeNoFollow(path: string): void {
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink()) { unlinkSync(path); return; }
  for (const name of readdirSync(path)) removeNoFollow(join(path, name));
  rmdirSync(path);
}
export function freshProviderFolder(store: Store, thread: string, paths: { root: string; folder: string; cache: string }, configHome: string): string | null {
  let quiet = false;
  try { quiet = unsettledLaunch(store, thread) === null; } catch { quiet = false; }
  if (!quiet) return "an earlier agent of the thread isn't proved stopped, so its folders weren't touched";
  const provider = join(paths.cache, "provider");
  if (dirname(configHome) !== provider) return "its configuration folder isn't inside the thread's cache";
  for (const folder of [paths.root, paths.folder, paths.cache]) if (!ownRealFolder(folder)) return `${basename(folder)} isn't a real folder of Toolroll's (a link or something else is there)`;
  try { if (realpathSync(paths.cache) !== paths.cache) return "the thread's cache isn't where Toolroll put it"; } catch { return "the thread's cache can't be read"; }
  try {
    let link = false;
    try { link = lstatSync(provider).isSymbolicLink(); } catch { link = false; }
    if (existsSync(provider) || link) { if (!ownRealFolder(provider)) return "the cache's provider folder isn't a real folder (a link or something else is there)"; removeNoFollow(provider); }
    mkdirSync(provider, { mode: 0o700 });
    if (!ownRealFolder(provider)) return "the cache's provider folder couldn't be made";
    mkdirSync(configHome, { mode: 0o700 });
    return null;
  } catch { return "the cache's provider folder couldn't be made fresh"; }
}

// ---------------------------------------------------------------------------
// 4. Authority-End Stop Requirements
// ---------------------------------------------------------------------------
type Handle = { prepare(sql: string): { run(...args: unknown[]): { changes: number | bigint }; get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[] } };
type Writer = { handle: Handle };
export type ThreadAuthorityCause = "removed" | "removed-by-operator" | "account-changed" | "restored";
export const THREAD_AUTHORITY_WORDS: Readonly<Record<ThreadAuthorityCause, string>> = Object.freeze({
  removed: "Your Claude sign-in for threads was removed, so Toolroll stopped this turn. Add one again, then reply to continue.",
  "removed-by-operator": "An instance operator removed your Claude sign-in for threads, so Toolroll stopped this turn.",
  "account-changed": "Your Toolroll account changed (a password change or reset, or an access change, ends your Claude sign-in for threads), so Toolroll stopped this turn.",
  restored: "Toolroll was restored from a backup, which ends every Claude sign-in for threads, so Toolroll stopped this turn.",
});
const STOP_REASONS: Readonly<Record<ThreadAuthorityCause, string>> = Object.freeze({
  removed: "its owner's Claude sign-in for threads was removed", "removed-by-operator": "its owner's Claude sign-in for threads was removed by an instance operator",
  "account-changed": "its owner's Toolroll account changed", restored: "Toolroll was restored from a backup",
});

export function requireFlexibleStop(store: Writer, input: { launch: string; thread: string; reason: string; at: string }): void {
  store.handle.prepare("INSERT INTO flexible_stop_request (launch, thread, reason, requested_at) VALUES (?, ?, ?, ?) ON CONFLICT (launch) DO NOTHING").run(input.launch, input.thread, input.reason.trim().slice(0, 200) || "Toolroll stopped it", input.at);
  settleExitedStops(store, input.at);
}
export const settleExitedStops = (store: Writer, at: string): number =>
  Number(store.handle.prepare("UPDATE flexible_stop_request SET settled_at = ? WHERE settled_at IS NULL AND NOT EXISTS (SELECT 1 FROM flexible_thread_launch l WHERE l.id = flexible_stop_request.launch AND l.state <> 'exited')").run(at).changes);
export const openFlexibleStops = (store: Writer): { launch: string; thread: string; reason: string }[] =>
  store.handle.prepare("SELECT launch, thread, reason FROM flexible_stop_request WHERE settled_at IS NULL ORDER BY requested_at, launch").all().map(r => ({ launch: String(r["launch"]), thread: String(r["thread"]), reason: String(r["reason"]) }));

export function interruptTurnAndStop(store: Writer, input: { turn: string; words: string; reason: string; at: string; launch?: string | null }): boolean {
  const turn = store.handle.prepare("SELECT thread, billing, cost_basis, status FROM thread_turn WHERE id = ?").get(input.turn);
  if (turn === undefined) return false;
  const costBasis = turn["cost_basis"] === null ? null : (String(turn["cost_basis"]) as FlexibleCostBasis);
  const ended = turn["status"] === "running" && interruptTurnRow(store, { id: input.turn, billing: turn["billing"] === "subscription" ? "subscription" : "api-key", costBasis }, input.words, input.at, " AND status = 'running'");
  const thread = String(turn["thread"]);
  const launches = input.launch == null ? store.handle.prepare("SELECT id FROM flexible_thread_launch WHERE thread = ? AND state <> 'exited'").all(thread).map(r => String(r["id"])) : [input.launch];
  for (const launch of launches) requireFlexibleStop(store, { launch, thread, reason: input.reason, at: input.at });
  return ended;
}

export type ThreadAuthorityEnded = { retired: number; interrupted: number; withdrawn: number; stops: number; threads: string[] };
export function endThreadAuthorityFor(store: Writer, input: { person: string; cause: ThreadAuthorityCause; at: string; signInsEnded?: boolean }): ThreadAuthorityEnded {
  const { handle } = store, words = THREAD_AUTHORITY_WORDS[input.cause], reason = STOP_REASONS[input.cause];
  const retired = input.signInsEnded === true ? 0 : Number(handle.prepare("UPDATE flexible_sign_in SET state = 'retiring', save_op = NULL, retire_after = NULL, retired_at = ? WHERE person = ? AND state IN ('staged', 'active')").run(input.at, input.person).changes);
  const hadSignIn = input.signInsEnded !== true && (retired > 0 || handle.prepare("SELECT 1 AS hit FROM flexible_sign_in WHERE person = ? UNION ALL SELECT 1 AS hit FROM flexible_sign_in_epoch WHERE person = ? LIMIT 1").get(input.person, input.person) !== undefined);
  if (hadSignIn) handle.prepare("INSERT INTO flexible_sign_in_epoch (person, epoch) VALUES (?, 1) ON CONFLICT (person) DO UPDATE SET epoch = epoch + 1").run(input.person);
  handle.prepare("UPDATE flexible_interactive_session SET state = 'ended', ended_at = ?, end_reason = ? WHERE owner = ? AND state <> 'ended'").run(input.at, input.cause, input.person);
  let interrupted = 0, withdrawn = 0, stops = 0;
  const threads = new Set<string>();
  for (const t of handle.prepare("SELECT * FROM thread_turn WHERE owner = ? AND status IN ('admitted', 'running') ORDER BY admitted_at, id").all(input.person)) {
    const id = String(t["id"]);
    if (t["status"] === "admitted") { withdrawTurn(store, { id, repo: String(t["repo"]), utcDay: String(t["utc_day"]), relayCalls: Number(t["relay_calls"]), startedAt: t["started_at"] === null ? null : String(t["started_at"]) }, words, input.at); withdrawn++; }
    else if (interruptTurnRow(store, { id, billing: t["billing"] === "subscription" ? "subscription" : "api-key", costBasis: t["cost_basis"] === null ? null : (String(t["cost_basis"]) as FlexibleCostBasis) }, words, input.at, " AND status = 'running'")) interrupted++;
  }
  for (const launch of handle.prepare("SELECT l.id AS launch, l.thread AS thread FROM flexible_thread_launch l JOIN flexible_thread t ON t.id = l.thread WHERE t.created_by = ? AND l.state <> 'exited' ORDER BY l.started_at, l.id").all(input.person)) {
    stops += Number(handle.prepare("INSERT INTO flexible_stop_request (launch, thread, reason, requested_at) VALUES (?, ?, ?, ?) ON CONFLICT (launch) DO NOTHING").run(launch["launch"], launch["thread"], reason, input.at).changes);
    threads.add(String(launch["thread"]));
  }
  relayCancel({ person: input.person });
  return { retired, interrupted, withdrawn, stops, threads: [...threads] };
}
