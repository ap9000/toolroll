import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  bundledEngine,
  ENGINE_BINARY,
  engineSelfCheckProblems,
  expectedContract,
  latestEngineSourceMtimeMs,
  verifyHostEngine,
} from "../scripts/engine-build.mjs";
import { KIND_SPECS } from "../scripts/package-reuse.mjs";
import { PLATFORMS } from "../scripts/tui-build.mjs";
import { formatDurationMs } from "./hang-guard.js";

export const DIST_BUILD_TIMEOUT_MS = 3 * 60_000;
export const FULL_BUILD_TIMEOUT_MS = 10 * 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const KILL_GRACE_MS = 500;
const MAX_SIBLING_CANDIDATES = 25;

/** CLI integration tests are required even on a fresh checkout. Build once,
 * before workers import tests, only when published runtime inputs changed. */
export function buildIsStale(root: string): boolean {
  const runtimeOutput = join(root, "dist", "cli.js");
  if (!existsSync(runtimeOutput)) return true;
  const runtimeBuiltAt = statSync(runtimeOutput).mtimeMs;
  const buildInputs = [
    "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json",
    "tsconfig.browser.json", "scripts/build-dist.mjs", "scripts/browser-build.mjs", "scripts/postbuild.mjs",
    "THIRD_PARTY_NOTICES.md",
  ];
  if (buildInputs.some(input => !existsSync(join(root, input)) || statSync(join(root, input)).mtimeMs > runtimeBuiltAt)) return true;

  if (readdirSync(join(root, "src")).some(name => {
    if ((!name.endsWith(".ts") || name.endsWith(".test.ts")) && name !== "job-object-helper.ps1") return false;
    if (name.endsWith(".d.ts")) return statSync(join(root, "src", name)).mtimeMs > runtimeBuiltAt;
    const output = join(root, "dist", name.replace(/\.ts$/, ".js"));
    return !existsSync(output) || statSync(join(root, "src", name)).mtimeMs > statSync(output).mtimeMs;
  })) return true;
  // Signal's generated token sheet, the revamp kit's sheet and the deployment phase table's data.
  for (const sheet of [join("design", "tokens.css"), join("design", "kit.css"), "deploy-phase-data.json"]) {
    const built = join(root, "dist", sheet);
    if (!existsSync(built) || statSync(join(root, "src", sheet)).mtimeMs > statSync(built).mtimeMs) return true;
  }

  // The bundles carry their content hash in their names; the manifest names them (scripts/browser-build.mjs).
  const browserOutputs = ["manifest.json", "THIRD_PARTY_NOTICES.txt"].map(name => join(root, "dist", "browser", name));
  if (browserOutputs.some(output => !existsSync(output))) return true;
  const browserBuiltAt = Math.min(...browserOutputs.map(output => statSync(output).mtimeMs));
  const newerBrowserInput = (directory: string): boolean => {
    if (!existsSync(directory) || statSync(directory).mtimeMs > browserBuiltAt) return true;
    return readdirSync(directory, { withFileTypes: true }).some(entry => {
      if (/\.test\.tsx?$/.test(entry.name)) return false;
      const path = join(directory, entry.name);
      // Directory mtimes also catch deleted imports; file-only scans miss them.
      return entry.isDirectory() ? newerBrowserInput(path) : statSync(path).mtimeMs > browserBuiltAt;
    });
  };
  // The browser's Tailwind theme imports Signal's generated theme.css.
  return newerBrowserInput(join(root, "src", "browser")) || newerBrowserInput(join(root, "src", "design"));
}

/** Resolve build timeout from TOOLROLL_ENSURE_BUILD_TIMEOUT_MS, or default by whether Rust engine needs compiling. */
export function resolveEnsureBuildTimeoutMs(needsEngineBuild: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["TOOLROLL_ENSURE_BUILD_TIMEOUT_MS"];
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`TOOLROLL_ENSURE_BUILD_TIMEOUT_MS must be a positive number of milliseconds (got ${JSON.stringify(raw)})`);
    }
    return Math.floor(parsed);
  }
  return needsEngineBuild ? FULL_BUILD_TIMEOUT_MS : DIST_BUILD_TIMEOUT_MS;
}

/** Exact SHA-256 fingerprint over all local disk files matching `KIND_SPECS.engine` (never follows symlinks). */
export function engineSourceFingerprint(packageRoot: string): string | null {
  const spec = KIND_SPECS.engine;
  const rels = new Set<string>();
  const addRegular = (rel: string): void => {
    const full = join(packageRoot, rel);
    try {
      const st = lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) rels.add(rel);
    } catch { /* optional or missing file */ }
  };
  for (const rel of spec.files) addRegular(rel);
  const walk = (prefix: string): void => {
    const dir = join(packageRoot, prefix);
    let entries;
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(`${rel}/`);
      else if (entry.isFile()) rels.add(rel);
    }
  };
  for (const prefix of spec.prefixes) walk(prefix);
  if (!rels.has("tui/Cargo.toml") || !rels.has("tui/crates/toolroll-engine/src/schema-contract.json")) {
    return null;
  }
  const sorted = [...rels].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const rel of sorted) {
    try {
      const fd = openSync(join(packageRoot, rel), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const bytes = readFileSync(fd);
        hash.update(`${rel}\0${bytes.length}\0`);
        hash.update(bytes);
        hash.update("\n");
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  return hash.digest("hex");
}

function hostPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

function isProtectedToolrollConfigPath(candidate: string): boolean {
  const normalized = candidate.replaceAll("\\", "/").toLowerCase();
  return normalized.includes("/.config/standing-orders/") || normalized.endsWith("/.config/standing-orders");
}

/** Resolve the shared `.git` common directory for a checkout or worktree via filesystem reads only. */
function gitCommonDirOf(checkoutRoot: string): string | null {
  const dotGit = join(checkoutRoot, ".git");
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory() && !st.isSymbolicLink()) return dotGit;
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(raw);
    if (match === null || match[1] === undefined) return null;
    const gitdir = resolve(checkoutRoot, match[1].trim());
    const commondirFile = join(gitdir, "commondir");
    if (existsSync(commondirFile)) {
      const relCommon = readFileSync(commondirFile, "utf8").trim();
      if (relCommon !== "") return resolve(gitdir, relCommon);
    }
    return gitdir;
  } catch {
    return null;
  }
}

/** Discover sibling git worktrees and main checkout from `<commonDir>` without invoking git or touching ~/.config/standing-orders. */
function siblingWorktreesOf(checkoutRoot: string, commonDir: string | null): string[] {
  if (commonDir === null) return [];
  const selfReal = safeReal(checkoutRoot);
  const found = new Set<string>();
  const add = (dir: string): void => {
    if (isProtectedToolrollConfigPath(dir)) return;
    const real = safeReal(dir);
    if (real === selfReal || isProtectedToolrollConfigPath(real)) return;
    found.add(real);
  };
  const mainCheckout = dirname(commonDir);
  if (existsSync(join(mainCheckout, "tui", "Cargo.toml"))) add(mainCheckout);
  const worktreesDir = join(commonDir, "worktrees");
  let entries;
  try { entries = readdirSync(worktreesDir, { withFileTypes: true }); } catch { return [...found]; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const pointer = readFileSync(join(worktreesDir, entry.name, "gitdir"), "utf8").trim();
      if (pointer === "") continue;
      const wtRoot = dirname(resolve(worktreesDir, entry.name, pointer));
      add(wtRoot);
    } catch { /* unreadable or pruned worktree */ }
  }
  return [...found];
}

function safeReal(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function runEngineVersion(binary: string): string {
  const ran = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const errCode = (ran.error as NodeJS.ErrnoException | undefined)?.code;
  return ran.status === 0 ? String(ran.stdout ?? "").trim() : `exit ${ran.status ?? ran.signal ?? errCode}`;
}

/** Whether `dist/engine/<host>/toolroll-engine` is already present, up-to-date, and passes self-check. */
export function hostEngineIsFresh(packageRoot: string): boolean {
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) return true;
  const targetPath = bundledEngine(join(packageRoot, "dist", "engine"), host);
  try {
    const st = lstatSync(targetPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if ((st.mode & 0o777) !== 0o755) return false;
    if (st.mtimeMs < latestEngineSourceMtimeMs(packageRoot)) return false;
    const expected = expectedContract(packageRoot);
    const problems = engineSelfCheckProblems(host, runEngineVersion(targetPath), expected);
    return problems.length === 0;
  } catch {
    return false;
  }
}

function copyRegularFileNoFollow(from: string, to: string): boolean {
  let fd: number | null = null;
  try {
    const st = lstatSync(from);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    fd = openSync(from, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const bytes = readFileSync(fd);
    mkdirSync(dirname(to), { recursive: true });
    rmSync(to, { force: true });
    writeFileSync(to, bytes, { mode: 0o755 });
    chmodSync(to, 0o755);
    return true;
  } catch {
    rmSync(to, { force: true });
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function saveEngineCache(cacheDir: string | null, host: string, hash: string, binaryPath: string): void {
  if (cacheDir === null || isProtectedToolrollConfigPath(cacheDir)) return;
  const dest = join(cacheDir, host, hash, ENGINE_BINARY);
  if (existsSync(dest)) return;
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = openSync(binaryPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    let bytes: Buffer;
    try { bytes = readFileSync(fd); } finally { closeSync(fd); }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(tmp, bytes, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export type LocalEngineReuseResult =
  | { reused: true; source: string; hash: string }
  | { reused: false };

export type LocalEngineReuseOptions = {
  cacheDir?: string | null;
  siblingRoots?: readonly string[];
  allowInCi?: boolean;
  verify?: (dir: string, packageRoot: string) => boolean;
};

/**
 * Reuse an already-built, verified host `toolroll-engine` binary when one exists for the exact same
 * `KIND_SPECS.engine` source fingerprint (local cache, local `tui/target`, or sibling git worktrees).
 * Fails closed on any mismatch or verification error so `npm run build` compiles from source.
 */
export function tryReuseLocalEngine(packageRoot: string, options: LocalEngineReuseOptions = {}): LocalEngineReuseResult {
  if (!options.allowInCi && (process.env["CI"] === "true" || process.env["GITHUB_ACTIONS"] === "true")) {
    return { reused: false };
  }
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) return { reused: false };
  const wantedHash = engineSourceFingerprint(packageRoot);
  if (wantedHash === null) return { reused: false };

  const engineDir = join(packageRoot, "dist", "engine");
  const targetPath = bundledEngine(engineDir, host);
  const commonDir = gitCommonDirOf(packageRoot);
  const envCacheDir = process.env["TOOLROLL_ENGINE_CACHE_DIR"];
  const cacheDir = options.cacheDir !== undefined
    ? options.cacheDir
    : envCacheDir !== undefined && envCacheDir !== "" ? resolve(envCacheDir) : null;
  const verify = options.verify ?? ((dir: string, rootDir: string) => verifyHostEngine({ dir, packageRoot: rootDir }) === 0);

  const tryAdopt = (candidatePath: string, sourceLabel: string, shouldCache: boolean): LocalEngineReuseResult | null => {
    if (!copyRegularFileNoFollow(candidatePath, targetPath)) return null;
    if (!verify(engineDir, packageRoot)) {
      rmSync(targetPath, { force: true });
      return null;
    }
    if (shouldCache) saveEngineCache(cacheDir, host, wantedHash, targetPath);
    return { reused: true, source: sourceLabel, hash: wantedHash };
  };

  // 1. Exact-fingerprint local cache (O(1) hit for fresh worktrees).
  if (cacheDir !== null && !isProtectedToolrollConfigPath(cacheDir)) {
    const cached = join(cacheDir, host, wantedHash, ENGINE_BINARY);
    if (existsSync(cached)) {
      const hit = tryAdopt(cached, "local engine cache", false);
      if (hit !== null) return hit;
    }
  }

  // 2. Existing cargo target in this checkout (if newer than local Rust sources).
  const ownLatestMtime = latestEngineSourceMtimeMs(packageRoot);
  const cargoTargetDir = process.env["CARGO_TARGET_DIR"] ? resolve(process.env["CARGO_TARGET_DIR"]) : join(packageRoot, "tui", "target");
  for (const profile of ["ci", "release"]) {
    const built = join(cargoTargetDir, profile, ENGINE_BINARY);
    try {
      const st = lstatSync(built);
      if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs >= ownLatestMtime) {
        const hit = tryAdopt(built, `tui/target/${profile}`, true);
        if (hit !== null) return hit;
      }
    } catch { /* not built yet */ }
  }

  // 3. Sibling git worktrees (newest built binary first; exact source fingerprint + freshness required).
  const siblings = options.siblingRoots ?? siblingWorktreesOf(packageRoot, commonDir);
  const candidates: { wt: string; bin: string; mtimeMs: number }[] = [];
  for (const wt of siblings) {
    if (isProtectedToolrollConfigPath(wt)) continue;
    const bin = bundledEngine(join(wt, "dist", "engine"), host);
    try {
      const st = lstatSync(bin);
      if (st.isFile() && !st.isSymbolicLink()) candidates.push({ wt, bin, mtimeMs: st.mtimeMs });
    } catch { /* no binary or unreadable */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates.slice(0, MAX_SIBLING_CANDIDATES)) {
    try {
      if (candidate.mtimeMs < latestEngineSourceMtimeMs(candidate.wt)) continue;
      if (engineSourceFingerprint(candidate.wt) !== wantedHash) continue;
      const hit = tryAdopt(candidate.bin, candidate.wt, true);
      if (hit !== null) return hit;
    } catch { /* skip unreadable sibling */ }
  }

  return { reused: false };
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try { process.kill(pid, signal); } catch { /* already gone */ }
}

export type BoundedBuildOptions = {
  command?: string;
  args?: readonly string[];
  cwd: string;
  timeoutMs: number;
  label: string;
  heartbeatMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
};

/** Run the build command in its own process group with a wall-clock timeout and periodic progress heartbeats. */
export async function runBoundedBuild(options: BoundedBuildOptions): Promise<void> {
  const command = options.command ?? (process.platform === "win32" ? "npm.cmd" : "npm");
  const args = options.args ?? ["run", "build"];
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });
  const startedAt = Date.now();

  await new Promise<void>((done, fail) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: "inherit",
    });
    const pid = child.pid;
    let settled = false;
    let timedOut = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const heartbeat = heartbeatMs > 0
      ? setInterval(() => {
          const elapsed = Math.round((Date.now() - startedAt) / 1000);
          log(`[ensure-build] Still building ${options.label} (${elapsed}s elapsed, limit ${formatDurationMs(options.timeoutMs)})...`);
        }, heartbeatMs)
      : undefined;
    heartbeat?.unref();

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(pid, "SIGTERM");
      graceTimer = setTimeout(() => { killProcessGroup(pid, "SIGKILL"); }, killGraceMs);
      graceTimer.unref();
    }, options.timeoutMs);
    timeoutTimer.unref();

    child.once("error", error => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessGroup(pid, "SIGKILL");
      fail(new Error(`test/ensure-build.ts: failed to start ${command} ${args.join(" ")}: ${error.message}`));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (timedOut) {
        killProcessGroup(pid, "SIGKILL");
        fail(new Error(
          `test/ensure-build.ts: build timed out after ${formatDurationMs(options.timeoutMs)} while building ${options.label}. `
          + "Run `npm run build` directly to inspect progress, or raise TOOLROLL_ENSURE_BUILD_TIMEOUT_MS.",
        ));
        return;
      }
      if (code !== 0) {
        const how = signal !== null ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
        fail(new Error(`test/ensure-build.ts: build failed (${how}) after ${elapsedSec}s while building ${options.label}.`));
        return;
      }
      log(`[ensure-build] Build ready in ${elapsedSec}s.`);
      done();
    });
  });
}

/** The release check starts the unit tests beside its own build and names a file it writes when that build ends
 * ("ok" or "failed"). Wait for it rather than build a second time into the same dist/. */
async function releaseBuild(marker: string): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + 15 * 60_000;
  let announced = false;
  let lastHeartbeat = startedAt;
  for (;;) {
    if (existsSync(marker)) {
      const outcome = readFileSync(marker, "utf8").trim();
      if (outcome === "ok") return;
      throw new Error(`The release check's build ${outcome === "" ? "ended without saying how" : outcome}.`);
    }
    const now = Date.now();
    if (!announced) {
      announced = true;
      process.stderr.write(`[ensure-build] Waiting for release check build (${marker}, timeout 15m)...\n`);
    } else if (now - lastHeartbeat >= 60_000) {
      lastHeartbeat = now;
      process.stderr.write(`[ensure-build] Still waiting for release check build (${Math.round((now - startedAt) / 1000)}s elapsed, timeout 15m)...\n`);
    }
    if (now > deadline) throw new Error("The release check's build didn't finish in 15 minutes.");
    await new Promise(done => setTimeout(done, 200));
  }
}

export default async function ensureBuild(): Promise<void> {
  const root = resolve(import.meta.dirname, "..");
  const marker = process.env["TOOLROLL_RELEASE_BUILD"];
  if (marker !== undefined && marker !== "") return releaseBuild(marker);
  if (!buildIsStale(root)) return;

  let engineReady = hostEngineIsFresh(root);
  let reused: LocalEngineReuseResult = { reused: false };
  if (!engineReady) {
    reused = tryReuseLocalEngine(root);
    engineReady = reused.reused;
  }

  const needsEngineBuild = !engineReady;
  const timeoutMs = resolveEnsureBuildTimeoutMs(needsEngineBuild);
  const label = needsEngineBuild ? "dist + Rust toolroll-engine" : "dist (TypeScript + browser bundle)";
  if (reused.reused) {
    process.stderr.write(
      `[ensure-build] Reused verified toolroll-engine (${reused.hash.slice(0, 12)}) from ${reused.source}; `
      + `building ${label} (~5-15s, timeout ${formatDurationMs(timeoutMs)})...\n`,
    );
  } else if (needsEngineBuild) {
    process.stderr.write(
      `[ensure-build] dist/ and Rust toolroll-engine are missing or stale; `
      + `building ${label} (~1-4m on a fresh worktree, timeout ${formatDurationMs(timeoutMs)})...\n`,
    );
  } else {
    process.stderr.write(
      `[ensure-build] dist/ is stale; building ${label} (~5-15s, timeout ${formatDurationMs(timeoutMs)})...\n`,
    );
  }

  await runBoundedBuild({ cwd: root, timeoutMs, label });

  // Best-effort populate explicit local engine cache (TOOLROLL_ENGINE_CACHE_DIR) after a fresh local Rust build.
  const envCacheDir = process.env["TOOLROLL_ENGINE_CACHE_DIR"];
  if (needsEngineBuild && envCacheDir !== undefined && envCacheDir !== ""
    && process.env["CI"] !== "true" && process.env["GITHUB_ACTIONS"] !== "true") {
    const host = hostPlatform();
    const hash = engineSourceFingerprint(root);
    const builtPath = bundledEngine(join(root, "dist", "engine"), host);
    if (hash !== null && hostEngineIsFresh(root)) {
      saveEngineCache(resolve(envCacheDir), host, hash, builtPath);
    }
  }
}
