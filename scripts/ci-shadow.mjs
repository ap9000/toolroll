/** Advisory Linux unit-test replay. No commands, workflow outputs or permissions.
 * Run from the trusted base checkout. Only changed names cross the PR boundary.
 * Local experiment: node scripts/ci-shadow.mjs src/accent-colors.ts */
import { readdirSync, readFileSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inventory } from "./ci-shards.mjs";
import { planShards, readTimings } from "./ci-timings.mjs";
import { docsPath } from "./ci-scope.mjs";

const full = reason => ({ mode: "full", reason });
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

// Static literal imports, re-exports and import() calls. Runtime loading, fixtures
// and process boundaries can escape this approximation. Never use it as proof.
function graph(root) {
  const reverse = new Map();
  for (const dir of ["src", "test"]) {
    for (const entry of readdirSync(resolve(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const path = relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/");
      const source = readFileSync(resolve(root, path), "utf8");
      reverse.set(path, reverse.get(path) ?? new Set());
      for (const [, spec] of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](\.[^"'\r\n]+)["']/g)) {
        const name = posix.join(posix.dirname(path), spec).replace(/\.[jt]s$/, "");
        for (const target of [name + ".ts", name + "/index.ts"]) {
          if (!reverse.has(target)) reverse.set(target, new Set());
          reverse.get(target).add(path);
        }
      }
    }
  }
  return reverse;
}

export function predict(files, root = ".") {
  if (!Array.isArray(files) || !files.length || files.length >= 300) return full("missing or capped diff");
  const changed = [];
  for (const file of files) {
    if (file?.status !== "modified" || typeof file.filename !== "string") return full("unknown or structural change");
    if (docsPath(file.filename)) continue;
    if (!/^src\/[\w./-]+\.ts$/.test(file.filename) || posix.normalize(file.filename) !== file.filename
        || /(?:store|schema|migration|auth|grant|approval|fence|sandbox|security|billing|privacy|password|credential|release|deploy)/i.test(file.filename)) {
      return full("sensitive, shared or unsupported input");
    }
    changed.push(file.filename);
  }
  if (changed.length > 30) return full("broad change");
  if (!changed.length) return full("no source changes");
  const reverse = graph(root);
  const tests = new Set(inventory(root));
  const selected = new Map();
  const impacted = new Map();
  for (const path of changed) {
    const reached = new Map([[path, 0]]);
    const linked = new Set();
    let nearest = Infinity;
    impacted.set(path, linked);
    for (const [file, distance] of reached) {
      if (tests.has(file)) {
        if (!selected.has(file) || distance < selected.get(file).distance) selected.set(file, { file, affectedBy: path, distance });
        // A ubiquitous importer such as serve.ts can pull in a thousand
        // unrelated files. Only the nearest layer competes for early feedback.
        nearest = Math.min(nearest, distance);
        if (distance === nearest) linked.add(file);
      }
      for (const importer of reverse.get(file) ?? []) {
        if (!reached.has(importer)) reached.set(importer, distance + 1);
      }
    }
    if (!linked.size) return full("unmapped change");
  }
  const timings = readTimings(resolve(root, "test/timings.json"));
  const candidates = [...selected.values()].sort((a, b) => a.distance - b.distance || a.file.localeCompare(b.file, "en"));
  const priority = new Set([...impacted.values()].flatMap(files => [...files]));
  const first = [];
  let estimate = 0;
  for (const { file } of candidates) {
    if (!priority.has(file)) continue;
    const { shards } = planShards([...first, file], timings, 1);
    if (shards[0].estimate <= 20) {
      first.push(file);
      estimate = shards[0].estimate;
    }
  }
  for (const [path, linked] of impacted) {
    if (tests.has(path) ? !first.includes(path) : !first.some(file => linked.has(file))) {
      return full("feedback budget leaves a change uncovered");
    }
  }
  return { mode: "subset", inventory: tests.size, estimatedWorkerWallSeconds: Math.ceil(estimate), first, candidates };
}

// GitHub compare stops at 300 files. Reject the boundary itself and any
// mismatch between the graph, merge base, and exact completed attempt.
export async function replay(run, revision, api) {
  try {
    return await compareAttempt(run, revision, api);
  } catch {
    return { mode: "unavailable", reason: "comparison or graph failed" };
  }
}

async function compareAttempt(run, revision, api) {
  const pr = run.pull_requests?.length === 1 ? run.pull_requests[0] : null;
  const base = pr?.base?.sha, head = run.head_sha;
  if (run.run_attempt !== 1 || !["success", "failure"].includes(run.conclusion)) return full("excluded attempt");
  if (!sha(base) || !sha(head) || base !== revision || head !== pr.head?.sha || pr.base.ref !== "main"
      || !pr.head.ref || pr.head.ref.startsWith("release-")) return full("missing, stale or release comparison");
  const comparison = await api("/compare/" + base + "..." + head + "?per_page=1");
  if (comparison?.merge_base_commit?.sha !== base || comparison.base_commit?.sha !== base) return full("base drift");
  return { base, head, ...predict(comparison.files) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The CLI prints paths for local inspection. Actions records paths only in the metrics artifact.
  if (process.env.GITHUB_ACTIONS === "true") throw new Error("Use ci-run-metrics.mjs in GitHub Actions");
  const files = process.argv.slice(2).map(filename => ({ filename, status: "modified" }));
  process.stdout.write(JSON.stringify(predict(files), null, 2) + "\n");
}
