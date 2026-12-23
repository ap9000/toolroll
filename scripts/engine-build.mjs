#!/usr/bin/env node
/**
 * Packaging script for `toolroll-engine` (parallel to scripts/tui-build.mjs):
 * ships inside the single `toolroll` npm tarball at `dist/engine/<platform>-<arch>/toolroll-engine`
 * for darwin-arm64, darwin-x64, linux-x64, and linux-arm64.
 *
 *   node scripts/engine-build.mjs --bundle <dir> [--reports <dir>] [--targets <list>] [--profile release]
 *   node scripts/engine-build.mjs --bundle-host <dir> [--profile ci]
 *   node scripts/engine-build.mjs --verify-host <dir>
 *   node scripts/engine-build.mjs --ensure [--profile ci] [--require]
 *   node scripts/engine-build.mjs --adopt <dir> --reports <dir> [--targets <list>]
 *   node scripts/engine-build.mjs --verify [--reports <dir>] [--targets <list>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLATFORMS, binaryProblems } from "./tui-build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tui = join(root, "tui");
const engineCrate = join(tui, "crates", "toolroll-engine");
export const ENGINE_BINARY = "toolroll-engine";
export const ENGINE_SELF_CHECK = /^toolroll-engine \S+ schema (\d+) shape ([0-9a-f]{64}) sqlite (\d+\.\d+\.\d+)$/;
export const bundledEngine = (dir, name) => join(dir, name, ENGINE_BINARY);

function hostPlatform() {
  return `${process.platform}-${process.arch}`;
}

function sha256Of(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The offline deploy build pins Cargo and requires the engine. npm prepends its own bin folders to PATH.
const deployToolchain = process.env.TOOLROLL_DEPLOY_TOOLCHAIN;
const cargo = deployToolchain ? join(deployToolchain, "bin", "cargo") : "cargo";
function cargoEnv(extra = {}) {
  if (deployToolchain) return { ...process.env, PATH: `${dirname(cargo)}:${process.env.PATH}`, ...extra };
  const pathParts = [
    "/opt/homebrew/opt/rustup/bin",
    join(homedir(), ".cargo", "bin"),
    process.env.PATH ?? "/usr/bin:/bin",
  ];
  return { ...process.env, PATH: pathParts.join(":"), ...extra };
}

function hasCargo() {
  const probe = spawnSync(cargo, ["--version"], { encoding: "utf8", env: cargoEnv(), timeout: 10_000 });
  return probe.status === 0;
}

function tool(command, args) {
  const ran = spawnSync(command, args, {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
    timeout: 30_000,
  });
  return ran.error === undefined ? { status: ran.status, out: `${ran.stdout ?? ""}`.trim(), err: `${ran.stderr ?? ""}`.trim() } : null;
}

function toolsSay(name, path) {
  const file = tool("file", ["-b", path]);
  const onMac = process.platform === "darwin" && PLATFORMS[name]?.os === "darwin";
  const lipo = onMac ? tool("lipo", ["-archs", path]) : null;
  const codesign = onMac ? tool("codesign", ["-v", "--strict", path]) : null;
  return {
    file: file === null || file.status !== 0 ? null : file.out,
    lipo: lipo === null ? null : lipo.status === 0 ? lipo.out : `exit ${lipo.status}`,
    codesign: codesign === null ? null : codesign.status === 0 ? "valid" : codesign.err || `exit ${codesign.status}`,
  };
}

function runSelfCheck(binary) {
  const ran = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return ran.status === 0 ? `${ran.stdout ?? ""}`.trim() : `exit ${ran.status ?? ran.signal ?? ran.error?.code}`;
}

export function expectedContract(packageRoot = root) {
  const raw = JSON.parse(readFileSync(join(packageRoot, "tui", "crates", "toolroll-engine", "src", "schema-contract.json"), "utf8"));
  return { schemaVersion: Number(raw.schemaVersion), baselineShapeSha256: String(raw.baselineShapeSha256) };
}

/** Problems with one engine self-check line against expected schema version, shape hash, and SQLite floor. */
export function engineSelfCheckProblems(name, line, expected) {
  const text = String(line ?? "").trim();
  const m = ENGINE_SELF_CHECK.exec(text);
  if (m === null) return [`${name}: its self-check said ${JSON.stringify(text.slice(0, 120))}`];
  const problems = [];
  if (Number(m[1]) !== expected.schemaVersion) {
    problems.push(`${name}: schema version mismatch (got ${m[1]}, expected ${expected.schemaVersion})`);
  }
  if (m[2] !== expected.baselineShapeSha256) {
    problems.push(`${name}: baseline shape mismatch (got ${m[2].slice(0, 12)}…, expected ${expected.baselineShapeSha256.slice(0, 12)}…)`);
  }
  const [maj, min] = m[3].split(".").map(Number);
  if (maj < 3 || (maj === 3 && min < 54)) {
    problems.push(`${name}: bundled sqlite ${m[3]} is below required 3.54.0`);
  }
  return problems;
}

/** Problems with `npm pack --dry-run --json`'s file list: exactly `names`' binaries under dist/engine, each mode 0755. */
export function enginePackProblems(files, names) {
  const problems = [];
  const under = files.filter(one => String(one.path).startsWith("dist/engine/"));
  for (const name of names) {
    const entry = under.find(one => one.path === `dist/engine/${name}/${ENGINE_BINARY}`);
    if (entry === undefined) problems.push(`the package doesn't hold dist/engine/${name}/${ENGINE_BINARY}`);
    else if ((entry.mode & 0o777) !== 0o755) problems.push(`the package holds dist/engine/${name}/${ENGINE_BINARY} as mode ${(entry.mode & 0o777).toString(8)}, not 755`);
  }
  const wanted = new Set(names.map(name => `dist/engine/${name}/${ENGINE_BINARY}`));
  for (const one of under) if (!wanted.has(one.path)) problems.push(`the package holds an unexpected file ${one.path}`);
  return problems;
}

/** Before anything runs: each target's binary at `dir` must match its build report's sha256. Reads only. */
export function engineReportMismatches(dir, reports, targets) {
  const problems = [];
  for (const name of targets) {
    let report = null;
    let bytes = null;
    try { report = JSON.parse(readFileSync(join(reports, `${name}.json`), "utf8")); } catch { problems.push(`${name}: no build report`); continue; }
    try { const st = lstatSync(bundledEngine(dir, name)); if (st.isFile()) bytes = readFileSync(bundledEngine(dir, name)); } catch { /* reported below */ }
    if (bytes === null) { problems.push(`${name}: no binary at ${bundledEngine(dir, name)}`); continue; }
    const reportTarget = report?.platform ?? report?.target;
    if (reportTarget !== name || report?.sha256 !== sha256Of(bytes)) {
      problems.push(`${name}: not the file its build reported (sha256 ${sha256Of(bytes).slice(0, 12)}…, report ${String(report?.sha256).slice(0, 12)}…)`);
    }
  }
  return problems;
}

function place(name, from, to, { mustSign }) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, 0o755);
  if (PLATFORMS[name].os !== "darwin") return;
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", to]);
    execFileSync("/usr/bin/codesign", ["-v", "--strict", to]);
  } else if (mustSign) {
    throw new Error(`${name}: a macOS binary is signed only on a Mac`);
  }
}

export function latestEngineSourceMtimeMs(packageRoot = root) {
  const tuiDir = join(packageRoot, "tui");
  const crateDir = join(tuiDir, "crates", "toolroll-engine");
  let latest = 0;
  const check = file => {
    try { const m = statSync(file).mtimeMs; if (m > latest) latest = m; } catch { /* missing */ }
  };
  check(join(tuiDir, "Cargo.toml"));
  check(join(tuiDir, "Cargo.lock"));
  check(join(tuiDir, "rust-toolchain.toml"));
  check(join(tuiDir, "rust-toolchain"));
  check(join(packageRoot, "rust-toolchain.toml"));
  check(join(packageRoot, "rust-toolchain"));
  check(join(packageRoot, "src", "lfs-allowlist.json"));
  check(join(packageRoot, "scripts", "engine-build.mjs"));
  check(join(packageRoot, "scripts", "tui-build.mjs"));
  const walk = dir => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else check(full);
    }
  };
  walk(crateDir);
  walk(join(tuiDir, ".cargo"));
  walk(join(packageRoot, ".cargo"));
  return latest;
}

function bundleTargets({ dir, reports, targets, profile }) {
  const expected = expectedContract();
  const host = hostPlatform();
  let failed = false;
  for (const name of targets) {
    const spec = PLATFORMS[name];
    if (spec === undefined) { console.error(`unknown target ${name}`); return 2; }
    const started = Date.now();
    const cargoArgs = ["build", "--locked", "-p", ENGINE_BINARY, "--profile", profile, "--target", spec.target];
    const extraEnv = {};
    if (spec.os === "linux") {
      const targetUpper = spec.target.toUpperCase().replaceAll("-", "_");
      const targetLower = spec.target.replaceAll("-", "_");
      extraEnv[`CC_${targetLower}`] = "musl-gcc";
      extraEnv[`CARGO_TARGET_${targetUpper}_LINKER`] = "rust-lld";
      extraEnv.CFLAGS = `${process.env.CFLAGS ?? ""} -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION`.trim();
    }
    execFileSync("cargo", cargoArgs, { cwd: tui, stdio: "inherit", env: cargoEnv(extraEnv) });
    const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(tui, "target");
    const built = join(targetDir, spec.target, profile, ENGINE_BINARY);
    const outPath = bundledEngine(dir, name);
    place(name, built, outPath, { mustSign: true });
    const bytes = readFileSync(outPath);
    const stat = lstatSync(outPath);
    const problems = binaryProblems(name, { mode: stat.mode, isFile: stat.isFile(), bytes, ...toolsSay(name, outPath) });
    const selfCheck = name === host ? runSelfCheck(outPath) : null;
    if (selfCheck !== null) problems.push(...engineSelfCheckProblems(name, selfCheck, expected));
    const report = {
      platform: name,
      target: name,
      profile,
      sha256: sha256Of(bytes),
      bytes: bytes.length,
      size: bytes.length,
      selfCheck,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      problems,
    };
    if (reports !== null) {
      mkdirSync(reports, { recursive: true });
      writeFileSync(join(reports, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
    }
    console.log(JSON.stringify(report));
    if (problems.length > 0) failed = true;
  }
  return failed ? 1 : 0;
}

/** Fast host-native build for CI unit/git shards and local builds (avoids requiring musl-tools on Ubuntu). */
function bundleHost({ dir, profile }) {
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) {
    console.error(`unsupported host platform for toolroll-engine: ${host}`);
    return 1;
  }
  const expected = expectedContract();
  const cargoArgs = ["build", "--locked", "-p", ENGINE_BINARY, "--profile", profile];
  execFileSync(cargo, cargoArgs, { cwd: tui, stdio: "inherit", env: cargoEnv() });
  const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(tui, "target");
  const built = join(targetDir, profile, ENGINE_BINARY);
  const outPath = bundledEngine(dir, host);
  place(host, built, outPath, { mustSign: true });
  const selfCheck = runSelfCheck(outPath);
  const problems = engineSelfCheckProblems(host, selfCheck, expected);
  if (problems.length > 0) {
    for (const p of problems) console.error(`REFUSED: ${p}`);
    return 1;
  }
  const bytes = readFileSync(outPath);
  console.log(`engine-build: bundled host ${host} (${bytes.length} bytes, sha256 ${sha256Of(bytes).slice(0, 12)}…, ${selfCheck})`);
  return 0;
}

function ensureDarwinSignature(name, targetPath) {
  if (PLATFORMS[name]?.os !== "darwin" || process.platform !== "darwin") return;
  const sig = tool("codesign", ["-v", "--strict", targetPath]);
  if (sig !== null && sig.status === 0) return;
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", targetPath]);
  execFileSync("/usr/bin/codesign", ["-v", "--strict", targetPath]);
}

/** Verify a restored/pre-built host binary in `<dir>/<host>/toolroll-engine` before trusting it in CI. */
export function verifyHostEngine({ dir, packageRoot = root }) {
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) {
    console.error(`REFUSED: unsupported host platform for toolroll-engine: ${host}`);
    return 1;
  }
  const targetPath = bundledEngine(dir, host);
  const hostDir = join(dir, host);
  let st;
  try { st = lstatSync(targetPath); } catch {
    console.error(`REFUSED: ${host}: no binary at ${targetPath}`);
    return 1;
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    console.error(`REFUSED: ${host}: ${targetPath} is not a regular file`);
    return 1;
  }
  if (readdirSync(hostDir).some(one => one !== ENGINE_BINARY)) {
    console.error(`REFUSED: ${host}: ${hostDir} holds something besides ${ENGINE_BINARY}`);
    return 1;
  }
  try {
    chmodSync(targetPath, 0o755);
    ensureDarwinSignature(host, targetPath);
  } catch (error) {
    console.error(`REFUSED: ${host}: ${String(error?.message ?? error)}`);
    return 1;
  }
  const expected = expectedContract(packageRoot);
  const selfCheck = runSelfCheck(targetPath);
  const problems = engineSelfCheckProblems(host, selfCheck, expected);
  if (problems.length > 0) {
    for (const p of problems) console.error(`REFUSED: ${p}`);
    return 1;
  }
  const bytes = readFileSync(targetPath);
  console.log(`engine-build: verified host ${host} (${bytes.length} bytes, sha256 ${sha256Of(bytes).slice(0, 12)}…, ${selfCheck})`);
  return 0;
}

/** Ensure dist/engine/<host>/toolroll-engine is present and up-to-date without disturbing adopted release binaries. */
function ensureHostEngine({ profile, requireCargo }) {
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) return deployToolchain ? 1 : 0;
  const expected = expectedContract();
  const targetPath = bundledEngine(join(root, "dist", "engine"), host);
  const trustCachedMtime = process.env.TOOLROLL_ENGINE_CACHE_HIT === "true";
  // The deploy check builds this checkout with the pinned compiler, even after a previous attempt.
  if (!deployToolchain && existsSync(targetPath)) {
    try {
      const st = lstatSync(targetPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        if (trustCachedMtime) {
          if ((st.mode & 0o777) !== 0o755) chmodSync(targetPath, 0o755);
          ensureDarwinSignature(host, targetPath);
        }
        const mode = lstatSync(targetPath).mode & 0o777;
        if (mode === 0o755) {
          const selfCheck = runSelfCheck(targetPath);
          const problems = engineSelfCheckProblems(host, selfCheck, expected);
          // Never overwrite an already-valid binary if its mtime is newer than Rust sources (e.g. CI artifact or --adopt),
          // or when CI restored an exact-input-hash cache hit (tar preserves the older build timestamp).
          if (problems.length === 0 && (trustCachedMtime || st.mtimeMs >= latestEngineSourceMtimeMs() || !hasCargo())) {
            return 0;
          }
        }
      }
    } catch { /* rebuild below */ }
  }
  if (!hasCargo()) {
    const msg = `engine-build: cargo not found and ${targetPath} is absent/stale`;
    if (requireCargo || deployToolchain) { console.error(`REFUSED: ${msg}`); return 1; }
    console.log(`${msg}; skipping host engine build`);
    return 0;
  }
  return bundleHost({ dir: join(root, "dist", "engine"), profile });
}

/** Copy downloaded binaries into `<into>/<platform>-<arch>/toolroll-engine`, mode 0755, only after sha256 verification. */
export function adoptEngine({ targets, from, reports, into = join(root, "dist", "engine") }) {
  if (reports === null) {
    console.error("REFUSED: --adopt needs --reports (each binary is checked against its build's report first)");
    return 1;
  }
  const mismatched = engineReportMismatches(from, reports, targets);
  if (mismatched.length > 0) {
    for (const one of mismatched) console.error(`REFUSED: ${one}`);
    return 1;
  }
  for (const name of targets) {
    const folder = join(into, name);
    if (existsSync(folder) && readdirSync(folder).some(one => one !== ENGINE_BINARY)) {
      console.error(`REFUSED: ${folder} holds something besides ${ENGINE_BINARY}`);
      return 1;
    }
    mkdirSync(folder, { recursive: true });
    copyFileSync(bundledEngine(from, name), bundledEngine(into, name));
    chmodSync(bundledEngine(into, name), 0o755);
    console.log(`placed ${name}: dist/engine/${name}/${ENGINE_BINARY} (sha256 ${sha256Of(readFileSync(bundledEngine(into, name)))})`);
  }
  return 0;
}

export async function verifyEngine({ targets, reports, packageRoot = root }) {
  const into = join(packageRoot, "dist", "engine");
  if (reports !== null) {
    const mismatched = engineReportMismatches(into, reports, targets);
    if (mismatched.length > 0) {
      for (const one of mismatched) console.error(`REFUSED: ${one}`);
      return 1;
    }
  }
  const baselinePath = join(packageRoot, "dist", "store-baseline.js");
  if (!existsSync(baselinePath)) {
    console.error(`REFUSED: no ${baselinePath} (build first: npm run build)`);
    return 1;
  }
  const baseline = await import(pathToFileURL(baselinePath).href);
  const expected = {
    schemaVersion: Number(baseline.BASELINE_SCHEMA_VERSION),
    baselineShapeSha256: String(baseline.BASELINE_SHAPE_SHA256),
  };
  const host = hostPlatform();
  const problems = [];
  const checked = [];
  for (const name of targets) {
    const bin = bundledEngine(into, name);
    let stat;
    try { stat = lstatSync(bin); } catch { problems.push(`${name}: no binary at dist/engine/${name}/${ENGINE_BINARY}`); continue; }
    const bytes = stat.isFile() ? readFileSync(bin) : Buffer.alloc(0);
    const found = binaryProblems(name, { mode: stat.mode, isFile: stat.isFile(), bytes, ...toolsSay(name, bin) });
    problems.push(...found);
    if (name === host && found.length === 0) {
      problems.push(...engineSelfCheckProblems(name, runSelfCheck(bin), expected));
    }
    let report = null;
    if (reports !== null) {
      try { report = JSON.parse(readFileSync(join(reports, `${name}.json`), "utf8")); } catch { report = null; }
    }
    const recordedCheck = report?.selfCheck ?? report?.self_check ?? null;
    if (report !== null) problems.push(...engineSelfCheckProblems(name, recordedCheck, expected));
    else if (name !== host) problems.push(`${name}: no self-check recorded on its own platform (--reports)`);
    checked.push({ platform: name, sha256: sha256Of(bytes), bytes: bytes.length });
  }
  const packed = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: packageRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  let listing = null;
  try { listing = JSON.parse(packed.stdout)[0]; } catch {
    problems.push(`npm pack --dry-run failed: ${`${packed.stderr ?? ""}`.trim().split("\n").slice(-3).join(" ")}`);
  }
  if (listing !== null && listing !== undefined) problems.push(...enginePackProblems(listing.files ?? [], targets));
  console.log(JSON.stringify({ expected, checked, package: listing == null ? null : { size: listing.size, unpackedSize: listing.unpackedSize, entryCount: listing.entryCount }, problems }, null, 2));
  if (problems.length > 0) {
    for (const one of problems) console.error(`REFUSED: ${one}`);
    return 1;
  }
  console.log(`verified engine: ${targets.join(", ")} (schema ${expected.schemaVersion}, shape ${expected.baselineShapeSha256.slice(0, 12)}…)`);
  return 0;
}

function parseArgs(argv) {
  const out = { mode: null, dir: null, reports: null, targets: Object.keys(PLATFORMS), profile: "release", requireCargo: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); i += 1; return argv[i]; };
    if (a === "--bundle") { out.mode = "bundle"; out.dir = resolve(next()); }
    else if (a === "--bundle-host") { out.mode = "bundle-host"; out.dir = resolve(next()); }
    else if (a === "--verify-host") { out.mode = "verify-host"; out.dir = resolve(next()); }
    else if (a === "--ensure") { out.mode = "ensure"; }
    else if (a === "--require") { out.requireCargo = true; }
    else if (a === "--adopt") { out.mode = "adopt"; out.dir = resolve(next()); }
    else if (a === "--verify") { out.mode = "verify"; }
    else if (a === "--reports") { out.reports = resolve(next()); }
    else if (a === "--targets") { out.targets = next().split(",").map(s => s.trim()).filter(Boolean); }
    else if (a === "--profile") { out.profile = next(); }
    else throw new Error(`unknown option ${a}`);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "bundle") process.exit(bundleTargets(opts));
  if (opts.mode === "bundle-host") process.exit(bundleHost(opts));
  if (opts.mode === "verify-host") process.exit(verifyHostEngine({ dir: opts.dir }));
  if (opts.mode === "ensure") process.exit(ensureHostEngine(opts));
  if (opts.mode === "adopt") process.exit(adoptEngine({ targets: opts.targets, from: opts.dir, reports: opts.reports }));
  if (opts.mode === "verify") process.exit(await verifyEngine({ targets: opts.targets, reports: opts.reports }));
  console.error("usage: node scripts/engine-build.mjs --bundle <dir> | --bundle-host <dir> | --verify-host <dir> | --ensure | --adopt <dir> --reports <dir> | --verify");
  process.exit(2);
}
