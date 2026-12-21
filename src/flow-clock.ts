import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

/** The two variables a scripted journey world sets together, and that an agent's child environment never gets. */
export const FLOW_CLOCK_ENV: readonly string[] = ["TOOLROLL_FLOW_CLOCK_SPEEDUP", "TOOLROLL_FLOW_CLOCK_WORLD"];
/** The marker file a scripted journey world keeps at its root: a random token the world's variable repeats. */
export const FLOW_CLOCK_MARKER = ".toolroll-flow-clock";

const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const within = (child: string, parent: string): boolean => { const rel = relative(parent, child); return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel); };
/** The database file this process really operates on (set once where the store is opened). */
let database: string | null = null;
const proven = new Map<string, boolean>();

/** The database file SQLite really opens, as its real path: an existing one must be a regular file, never a link (a link
 * inside the world could point at a real install's database); one that doesn't exist yet is made where it is named. */
const realDatabase = (file: string): string | null => {
  try {
    const info = lstatSync(file);
    return info.isFile() ? real(file) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    const folder = real(dirname(file));
    return folder === null ? null : join(folder, basename(file));
  }
};

/**
 * How many times faster a flow's minutes pass: 1 everywhere but a scripted journey world. A speedup (a whole number from
 * 2 to 60) is honored only when the world's variable ("<root>:<token>") names a root whose marker file is a regular file
 * of this user holding that token (written by isolatedEnvironment for scripted worlds alone), AND this process's own
 * database file lies inside that root. A real install, a real-model journey and a test setup have no such marker and
 * database, so no variable alone can speed them up. It shortens waits, limits, reply reads, "every" schedules and the
 * worker beat; nothing is skipped.
 */
export function flowClockSpeedup(env: Readonly<Record<string, string | undefined>> = process.env, db: string | null = database): number {
  const asked = Number(env["TOOLROLL_FLOW_CLOCK_SPEEDUP"] ?? "");
  if (!Number.isInteger(asked) || asked < 2 || asked > 60) return 1;
  const world = env["TOOLROLL_FLOW_CLOCK_WORLD"] ?? "", cut = world.lastIndexOf(":");
  if (cut < 1 || db === null) return 1;
  const key = `${world}\u0000${db}`;
  let ok = proven.get(key);
  if (ok === undefined) ok = proven.set(key, markerHolds(world.slice(0, cut), world.slice(cut + 1), db)).get(key)!;
  return ok ? asked : 1;
}

function markerHolds(root: string, token: string, db: string): boolean {
  if (!isAbsolute(root) || !/^[0-9a-f]{32,}$/.test(token)) return false;
  const base = real(root), inside = realDatabase(db);
  if (base === null || inside === null || !within(inside, base)) return false;
  try {
    const marker = join(base, FLOW_CLOCK_MARKER), info = lstatSync(marker);
    return info.isFile() && (process.getuid === undefined || info.uid === process.getuid()) && readFileSync(marker, "utf8").trim() === token;
  } catch { return false; }
}

/**
 * Where the store is opened: remember the database file, and, only for a world that was asked for a speedup, write the
 * speed this process actually applies beside the world's marker (`.toolroll-flow-clock-<command>`), so the journey harness
 * can fail loudly if it asked for more than the process runs at. A world whose speedup isn't honored gets nothing written.
 */
export function bindFlowClock(file: string, command: string, env: Readonly<Record<string, string | undefined>> = process.env): void {
  database = file;
  const world = env["TOOLROLL_FLOW_CLOCK_WORLD"] ?? "", cut = world.lastIndexOf(":");
  if (cut < 1 || !/^[a-z0-9-]{1,20}$/.test(command)) return;
  const root = world.slice(0, cut);
  // Written only when the speedup is honored (a rejected world writes nothing, and the harness fails waiting for it), and
  // never through a link or into a pipe: no-follow, non-blocking, and only into a regular file.
  const speed = flowClockSpeedup(env, file);
  if (speed === 1) return;
  let fd: number | null = null;
  try {
    fd = openSync(join(real(root) ?? root, `${FLOW_CLOCK_MARKER}-${command}`), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    if (fstatSync(fd).isFile()) writeSync(fd, `${speed}\n`);
  } catch { /* nothing to say */ } finally { if (fd !== null) closeSync(fd); }
}

/** A duration in milliseconds as this world passes it: unchanged unless sped up, then a positive whole number of ms. */
export function scaledMs(ms: number, env: Readonly<Record<string, string | undefined>> = process.env): number {
  const speed = flowClockSpeedup(env);
  return speed === 1 ? ms : Math.max(1, Math.round(ms / speed));
}
