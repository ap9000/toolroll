#!/usr/bin/env node
/**
 * Verify a prebuilt `dist/` artifact inside a CI shard checkout and refresh its mtimes so
 * `test/ensure-build.ts` recognizes the build as fresh (ci-candidate.mjs copies `dist/` before
 * `src/` alphabetically, which would otherwise leave `src/` newer than `dist/`).
 * Also restores execute bits on `dist/bin.js` and `dist/cli.js` (artifact zips strip POSIX modes)
 * and rejects any symlink inside `dist/`.
 */
import { chmodSync, lstatSync, readdirSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_DIST_FILES = Object.freeze([
  "cli.js",
  "bin.js",
  "ssr-workspace.js",
  "capabilities.json",
  "job-object-helper.ps1",
  "deploy-phase-data.json",
  "lfs-allowlist.json",
  "chrome-launch-config.json",
  "design/tokens.css",
  "design/kit.css",
  "browser/manifest.json",
  "browser/THIRD_PARTY_NOTICES.txt",
]);

/** Verify prebuilt `dist/` under `root`, set +x on CLI entrypoints, and touch all regular files in `dist/`. */
export function preparePrebuiltDist(root = DEFAULT_ROOT, now = new Date(Date.now() + 100)) {
  const distDir = join(root, "dist");
  const rootStat = lstatSync(distDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("prebuilt dist is not a regular directory");
  }
  for (const rel of REQUIRED_DIST_FILES) {
    const full = join(distDir, rel);
    let st;
    try { st = lstatSync(full); } catch { throw new Error(`missing required prebuilt dist file: dist/${rel}`); }
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`dist/${rel} is not a regular file`);
  }
  // Ensure every top-level non-test src/*.ts module has a compiled dist/*.js counterpart (matching test/ensure-build.ts).
  for (const name of readdirSync(join(root, "src"))) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".d.ts")) continue;
    const out = join(distDir, name.replace(/\.ts$/, ".js"));
    let st;
    try { st = lstatSync(out); } catch { throw new Error(`missing compiled module dist/${name.replace(/\.ts$/, ".js")}`); }
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`dist/${name.replace(/\.ts$/, ".js")} is not a regular file`);
  }
  chmodSync(join(distDir, "bin.js"), 0o755);
  chmodSync(join(distDir, "cli.js"), 0o755);
  let touched = 0;
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`refusing symlink in prebuilt dist: ${full}`);
      if (st.isDirectory()) { walk(full); continue; }
      if (!st.isFile()) throw new Error(`refusing non-regular entry in prebuilt dist: ${full}`);
      utimesSync(full, now, now);
      touched += 1;
    }
  };
  walk(distDir);
  return { touched };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootArg = process.argv.includes("--root") ? resolve(process.argv[process.argv.indexOf("--root") + 1] ?? "") : DEFAULT_ROOT;
  const { touched } = preparePrebuiltDist(rootArg);
  console.log(`prebuilt dist ready (${touched} files verified and refreshed)`);
}
