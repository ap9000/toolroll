/** Read-only project feedback. Neither check authorization nor execution consumes this data. */
import { RUN_LEVEL_ACTION, liveQuickCommand } from "./check-levels.js";
import { isMapTest, type CodeMap } from "./code-map-shape.js";
import type { Store } from "./store.js";

type Sample = { passed: number[]; failed: number[]; excluded: number };
function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
  return { count: values.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}

/** From the recorded choice of check to its result, including check preparation. Never use
 * the whole builder runtime or mix in GitHub queue time. Bound the lookup by
 * project first, then use the run index for the actual level selected. */
export function checkInsights(store: Store, repo: string) {
  const commands = { quick: liveQuickCommand(store, repo)?.digest, full: store.liveVerifyCommand(repo)?.digest };
  const rows = store.handle.prepare(`WITH recent AS MATERIALIZED (
      SELECT run, purpose, head, command_digest FROM check_fact
      WHERE repo = ? ORDER BY recorded_at DESC, run DESC LIMIT 150
    )
    SELECT f.run, f.head, f.command_digest, f.purpose, r.exec_class, c.status, c.recorded_at, a.outcome, a.at, s.excerpt
    FROM recent f JOIN run r ON r.id = f.run
    LEFT JOIN code_map_snapshot s ON s.run = f.run AND s.state = 'map'
    LEFT JOIN run_check c ON c.run = f.run
    LEFT JOIN action_ledger a ON a.id = (
      SELECT max(id) FROM action_ledger INDEXED BY action_ledger_run
      WHERE action = ? AND source = 'work' AND run_id = f.run AND repo = ?
    )`).all(repo, RUN_LEVEL_ACTION, repo);
  const empty = (): Sample => ({ passed: [], failed: [], excluded: 0 });
  const groups = { quick: empty(), full: empty() };
  const emptyScore = () => ({ matched: 0, missed: 0, noPrediction: 0, unknown: 0, mixed: 0 });
  const predictions = { quick: emptyScore(), full: emptyScore() };
  const failures = failureFiles(store, repo, rows.filter(row => row["status"] === "failed").map(row => Number(row["run"])));
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    if (row["purpose"] !== "ordinary" || row["exec_class"] === "infrastructure") continue;
    const key = JSON.stringify([row["outcome"], row["command_digest"], row["head"]]);
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  let unknownLevel = 0, otherWorkloads = 0;
  for (const row of rows) {
    if (row["purpose"] !== "ordinary" || row["exec_class"] === "infrastructure") { otherWorkloads++; continue; }
    const level = row["outcome"], status = row["status"];
    if (level !== "quick" && level !== "full") { unknownLevel++; continue; }
    // A rerun or a new command must never erase a recorded prediction miss.
    if (status === "failed") {
      const score = predictions[level];
      const paths = predictedPaths(row["excerpt"]);
      const files = failures.get(Number(row["run"]));
      if (files?.mixed) score.mixed++;
      else if (paths === null || !files || !files.names.length || files.names.length > 100) score.unknown++;
      else if (!paths.size) score.noPrediction++;
      else if (files.names.some(file => paths.has(file))) score.matched++;
      else score.missed++;
    }
    const group = groups[level];
    const ms = Date.parse(String(row["recorded_at"])) - Date.parse(String(row["at"]));
    if (!commands[level] || commands[level] !== row["command_digest"] || !row["head"]
        || repeated.has(JSON.stringify([level, row["command_digest"], row["head"]]))
        || !Number.isFinite(ms) || ms <= 0 || (status !== "passed" && status !== "failed")) {
      group.excluded++;
      continue;
    }
    group[status].push(ms);
  }
  const stats = (group: Sample) => ({ passed: distribution(group.passed), failed: distribution(group.failed), excluded: group.excluded });
  const quick = stats(groups.quick);
  const budget = quick.passed.p50Ms === null || quick.passed.p95Ms === null ? "unknown"
    : quick.passed.p50Ms >= 30_000 || quick.passed.p95Ms >= 60_000 ? "over" : "within";
  return { measured: "Toolroll check selection to result, including check preparation", sampled: rows.length, unknownLevel, otherWorkloads, predictions,
    quick: { ...quick, budget }, full: stats(groups.full) };
}

/** The immutable admission snapshot precedes the outcome. A match means one
 * reported failing file was suggested. It says nothing about whether it ran early. */
function predictedPaths(excerpt: unknown): Set<string> | null {
  if (typeof excerpt !== "string") return null;
  const record = excerpt.split("\n").find(line => line.startsWith('{"codeMap"'));
  if (!record) return null;
  try {
    const map = JSON.parse(record)?.codeMap;
    if (!map?.base || map.base !== map.commit || !Array.isArray(map.suggestedTests)) return null;
    const paths = new Set<string>();
    for (const hint of map.suggestedTests) {
      if (typeof hint?.path !== "string") return null;
      paths.add(hint.path);
    }
    return paths;
  } catch { return null; }
}

/** One bounded lookup for the requested runs. Ignore mass failures rather than
 * letting one broken import crowd every other run out of the history. */
function failureFiles(store: Store, repo: string, runs: number[]) {
  const files = new Map<number, { names: string[]; mixed: boolean }>();
  if (!runs.length) return files;
  const rows = store.handle.prepare(`SELECT f.run,
      (SELECT json_group_array(identity) FROM (
        SELECT DISTINCT identity FROM check_result WHERE run = f.run
          AND identity >= 'file:' AND identity < 'file;' AND state = 'failed' AND source IN ('report','log')
          ORDER BY identity LIMIT 101
      )) AS failures
    FROM json_each(?) ids CROSS JOIN check_fact f
    WHERE f.run = ids.value AND f.repo = ?
      AND EXISTS (SELECT 1 FROM check_result c WHERE c.run = f.run AND c.identity = 'check'
        AND c.source = 'receipt' AND c.state = 'failed')`).all(JSON.stringify(runs), repo);
  for (const row of rows) {
    const identities = JSON.parse(String(row["failures"])) as string[];
    files.set(Number(row["run"]), { names: identities.map(id => id.slice(5)), mixed: false });
  }
  const mixed = store.handle.prepare(`SELECT DISTINCT failed_run FROM local_observation
    WHERE repo = ? AND failed_run IN (SELECT value FROM json_each(?))`).all(repo, JSON.stringify(runs));
  for (const row of mixed) {
    const entry = files.get(Number(row["failed_run"]));
    if (entry) entry.mixed = true;
  }
  return files;
}

export function recentFailures(store: Store, repo: string): Map<string, number> {
  const counts = new Map<string, number>();
  const runs = store.handle.prepare(`WITH recent AS MATERIALIZED (
      SELECT run FROM check_fact WHERE repo = ? ORDER BY recorded_at DESC, run DESC LIMIT 30
    ) SELECT r.id FROM recent f JOIN run r ON r.id = f.run WHERE r.exec_class IS NOT 'infrastructure'`).all(repo);
  for (const { names, mixed } of failureFiles(store, repo, runs.map(row => Number(row["id"]))).values()) {
    if (mixed || names.length > 100) continue;
    for (const file of names) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}

type Hint = { path: string; distance: number; failedRuns: number };
/** Keep only the nearest test layer for each source. Stop at shared hubs
 * instead of spending unbounded work inside the admission transaction. */
export function testHints(map: CodeMap, paths: readonly string[], failures: ReadonlyMap<string, number> = new Map()): Hint[] {
  if (!paths.length || paths.length > 64 || map.warnings.includes("edges-truncated")) return [];
  const files = new Map(map.files.filter(f => f.kind === "file" || f.kind === "exec").map(f => [f.path, f]));
  const importers = new Map<string, string[]>();
  for (const { from, to } of map.edges) {
    const incoming = importers.get(to);
    if (incoming) incoming.push(from);
    else importers.set(to, [from]);
  }
  const compare = (a: Hint, b: Hint) => a.distance - b.distance || b.failedRuns - a.failedRuns
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  let visits = 0;
  const groups: Hint[][] = [];
  for (const root of paths) {
    if (!files.has(root)) continue;
    const seen = new Set([root]);
    let layer = [root];
    for (let distance = 0; distance <= 3 && layer.length; distance++) {
      const hints = layer.filter(isMapTest).map(path => ({ path, distance, failedRuns: failures.get(path) ?? 0 }));
      if (hints.length) {
        const paired = files.get(root)?.test;
        groups.push(hints.sort((a, b) => Number(b.path === paired) - Number(a.path === paired) || compare(a, b)).slice(0, 8));
        break;
      }
      if (distance === 3) break;
      const next: string[] = [];
      for (const path of layer) {
        const file = files.get(path);
        if (!file) continue;
        const add = (name: string) => {
          if (!seen.has(name) && files.has(name)) { seen.add(name); next.push(name); }
        };
        if (file.test) add(file.test);
        for (const name of importers.get(path) ?? []) {
          if (++visits > 300_000) return [];
          add(name);
        }
      }
      layer = next;
    }
  }
  // Give each touched source a turn before offering a second test for one.
  const chosen = new Map<string, Hint>();
  for (let round = 0; round < 8 && chosen.size < 8; round++) {
    const batch = groups.flatMap(group => group.slice(round, round + 1)).sort(compare);
    if (!batch.length) break;
    for (const hint of batch) {
      if (!chosen.has(hint.path)) chosen.set(hint.path, hint);
      if (chosen.size === 8) break;
    }
  }
  return [...chosen.values()];
}
