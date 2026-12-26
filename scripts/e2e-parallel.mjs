#!/usr/bin/env node
/**
 * Run the groups of an end-to-end script side by side, each in its own world, and
 * fail if any group fails. The script lists its groups with `--groups --json`
 * and runs one with `--group <name>`. At most 4 groups run at once (--at-once <n>
 * sets it; the release check runs flows 2 and app 4 at once). A real-model run
 * (--journeys real or all) also takes a slot under the cap on real provider turns
 * for each group, its retry too (default at most 4; provider-gate.mjs), shared with
 * the release check's other runners through its gate (TOOLROLL_CHECK_GATE). A wait
 * for a slot comes before a group starts, so it never eats into a journey's own
 * time. A scripted run never touches the gate.
 *
 *   npm run e2e:app:parallel      (or: node scripts/e2e-parallel.mjs scripts/app-e2e.mjs [--no-retry] [--at-once <n>] [--run-groups <a,b>] [--every-group] [--journeys scripted|real|all] [--output <dir>] [--keep] [--only <pattern>] …)
 *
 * --run-groups runs just those groups. --every-group makes an empty run fail before anything starts: each named group
 * must have journeys of the kind asked for, and with no --run-groups at least one group must (a required lane never
 * passes by running nothing). --journeys (passed to every group, see
 * e2e-kit.mjs) runs only the groups that have journeys of that kind: scripted
 * ones, real-model ones, or all. The summary counts the model calls the groups
 * made: scripted, and real turns.
 *
 * Each group's run gets a temp folder of its own (TMPDIR: its world, Chrome's
 * profile, anything else it makes there), removed when the run ends unless --keep.
 *
 * Each group's output is prefixed with its name; its report goes to
 * evidence/<script>-parallel-<time>/<group>/report.md and is printed at the end. lanes.json records the lanes, wall
 * time, each group's time and what the provider gate did.
 *
 * A group with failed journeys runs once more in a fresh world with just those
 * journeys, what they need (each report names every journey's needs) and the
 * browser-error check; a journey that passes then is flaky (a follow-up), not a
 * failed run. With no report to read, or only the browser-error check failed,
 * the whole group runs again.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createSeededWorld, exactly, here, resolveWorldAgent, retryCleared, retrySet, stopLeftovers } from "./e2e-kit.mjs";
import { gateWords, limiter, openGate } from "./provider-gate.mjs";
import { runSuite } from "./suite-lifecycle.mjs";
import { result as checkResult, resultsEnabled } from "./check-results.mjs";

/** Groups at once when --at-once doesn't say. */
export const LANES = 4;

/** Longest-first scheduling priority for scripts/app-e2e.mjs groups (measured on ubuntu-24.04) so slow groups like
 * mail (3.8m) and pages (3.5m) start immediately instead of trailing alone at the end. Unlisted groups stay in their
 * declared order. */
const APP_GROUP_PRIORITY = [
  "mail", "pages", "update", "task", "onboarding", "console", "easy-start",
  "stop", "maya", "direct-chat", "flows", "lead", "rosa", "memory",
];

/** Order groups longest-first within the selected lane. */
export function orderGroups(groups, scriptName) {
  if (scriptName !== "app") return groups;
  const rank = name => {
    const idx = APP_GROUP_PRIORITY.indexOf(name);
    return idx === -1 ? APP_GROUP_PRIORITY.length : idx;
  };
  return groups
    .map((one, idx) => ({ one, idx, r: rank(one.name) }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .map(entry => entry.one);
}

/**
 * Every group through `run(group, folder, first)`, at most `limit` at once, in the order given. A failed group (with
 * `retry`) runs again as `<group>-retry` as soon as its first run ends, `first` its first result; the retry takes a
 * lane like any start. Each result gets `ms` and `minutes`, timed by `now`.
 * @param {{ groups: string[], limit: number, run: (group: string, folder: string, first: boolean) => Promise<unknown>, retry?: boolean, signal?: AbortSignal | null, now?: () => number }} options
 */
export async function runGroups({ groups, limit, run, retry = true, signal = null, now = () => Date.now() }) {
  const slot = limiter(limit);
  const timed = (group, folder, first) => slot(async () => {
    if (signal?.aborted) return { group, folder, code: 130, cancelled: true, ms: 0, minutes: 0 };
    const at = now();
    const one = await run(group, folder, first);
    const ms = now() - at;
    return { ...one, group, folder, ms, minutes: Math.round(ms / 6000) / 10 };
  });
  return Promise.all(groups.map(async group => {
    const one = await timed(group, group, null);
    if (!retry || one.code === 0 || one.cleanupError) return { one, again: null };
    return { one, again: await timed(group, `${group}-retry`, one) };
  }));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [script, ...given] = process.argv.slice(2);
  if (script === undefined) { console.error("Usage: node scripts/e2e-parallel.mjs <script.mjs> [--no-retry] [--at-once <n>] [--output <dir>] [options for every group]"); process.exit(2); }
  // TOOLROLL_RELEASE_FAIL_FAST: the first failed group stops the others (and retries nothing). A release check keeps going
  // instead (docs/plans/release-once.md) and says so with TOOLROLL_CHECK_KEEP_GOING; its scripted failures stay final
  // with TOOLROLL_RELEASE_NO_RETRY.
  const keepGoing = process.env.TOOLROLL_CHECK_KEEP_GOING === "1";
  const failFast = process.env.TOOLROLL_RELEASE_FAIL_FAST === "1" && !keepGoing;
  const abort = new AbortController();
  const retry = !failFast && process.env.TOOLROLL_RELEASE_NO_RETRY !== "1" && !given.includes("--no-retry");
  const keep = given.includes("--keep");
  const at = given.indexOf("--output");
  const onceAt = given.indexOf("--at-once");
  const atOnce = onceAt === -1 ? LANES : Number(given[onceAt + 1]);
  if (!(Number.isInteger(atOnce) && atOnce >= 1)) { console.error("--at-once takes a whole number, 1 or more."); process.exit(2); }
  const pickAt = given.indexOf("--run-groups");
  const picked = pickAt === -1 ? null : (given[pickAt + 1] ?? "").split(",").filter(Boolean);
  const journeys = given.includes("--journeys") ? given[given.indexOf("--journeys") + 1] : "all";
  const own = new Set([at, onceAt, pickAt].filter(one => one !== -1).flatMap(one => [one, one + 1]));
  const every = given.includes("--every-group");
  if (every && picked !== null && picked.length === 0) { console.error("--run-groups named no group: --every-group never runs empty."); process.exit(2); }
  const rest = given.filter((one, index) => one !== "--no-retry" && one !== "--every-group" && !own.has(index));
  const listed = JSON.parse(execFileSync(process.execPath, [script, "--groups", "--json"], { encoding: "utf8" }));
  const unknown = (picked ?? []).filter(one => !listed.some(each => each.name === one));
  if (unknown.length > 0) { console.error(`No group ${unknown.join(", ")}. The groups: ${listed.map(one => one.name).join(", ")}`); process.exit(2); }
  // A group with nothing of the kind asked for doesn't start a world at all.
  const hasKind = one => journeys === "scripted" ? (one.ownScripted ?? one.scripted ?? 1) > 0 : journeys === "real" ? (one.real ?? 1) > 0 : true;
  const filtered = listed.filter(one => (picked === null || picked.includes(one.name)) && hasKind(one));
  const empty = every && picked !== null ? picked.filter(one => !filtered.some(each => each.name === one)) : [];
  if (empty.length > 0) { console.error(`No ${journeys === "all" ? "" : `${journeys} `}journeys in ${empty.join(", ")}: every named group must run.`); process.exit(2); }
  const name = basename(script, ".mjs").replace(/-e2e$/, "");
  // CI names the groups it owes. Sorting after validation preserves that exact set.
  const groups = picked === null || journeys === "scripted" ? orderGroups(filtered, name) : filtered;
  if (groups.length === 0 && every) { console.error(`No ${journeys === "all" ? "" : `${journeys} `}journeys to run in ${picked === null ? "any group" : picked.join(", ")}: --every-group never passes empty.`); process.exit(2); }
  if (groups.length === 0) {
    checkResult({ kind: "journey-inventory", script: name, journeys, groups: [] });
    checkResult({ kind: "journey-end", script: name, journeys });
    console.log(`No ${journeys === "all" ? "" : `${journeys} `}journeys to run in ${picked === null ? "any group" : picked.join(", ")}.`); process.exit(0);
  }
  // The release check's inventory of groups, before any starts (only to its own pipe).
  checkResult({ kind: "journey-inventory", script: name, journeys, groups: groups.map(one => one.name) });
  const out = resolve(at === -1 ? join(here, "evidence", `${name}-parallel-${new Date().toISOString().replace(/[:.]/g, "-")}`) : given[at + 1]);
  const started = Date.now();
  const minutes = ms => Math.round(ms / 6000) / 10;
  const width = Math.max(...groups.map(one => one.name.length)) + "-retry".length;
  // A scripted run answers from the stand-in provider: it takes no provider turn and leaves the gate alone.
  let gate = null;
  if (journeys !== "scripted") try { gate = openGate({ log: line => console.log(line) }); } catch (error) { console.error(error.message); process.exit(2); }
  const limit = Math.min(groups.length, atOnce);
  console.log(`Running ${groups.length} groups, at most ${limit} at once (${onceAt === -1 ? "the default" : "--at-once"} ${atOnce}${gate === null ? "" : `; real turns capped at ${gate.cap}`}): ${groups.map(one => one.name).join(", ")}`);

  // Seed one template world once per parallel run so each group copies it into its own isolated root.
  let template = null;
  if (!rest.includes("--seeded-world") && (groups.length > 1 || retry)) {
    const seedStart = Date.now();
    const realProviderAt = rest.indexOf("--real-provider");
    const realModelAt = rest.indexOf("--real-model");
    // The template only saves setup time: if it can't be built, each group sets up its own world as before, and a
    // real problem (a missing model, say) is reported by the groups themselves.
    try {
      const { agentProvider, agentModel } = await resolveWorldAgent({
        journeys,
        realProvider: realProviderAt === -1 ? "codex" : rest[realProviderAt + 1],
        realModel: realModelAt === -1 ? null : rest[realModelAt + 1],
      });
      template = await createSeededWorld({ agentProvider, agentModel, keep });
      console.log(`Seeded template world in ${((Date.now() - seedStart) / 1000).toFixed(1)} s (${template.root})`);
    } catch (error) {
      template = null;
      console.log(`No seeded template world (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); each group sets up its own world`);
    }
  }

  const report = folder => { try { return JSON.parse(readFileSync(join(out, folder, "report.json"), "utf8")); } catch { return null; } };
  /** Each run's result lines (from its fd 3, check-results.mjs), by its folder. */
  const lineOf = new Map();
  // The first run's own --only is replaced by the journeys to retry (they are a subset of it).
  const without = (list, flag) => list.filter((one, index) => one !== flag && list[index - 1] !== flag);

  const run = async (group, folder, first) => {
    let extra = rest, journeys = null;
    if (first !== null) {
      journeys = retrySet(report(first.folder)?.results ?? []);
      console.log(`Retrying ${group}: ${journeys === null ? "the whole group" : `${journeys.length} journey${journeys.length === 1 ? "" : "s"} — ${journeys.join("; ")}`}`);
      if (journeys !== null) extra = [...without(rest, "--only"), "--only", exactly(journeys)];
    }
    const start = async () => {
      const tag = `[${folder.padEnd(width)}]`;
      let partial = "";
      const print = chunk => {
        const lines = (partial + chunk).split("\n");
        partial = lines.pop();
        for (const line of lines) console.log(`${tag} ${line}`);
      };
      // In a process group and temp folder of its own (TMPDIR: its world, Chrome's profile, anything else it makes there):
      // when it ends, or the runner is interrupted, whatever it left in that group, or listed as still running in its
      // processes.json (a run killed outright never reaches its own finally), is stopped, then the folder goes, before a
      // retry starts (scripts/suite-lifecycle.mjs).
      const lines = [];
      lineOf.set(folder, lines);
      let cleanupError;
      const one = await runSuite({
        signal: abort.signal,
        ...(resultsEnabled ? { onResult: line => lines.push(line) } : {}),
        onExit: code => {
          if (failFast && code !== 0 && !abort.signal.aborted) {
            console.error(`TOOLROLL_CHECK_FAILURE ${name}/${group}: exit ${code}`);
            abort.abort();
          }
        },
        command: process.execPath, args: [script, "--group", group, "--output", join(out, folder), ...(template === null ? [] : ["--seeded-world", template.root]), ...extra], prefix: "so-e", keep, onData: print,
        beforeRemove: async () => {
          // runSuite always removes its temp root, even when this callback throws. Keep the failure here.
          const dir = join(out, folder);
          const unstopped = resultsEnabled ? lines.some(line => line.kind === "journey-end" && line.unstopped) : report(folder)?.unstopped;
          try {
            const left = await stopLeftovers(dir, Boolean(unstopped));
            if (left > 0) console.log(`${tag} stopped ${left} process group${left === 1 ? "" : "s"} it left running`);
            if (unstopped) cleanupError = `The journey could not stop its processes. See ${join(dir, "processes.json")}`;
          } catch (error) { cleanupError = error.message || `Check ${join(dir, "processes.json")}`; }
        },
      });
      if (partial !== "") console.log(`${tag} ${partial}`);
      if (cleanupError) {
        console.error(`TOOLROLL_CHECK_FAILURE ${name}/${group}: Cleanup failed. ${cleanupError}`);
        if (failFast) abort.abort();
        return { code: one.code || 1, signal: one.signal, journeys, cleanupError };
      }
      return { code: one.code, signal: one.signal, journeys };
    };
    if (abort.signal.aborted) return { code: 130, cancelled: true };
    return gate === null ? start() : gate.hold(`${name} ${folder}`, start, { signal: abort.signal });
  };

  let runs;
  try {
    runs = await runGroups({ groups: groups.map(one => one.name), limit, run, retry, signal: abort.signal });
  } finally {
    if (!keep) template?.cleanup();
  }
  const first = runs.map(each => each.one);
  const again = runs.flatMap(each => each.again === null ? [] : [each.again]);
  /** A retry passes only on its report: every journey that failed the first time, and the browser-error check,
   * PASSED on the retry. A clean exit alone is not enough: a journey skipped (or not run) the second time proved
   * nothing. With no first report to read (the group crashed), the whole group ran again and its exit decides. */
  function retryPassed(one) {
    if (one.code !== 0) return false;
    const before = report(one.group)?.results, after = report(one.folder)?.results;
    if (!before) return true;
    return retryCleared(before, after);
  }
  const judged = again.map(one => ({ ...one, code: retryPassed(one) ? 0 : one.code || 1 }));
  const finished = first.map(one => judged.find(next => next.group === one.group) ?? one);
  console.log("");
  for (const one of [...first, ...again]) {
    const path = join(out, one.folder, "report.md");
    console.log(existsSync(path) ? readFileSync(path, "utf8") : `# ${one.folder} — no report (exited ${one.signal ?? one.code})\n`);
  }
  // Flaky: failed on the first try and passed on the second.
  const flaky = judged.filter(one => one.code === 0).flatMap(one => {
    if (one.journeys === null) return [`${one.group}: the whole group`];
    const passed = new Set((report(one.folder)?.results ?? []).filter(each => each.state === "passed").map(each => each.name));
    return (report(one.group)?.results ?? []).filter(each => each.state === "failed" && passed.has(each.name)).map(each => `${one.group}: ${each.name}`);
  });
  const failed = finished.filter(one => one.code !== 0);
  // The model calls every run made (the retries' too): scripted answers, and turns real models took.
  const calls = [...first, ...again].map(one => report(one.folder)?.modelCalls).filter(Boolean);
  if (calls.length > 0) console.log(`\nModel calls: ${calls.reduce((sum, one) => sum + one.scripted, 0)} scripted, ${calls.reduce((sum, one) => sum + one.real, 0)} real turns`);
  // The release check's results, from the groups' own pipes, never from report.json: each group's journeys (a retry's
  // outcomes over its first run's), and whether the group can be read journey by journey at all.
  for (const one of finished) {
    const first = runs.find(each => each.one.group === one.group);
    const folders = [first.one.folder, ...(first.again === null ? [] : [first.again.folder])];
    const states = new Map();
    let ended = false, browserFailed = false;
    for (const folder of folders) {
      const lines = lineOf.get(folder) ?? [];
      const end = lines.find(line => line.kind === "journey-end");
      ended = end !== undefined;
      browserFailed = end?.browserCheck === "failed";
      for (const line of lines) if (line.kind === "journey" && typeof line.name === "string") states.set(line.name, line.state);
    }
    const cancelled = one.cancelled === true;
    checkResult({ kind: "journey-group", script: name, journeys, group: one.group,
      state: cancelled ? "not-run" : one.code === 0 ? "passed" : "failed",
      retried: first.again !== null && one.code === 0,
      unattributed: !cancelled && (!ended || browserFailed || Boolean(one.cleanupError)),
      results: [...states].map(([journey, state]) => ({ name: journey, state })) });
  }
  checkResult({ kind: "journey-end", script: name, journeys });
  console.log(finished.map(one => `${one.code === 0 ? "✅" : "❌"} ${one.group.padEnd(width)}  ${one.minutes} min`).join("\n"));
  if (flaky.length > 0) console.log(`\nFlaky, passed on the second try:\n${flaky.map(one => `- ${one}`).join("\n")}`);
  console.log(`\n${groups.length - failed.length} of ${groups.length} groups passed${flaky.length > 0 ? ` (${flaky.length} flaky journey${flaky.length === 1 ? "" : "s"})` : ""} in ${minutes(Date.now() - started)} min — ${out}`);
  // This runner's own starts: "provider gate: up to 3 real turns at once, 0 other sessions (cap 4, default); …".
  const facts = gate?.facts(process.pid) ?? null;
  if (facts !== null) console.log(gateWords(facts));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "lanes.json"), `${JSON.stringify({ lanes: limit, wallMs: Date.now() - started, gate: facts, groups: [...first, ...again] }, null, 2)}\n`);
  gate?.close();
  process.exitCode = failed.length === 0 ? 0 : 1;
}
