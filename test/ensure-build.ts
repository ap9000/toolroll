import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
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
import { dirname, join, resolve, sep } from "node:path";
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

  // Every folder the runtime build compiles (tsconfig.build.json): tests run compiled modules in child processes, and
  // those import from all of them. The browser's own bundle is checked below.
  const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter(name => !name.startsWith(`browser${sep}`) && name !== join("agent-thread", "_test-kit.ts"));
  if (sources.some(name => {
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

function isProtectedCachePath(cacheDir: string): boolean {
  if (isProtectedToolrollConfigPath(cacheDir)) return true;
  let probe = resolve(cacheDir);
  for (;;) {
    try {
      return isProtectedToolrollConfigPath(realpathSync(probe));
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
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

function copyVerifiedSource(
  from: string,
  expectedSourceDirReal: string,
  to: string,
  expectedDestDirReal: string,
  minMtimeMs?: number,
): boolean {
  let fd: number | null = null;
  let tmp: string | null = null;
  try {
    if (realpathSync(dirname(from)) !== expectedSourceDirReal) return false;
    const st = lstatSync(from);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    fd = openSync(from, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) return false;
    if (minMtimeMs !== undefined && opened.mtimeMs < minMtimeMs) return false;
    const bytes = readFileSync(fd);

    const destDir = dirname(to);
    mkdirSync(destDir, { recursive: true });
    if (realpathSync(destDir) !== expectedDestDirReal) return false;
    tmp = `${to}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, bytes, { mode: 0o755, flag: "wx" });
    chmodSync(tmp, 0o755);
    renameSync(tmp, to);
    tmp = null;
    return true;
  } catch {
    if (tmp !== null) rmSync(tmp, { force: true });
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function saveEngineCache(cacheDir: string | null, host: string, hash: string, binaryPath: string): void {
  if (cacheDir === null || isProtectedCachePath(cacheDir)) return;
  const dest = join(cacheDir, host, hash, ENGINE_BINARY);
  if (existsSync(dest)) return;
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = openSync(binaryPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      if (!fstatSync(fd).isFile()) return;
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    const destDir = dirname(dest);
    mkdirSync(destDir, { recursive: true });
    const cacheReal = realpathSync(cacheDir);
    if (isProtectedToolrollConfigPath(cacheReal) || realpathSync(destDir) !== join(cacheReal, host, hash)) return;
    writeFileSync(tmp, bytes, { mode: 0o755, flag: "wx" });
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
  allowInCi?: boolean;
  verify?: (dir: string, packageRoot: string) => boolean;
};

/**
 * Reuse an already-built, verified host `toolroll-engine` binary when one exists in an explicit
 * `TOOLROLL_ENGINE_CACHE_DIR` (exact `KIND_SPECS.engine` fingerprint) or this worktree's own
 * `tui/target/{ci,release}` directory (newer than local Rust sources).
 * Fails closed on any mismatch, symlink redirection, or verification error so `npm run build` compiles from source.
 */
export function tryReuseLocalEngine(packageRoot: string, options: LocalEngineReuseOptions = {}): LocalEngineReuseResult {
  if (!options.allowInCi && (process.env["CI"] === "true" || process.env["GITHUB_ACTIONS"] === "true")) {
    return { reused: false };
  }
  const host = hostPlatform();
  if (!Object.hasOwn(PLATFORMS, host)) return { reused: false };
  const wantedHash = engineSourceFingerprint(packageRoot);
  if (wantedHash === null) return { reused: false };

  let rootReal: string;
  try { rootReal = realpathSync(packageRoot); } catch { return { reused: false }; }
  const engineDir = join(packageRoot, "dist", "engine");
  const targetPath = bundledEngine(engineDir, host);
  const expectedDestDirReal = join(rootReal, "dist", "engine", host);
  const envCacheDir = process.env["TOOLROLL_ENGINE_CACHE_DIR"];
  const cacheDir = options.cacheDir !== undefined
    ? options.cacheDir
    : envCacheDir !== undefined && envCacheDir !== "" ? resolve(envCacheDir) : null;
  const verify = options.verify ?? ((dir: string, rootDir: string) => verifyHostEngine({ dir, packageRoot: rootDir }) === 0);

  const tryAdopt = (
    candidatePath: string,
    expectedSourceDirReal: string,
    sourceLabel: string,
    shouldCache: boolean,
    minMtimeMs?: number,
  ): LocalEngineReuseResult | null => {
    if (!copyVerifiedSource(candidatePath, expectedSourceDirReal, targetPath, expectedDestDirReal, minMtimeMs)) return null;
    if (!verify(engineDir, packageRoot)) {
      rmSync(targetPath, { force: true });
      return null;
    }
    if (shouldCache) saveEngineCache(cacheDir, host, wantedHash, targetPath);
    return { reused: true, source: sourceLabel, hash: wantedHash };
  };

  // 1. Explicit exact-fingerprint local cache (TOOLROLL_ENGINE_CACHE_DIR).
  if (cacheDir !== null && !isProtectedCachePath(cacheDir)) {
    try {
      const cacheReal = realpathSync(cacheDir);
      const cached = join(cacheDir, host, wantedHash, ENGINE_BINARY);
      if (existsSync(cached)) {
        const hit = tryAdopt(cached, join(cacheReal, host, wantedHash), "local engine cache", false);
        if (hit !== null) return hit;
      }
    } catch { /* cache directory absent or unreadable */ }
  }

  // 2. This worktree's own cargo target literally (`tui/target/{ci,release}`, ignoring CARGO_TARGET_DIR).
  const ownLatestMtime = latestEngineSourceMtimeMs(packageRoot);
  const ownTargetDir = join(packageRoot, "tui", "target");
  for (const profile of ["ci", "release"]) {
    const built = join(ownTargetDir, profile, ENGINE_BINARY);
    if (!existsSync(built)) continue;
    const hit = tryAdopt(built, join(rootReal, "tui", "target", profile), `tui/target/${profile}`, true, ownLatestMtime);
    if (hit !== null) return hit;
  }

  return { reused: false };
}

type ResolvedBuildSpawn = {
  command: string;
  args: string[];
  shell: boolean;
  detached: boolean;
  display: string;
};

/** Resolve build spawn arguments for the host platform. On Windows, `.cmd`/`.bat` launchers (`npm.cmd`)
 * must run through the shell; joining the command line avoids Node 24+ DEP0190 warnings. */
export function resolveBuildSpawn(
  options: { command?: string; args?: readonly string[] },
  platform: NodeJS.Platform = process.platform,
): ResolvedBuildSpawn {
  const rawCommand = options.command ?? (platform === "win32" ? "npm.cmd" : "npm");
  const rawArgs = [...(options.args ?? ["run", "build"])];
  const display = [rawCommand, ...rawArgs].join(" ");
  if (platform === "win32" && (options.command === undefined || /\.(?:cmd|bat)$/i.test(rawCommand) || rawCommand.toLowerCase() === "npm")) {
    const quote = (part: string): string => (/\s/.test(part) ? `"${part}"` : part);
    const line = [quote(rawCommand), ...rawArgs.map(quote)].join(" ");
    return { command: line, args: [], shell: true, detached: false, display };
  }
  return {
    command: rawCommand,
    args: rawArgs,
    shell: false,
    detached: platform !== "win32",
    display,
  };
}

type KillBuildDeps = {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  runTaskkill?: (args: readonly string[]) => { status: number | null; error?: Error };
};

/**
 * Terminate a build process and its descendants by exact PID.
 * - POSIX: signal the detached process group (`-pid`), falling back to `pid`.
 * - Windows: run `taskkill /PID <pid> /T /F` to kill the whole tree, falling back to `process.kill(pid, signal)` if `taskkill` fails.
 */
export function killBuildProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  deps: KillBuildDeps = {},
): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  const platform = deps.platform ?? process.platform;
  const kill = deps.kill ?? ((target: number, sig: NodeJS.Signals) => { process.kill(target, sig); });
  if (platform === "win32") {
    const runTaskkill = deps.runTaskkill ?? ((args: readonly string[]) => spawnSync("taskkill", [...args], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    }));
    try {
      const ran = runTaskkill(["/PID", String(pid), "/T", "/F"]);
      if (ran.error === undefined && ran.status === 0) return;
    } catch { /* fall back to direct PID kill below */ }
    try { kill(pid, signal); } catch { /* already gone */ }
    return;
  }
  try {
    kill(-pid, signal);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
  }
  try { kill(pid, signal); } catch { /* already gone */ }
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

/** Run the build command in its own process group (POSIX) or shell tree (Windows) with a wall-clock timeout and periodic progress heartbeats. */
export async function runBoundedBuild(options: BoundedBuildOptions): Promise<void> {
  const spec = resolveBuildSpawn(options);
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const log = options.log ?? (line => { process.stderr.write(`${line}\n`); });
  const startedAt = Date.now();

  await new Promise<void>((done, fail) => {
    const child = spawn(spec.command, spec.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: spec.detached,
      shell: spec.shell,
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
      killBuildProcessTree(pid, "SIGTERM");
      graceTimer = setTimeout(() => { killBuildProcessTree(pid, "SIGKILL"); }, killGraceMs);
      graceTimer.unref();
    }, options.timeoutMs);
    timeoutTimer.unref();

    child.once("error", error => {
      if (settled) return;
      settled = true;
      cleanup();
      killBuildProcessTree(pid, "SIGKILL");
      fail(new Error(`test/ensure-build.ts: failed to start ${spec.display}: ${error.message}`));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (timedOut) {
        if (process.platform !== "win32") killBuildProcessTree(pid, "SIGKILL");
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
