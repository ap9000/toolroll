import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

/** The two variables a scripted journey world sets together, and that an agent's child environment never gets. */
export const FLOW_CLOCK_ENV: readonly string[] = ["TOOLROLL_FLOW_CLOCK_SPEEDUP", "TOOLROLL_FLOW_CLOCK_WORLD"];

const real = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
const within = (child: string, parent: string): boolean => { const rel = relative(parent, child); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)); };
const proven = new Map<string, boolean>();

/**
 * How many times faster a flow's minutes pass: 1 everywhere but a scripted journey world. A speedup (a whole number
 * from 2 to 60) is honored only when ALL hold: the world marks itself disposable with file-kept secrets, names its own
 * root in TOOLROLL_FLOW_CLOCK_WORLD (set by scripts/e2e-kit.mjs for scripted journeys alone), that root lies in the
 * temp folder, and HOME is inside it. A real install, a real-model journey and a test setup never meet all of these.
 * It shortens waits, limits, reply reads, "every" schedules and the worker beat; nothing is skipped.
 */
export function flowClockSpeedup(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const asked = Number(env["TOOLROLL_FLOW_CLOCK_SPEEDUP"] ?? "");
  if (!Number.isInteger(asked) || asked < 2 || asked > 60) return 1;
  const world = env["TOOLROLL_FLOW_CLOCK_WORLD"] ?? "", home = env["HOME"] ?? "";
  const key = `${world}\u0000${home}\u0000${env["TOOLROLL_DISPOSABLE_BROWSER"]}\u0000${env["TOOLROLL_SECRET_STORE"]}\u0000${env["TMPDIR"] ?? ""}`;
  let ok = proven.get(key);
  if (ok === undefined) {
    const root = isAbsolute(world) ? real(world) : null, inside = isAbsolute(home) ? real(home) : null, temp = real(tmpdir());
    ok = env["TOOLROLL_DISPOSABLE_BROWSER"] === "1" && env["TOOLROLL_SECRET_STORE"] === "files" && root !== null && inside !== null && temp !== null
      && within(root, temp) && within(inside, root);
    proven.set(key, ok);
  }
  return ok ? asked : 1;
}

/** A duration in milliseconds as this world passes it: unchanged unless sped up, then a positive whole number of ms. */
export function scaledMs(ms: number, env: Readonly<Record<string, string | undefined>> = process.env): number {
  const speed = flowClockSpeedup(env);
  return speed === 1 ? ms : Math.max(1, Math.round(ms / speed));
}
