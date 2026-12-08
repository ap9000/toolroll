#!/usr/bin/env node
/**
 * Packaging script for `toolroll-engine` (parallel to scripts/tui-build.mjs):
 * ships inside the single `toolroll` npm tarball at `dist/engine/<platform>-<arch>/toolroll-engine`
 * for darwin-arm64, darwin-x64, linux-x64, and linux-arm64.
 *
 *   node scripts/engine-build.mjs --bundle <dir> [--reports <dir>] [--targets <list>] [--profile release]
 *   node scripts/engine-build.mjs --adopt <dir> --reports <dir> [--targets <list>]
 *   node scripts/engine-build.mjs --verify [--reports <dir>] [--targets <list>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLATFORMS, binaryProblems, headerOf } from "./tui-build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tui = join(root, "tui");
export const ENGINE_BINARY = "toolroll-engine";
export const ENGINE_SELF_CHECK = /^toolroll-engine \S+ schema (\d+) shape ([0-9a-f]{64}) sqlite (\d+\.\d+\.\d+)$/;
export const bundledEngine = (dir, name) => join(dir, name, ENGINE_BINARY);

function hostPlatform() {
  return `${process.platform}-${process.arch}`;
}

function sha256Of(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function runChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}): ${String(res.stderr).trim()}`);
  }
  return String(res.stdout).trim();
}

function expectedContract() {
  const raw = JSON.parse(readFileSync(join(tui, "crates", "toolroll-engine", "src", "schema-contract.json"), "utf8"));
  return { schemaVersion: Number(raw.schemaVersion), baselineShapeSha256: String(raw.baselineShapeSha256) };
}

function verifySelfCheckLine(line, expected) {
  const m = ENGINE_SELF_CHECK.exec(line.trim());
  if (m === null) throw new Error(`invalid self-check output: ${line}`);
  if (Number(m[1]) !== expected.schemaVersion) {
    throw new Error(`schema version mismatch: got ${m[1]}, expected ${expected.schemaVersion}`);
  }
  if (m[2] !== expected.baselineShapeSha256) {
    throw new Error(`baseline shape mismatch: got ${m[2]}, expected ${expected.baselineShapeSha256}`);
  }
  const [maj, min] = m[3].split(".").map(Number);
  if (maj < 3 || (maj === 3 && min < 54)) {
    throw new Error(`bundled sqlite ${m[3]} is below required 3.54.0`);
  }
}

function parseArgs(argv) {
  const out = { mode: null, dir: null, reports: null, targets: [hostPlatform()], profile: "release" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); i += 1; return argv[i]; };
    if (a === "--bundle") { out.mode = "bundle"; out.dir = resolve(next()); }
    else if (a === "--adopt") { out.mode = "adopt"; out.dir = resolve(next()); }
    else if (a === "--verify") { out.mode = "verify"; }
    else if (a === "--reports") { out.reports = resolve(next()); }
    else if (a === "--targets") { out.targets = next().split(",").map(s => s.trim()).filter(Boolean); }
    else if (a === "--profile") { out.profile = next(); }
    else throw new Error(`unknown option ${a}`);
  }
  return out;
}

function bundleTargets({ dir, reports, targets, profile }) {
  const expected = expectedContract();
  const host = hostPlatform();
  for (const name of targets) {
    const spec = PLATFORMS[name];
    if (spec === undefined) throw new Error(`unknown target ${name}`);
    const cargoArgs = ["build", "--locked", "-p", ENGINE_BINARY, "--profile", profile, "--target", spec.target];
    const env = { ...process.env };
    if (spec.os === "linux") {
      env[`CC_${spec.target.replaceAll("-", "_")}`] = "musl-gcc";
      env.CFLAGS = `${env.CFLAGS ?? ""} -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION`.trim();
    }
    execFileSync("cargo", cargoArgs, { cwd: tui, stdio: "inherit", env });
    const built = join(tui, "target", spec.target, profile, ENGINE_BINARY);
    const outPath = bundledEngine(dir, name);
    mkdirSync(dirname(outPath), { recursive: true });
    copyFileSync(built, outPath);
    chmodSync(outPath, 0o755);
    if (spec.os === "darwin" && process.platform === "darwin") {
      runChecked("/usr/bin/codesign", ["--force", "--sign", "-", outPath]);
      runChecked("/usr/bin/codesign", ["-v", "--strict", outPath]);
    }
    let selfCheck = null;
    if (name === host) {
      selfCheck = runChecked(outPath, ["--version"]);
      verifySelfCheckLine(selfCheck, expected);
    }
    const report = {
      target: name,
      sha256: sha256Of(outPath),
      size: lstatSync(outPath).size,
      selfCheck,
    };
    if (reports !== null) {
      mkdirSync(reports, { recursive: true });
      writeFileSync(join(reports, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(`engine-build: bundled ${name} (${report.size} bytes, sha256 ${report.sha256.slice(0, 12)}…)`);
  }
}

function adoptTargets({ dir, reports, targets }) {
  if (reports === null) throw new Error("--adopt requires --reports <dir>");
  for (const name of targets) {
    const src = bundledEngine(dir, name);
    const reportPath = join(reports, `${name}.json`);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const actual = sha256Of(src);
    if (actual !== report.sha256) throw new Error(`sha256 mismatch for ${name}: ${actual} !== ${report.sha256}`);
    const dst = bundledEngine(join(root, "dist", "engine"), name);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    chmodSync(dst, 0o755);
  }
}

async function verifyTargets({ reports, targets }) {
  const baseline = await import(pathToFileURL(join(root, "dist", "store-baseline.js")).href);
  const expected = { schemaVersion: baseline.BASELINE_SCHEMA_VERSION, baselineShapeSha256: baseline.BASELINE_SHAPE_SHA256 };
  const host = hostPlatform();
  for (const name of targets) {
    const bin = bundledEngine(join(root, "dist", "engine"), name);
    if (!existsSync(bin)) throw new Error(`missing bundled binary: ${bin}`);
    const stat = lstatSync(bin);
    const bytes = readFileSync(bin);
    const header = headerOf(bytes);
    if (header.why !== undefined) throw new Error(`${name}: ${header.why}`);
    const fileOut = spawnSync("/usr/bin/file", ["-b", bin], { encoding: "utf8" }).stdout?.trim() ?? null;
    const lipoOut = process.platform === "darwin" && name.startsWith("darwin-")
      ? spawnSync("/usr/bin/lipo", ["-archs", bin], { encoding: "utf8" }).stdout?.trim() ?? null : null;
    const codesignRun = process.platform === "darwin" && name.startsWith("darwin-")
      ? spawnSync("/usr/bin/codesign", ["-v", "--strict", bin], { encoding: "utf8" }) : null;
    const codesignOut = codesignRun === null ? null : codesignRun.status === 0 ? "valid" : String(codesignRun.stderr || codesignRun.stdout).trim();
    const problems = binaryProblems(name, { mode: stat.mode, isFile: stat.isFile(), bytes, file: fileOut, lipo: lipoOut, codesign: codesignOut });
    if (problems.length > 0) throw new Error(`${name}: ${problems.join("; ")}`);
    if (reports !== null) {
      const report = JSON.parse(readFileSync(join(reports, `${name}.json`), "utf8"));
      if (sha256Of(bin) !== report.sha256) throw new Error(`${name}: sha256 mismatch against report`);
      if (typeof report.selfCheck === "string") verifySelfCheckLine(report.selfCheck, expected);
    }
    if (name === host) {
      verifySelfCheckLine(runChecked(bin, ["--version"]), expected);
    }
    console.log(`engine-build: verified ${name} (${bin})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "bundle") bundleTargets(opts);
  else if (opts.mode === "adopt") adoptTargets(opts);
  else if (opts.mode === "verify") await verifyTargets(opts);
  else {
    console.error("usage: node scripts/engine-build.mjs --bundle <dir> | --adopt <dir> --reports <dir> | --verify");
    process.exit(2);
  }
}
