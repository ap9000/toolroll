/**
 * How many times faster a flow's minutes pass: 1 in every real install. Only a disposable journey world (the one
 * isolatedEnvironment builds, which marks itself TOOLROLL_DISPOSABLE_BROWSER=1) may set TOOLROLL_FLOW_CLOCK_SPEEDUP, and
 * only to a whole number from 2 to 60: it shortens how long a wait, a time limit and the reply read take there, so a
 * journey can watch them end in seconds. Nothing is skipped: the same waits, limits, reads and checks run, just sooner.
 */
export function flowClockSpeedup(env: Readonly<Record<string, string | undefined>> = process.env): number {
  if (env["TOOLROLL_DISPOSABLE_BROWSER"] !== "1") return 1;
  const asked = Number(env["TOOLROLL_FLOW_CLOCK_SPEEDUP"] ?? "");
  return Number.isInteger(asked) && asked >= 2 && asked <= 60 ? asked : 1;
}
