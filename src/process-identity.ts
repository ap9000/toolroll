/**
 * Process identity and inspection, routed through native Rust `toolroll-engine liveness`
 * (macOS `libproc` / Linux `/proc`, zero `/bin/ps` subprocesses).
 *
 * Supported tagged identity formats:
 * - "proc" (Linux): `proc:<boot id>:<start ticks>`
 * - "darwin" (macOS native): `darwin:<boot id>:<sec>:<usec>`
 * - "ps" (compat ISO second or legacy raw `ps -o lstart=` words): read via native `libproc` on macOS
 *
 * Unknown stays conservative: a recorded identity of an unknown format, or one whose provider can't be read now, never
 * proves the process gone (the caller treats it as possibly alive).
 */
import { execEngineLivenessSync } from "./engine-launch.js";

export type IdentityProvider = "proc" | "ps" | "darwin";

const LSTART = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PROC_ID = /^proc:[0-9a-f-]{36}:\d{1,20}$/;
const DARWIN_ID = /^darwin:[0-9a-f-]{36}:\d{1,20}:\d{1,7}$/;

/** `ps -o lstart=` words (LC_ALL=C, TZ=UTC) as an ISO second, or null when they aren't exactly that shape. */
export function lstartToIso(raw: string): string | null {
  const match = LSTART.exec(raw.trim().replace(/ +/g, " "));
  if (match === null) return null;
  const utc = `${match[1]}, ${match[3]!.padStart(2, "0")} ${match[2]} ${match[5]} ${match[4]} GMT`;
  const at = Date.parse(utc);
  if (!Number.isFinite(at) || new Date(at).toUTCString() !== utc) return null;
  return new Date(at).toISOString();
}

/** Which provider made a recorded identity: "proc", "darwin", "ps" (ISO, or ps's raw lstart words), or null. */
export function identityProvider(recorded: string): IdentityProvider | null {
  if (PROC_ID.test(recorded)) return "proc";
  if (DARWIN_ID.test(recorded)) return "darwin";
  if (ISO.test(recorded) || lstartToIso(recorded) !== null) return "ps";
  return null;
}

/** The identity of the process holding `pid` now via Rust `toolroll-engine liveness identity`, or null. */
export function processIdentity(pid: number, provider?: IdentityProvider): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === "win32") return null;
  const args = ["identity", "--pid", String(pid), ...(provider === undefined ? [] : ["--provider", provider])];
  const res = execEngineLivenessSync<{ identity: string | null }>(args);
  return typeof res?.identity === "string" ? res.identity : null;
}

/**
 * Whether the process holding `pid` now is the one `recorded` names: "same", "other" (the pid was reused), or
 * "unknown" (absent, unknown format, or unreadable by the recorded provider).
 */
export function sameProcess(pid: number, recorded: string): "same" | "other" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === "win32") return "unknown";
  if (identityProvider(recorded) === null) return "unknown";
  const res = execEngineLivenessSync<{ status: "alive" | "gone" | "unknown"; reason?: string }>([
    "verify", "--pid", String(pid), "--started", recorded,
  ]);
  if (res === null) return "unknown";
  if (res.status === "alive") return "same";
  if (res.status === "gone" && res.reason === "identity-mismatch") return "other";
  return "unknown";
}

/** The parent of `pid` via native `toolroll-engine liveness inspect-pid`, or null. */
export function processParentId(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === "win32") return null;
  const res = execEngineLivenessSync<{ found: boolean; ppid?: number }>(["inspect-pid", "--pid", String(pid)]);
  return res?.found === true && typeof res.ppid === "number" && Number.isSafeInteger(res.ppid) && res.ppid > 0
    ? res.ppid
    : null;
}

/** The process group of `pid` via native `toolroll-engine liveness inspect-pid`, or null. */
export function processGroupId(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 1 || process.platform === "win32") return null;
  const res = execEngineLivenessSync<{ found: boolean; pgid?: number }>(["inspect-pid", "--pid", String(pid)]);
  return res?.found === true && typeof res.pgid === "number" && Number.isSafeInteger(res.pgid) && res.pgid > 1
    ? res.pgid
    : null;
}

/** Resident memory of every process in group `pgid` in bytes via native `toolroll-engine liveness group-rss`, or null. */
export function processGroupRss(pgid: number): number | null {
  if (!Number.isSafeInteger(pgid) || pgid <= 0 || process.platform === "win32") return null;
  const res = execEngineLivenessSync<{ bytes: number | null }>(["group-rss", "--pgid", String(pgid)]);
  return typeof res?.bytes === "number" && Number.isFinite(res.bytes) ? res.bytes : null;
}

/** Why this system can't tell one process from a later one with the same id; null when it can. */
export function processIdentityProblem(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return "Toolroll can't read when a process started on Windows, so it can't start its worker here";
  if (processIdentity(process.pid) !== null) return null;
  return platform === "linux"
    ? "Toolroll can't read when a process started here: toolroll-engine could not read /proc for this process"
    : "Toolroll can't read when a process started here: toolroll-engine could not inspect this process";
}
