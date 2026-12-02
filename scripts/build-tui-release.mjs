#!/usr/bin/env node
/**
 * Build, stage, and verify the prebuilt Rust TUI binary for the current host platform.
 *
 * Matches src/tui-launch.ts's exact bundled layout (`dist/tui/<platform>-<arch>/toolroll-tui`,
 * mode 0755, ad-hoc signed on macOS, `--version` self-check matching `engineContractDigest()`).
 *
 * Usage:
 *   node scripts/build-tui-release.mjs            Compile tui/ in release mode, stage, and verify
 *   node scripts/build-tui-release.mjs --check    Dry-run CI/local check without cross-compilation
 *   node scripts/build-tui-release.mjs --check --require-staged
 *                                                 Fail if dist/tui/<platform>-<arch>/toolroll-tui is missing
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BINARY, binaryProblems, PLATFORMS, selfCheckProblems } from "./tui-build.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** Return `<platform>-<arch>` for the given platform/arch (defaults to current host). */
export function hostPlatformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

/** Exact bundled binary path expected by src/tui-launch.ts (`bundledBinary`). */
export function stagedBinaryPath(packageRoot, key) {
  return join(packageRoot, "dist", "tui", key, BINARY);
}

/** Read the Rust crate's recorded contract digest (tui/crates/toolroll-api/src/contract-digest.txt). */
export function readSourceContractDigest(packageRoot = DEFAULT_ROOT) {
  const path = join(packageRoot, "tui", "crates", "toolroll-api", "src", "contract-digest.txt");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  return DIGEST_RE.test(text) ? text : null;
}

/**
 * Resolve this build's `engineContractDigest()` from `dist/contracts/engine-api.js` (when built).
 * Returns `{ digest, source: "dist" }` if built, or `{ digest: null, source: "missing" }`.
 */
export async function resolveEngineContractDigest(packageRoot = DEFAULT_ROOT) {
  const engineJs = join(packageRoot, "dist", "contracts", "engine-api.js");
  if (!existsSync(engineJs)) return { digest: null, source: "missing", path: engineJs };
  const mod = await import(`${pathToFileURL(engineJs).href}?t=${Date.now()}`);
  const digest = typeof mod.engineContractDigest === "function" ? String(mod.engineContractDigest()) : null;
  return { digest, source: "dist", path: engineJs };
}

function buildCargoEnv(env = process.env) {
  const existing = env.PATH ?? "";
  const seen = new Set(existing.split(delimiter).filter(Boolean));
  const extras = ["/opt/homebrew/opt/rustup/bin", "/opt/homebrew/bin", join(homedir(), ".cargo", "bin")].filter(
    dir => !seen.has(dir),
  );
  return { ...env, PATH: [...extras, existing].filter(Boolean).join(delimiter) };
}

function runTool(cmd, args, env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }) {
  const ran = spawnSync(cmd, args, { encoding: "utf8", env, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  if (ran.error !== undefined) return null;
  return { status: ran.status, stdout: `${ran.stdout ?? ""}`.trim(), stderr: `${ran.stderr ?? ""}`.trim() };
}

function runBinarySelfCheck(binaryPath) {
  const ran = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (ran.error !== undefined) return { ok: false, output: `error ${ran.error.code ?? ran.error.message}` };
  if (ran.status !== 0) return { ok: false, output: `exit ${ran.status ?? ran.signal ?? "unknown"}` };
  return { ok: true, output: `${ran.stdout ?? ""}`.trim() };
}

function inspectHostTools(key, binaryPath) {
  const file = runTool("file", ["-b", binaryPath]);
  const onMac = process.platform === "darwin" && PLATFORMS[key]?.os === "darwin";
  const lipo = onMac ? runTool("lipo", ["-archs", binaryPath]) : null;
  const codesign = onMac ? runTool("codesign", ["-v", "--strict", binaryPath]) : null;
  return {
    file: file === null || file.status !== 0 ? null : file.stdout,
    lipo: lipo === null ? null : lipo.status === 0 ? lipo.stdout : `exit ${lipo.status}`,
    codesign: codesign === null ? null : codesign.status === 0 ? "valid" : codesign.stderr || `exit ${codesign.status}`,
  };
}

/** Verify a staged binary at `binaryPath` for `key` against `expectedDigest`. */
export function verifyStagedBinary(binaryPath, key, expectedDigest, options = {}) {
  const problems = [];
  let stat;
  try {
    stat = lstatSync(binaryPath);
  } catch {
    return { ok: false, problems: [`${key}: missing staged binary at ${binaryPath}`], selfCheck: null, sha256: null, bytes: 0 };
  }
  const bytes = stat.isFile() ? readFileSync(binaryPath) : Buffer.alloc(0);
  const tools = options.skipHostTools ? { file: null, lipo: null, codesign: null } : inspectHostTools(key, binaryPath);
  const headerIssues = binaryProblems(key, { mode: stat.mode, isFile: stat.isFile(), bytes, ...tools });
  problems.push(...headerIssues);

  let selfCheck = null;
  const isHost = key === hostPlatformKey();
  if (isHost && headerIssues.length === 0) {
    const check = (options.runSelfCheck ?? runBinarySelfCheck)(binaryPath);
    selfCheck = check.output;
    if (expectedDigest !== null) {
      problems.push(...selfCheckProblems(key, check.output, expectedDigest));
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    selfCheck,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

/**
 * Dry-run verification (`--check`) for CI and tests without compiling Rust or cross-compiling.
 */
export async function checkReleasePackaging(options = {}) {
  const packageRoot = resolve(options.packageRoot ?? DEFAULT_ROOT);
  const key = options.target ?? hostPlatformKey();
  const requireStaged = options.requireStaged === true;
  const problems = [];

  if (!Object.hasOwn(PLATFORMS, key)) {
    problems.push(`Unsupported platform target "${key}". Expected one of: ${Object.keys(PLATFORMS).join(", ")}`);
  }

  const manifestPath = join(packageRoot, "tui", "Cargo.toml");
  const hasManifest = existsSync(manifestPath);
  if (!hasManifest) problems.push(`Missing Rust workspace manifest at ${manifestPath}`);

  const sourceDigest = readSourceContractDigest(packageRoot);
  if (sourceDigest === null) {
    problems.push("Missing or malformed tui/crates/toolroll-api/src/contract-digest.txt");
  }

  const distContract = await resolveEngineContractDigest(packageRoot);
  if (distContract.digest !== null && sourceDigest !== null && distContract.digest !== sourceDigest) {
    problems.push(
      `Contract digest mismatch: dist/contracts/engine-api.js has ${distContract.digest.slice(0, 12)}…, ` +
        `tui/crates/toolroll-api/src/contract-digest.txt has ${sourceDigest.slice(0, 12)}…`,
    );
  }
  const effectiveDigest = distContract.digest ?? sourceDigest;

  const pkgPath = join(packageRoot, "package.json");
  let pkgValid = false;
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const files = Array.isArray(pkg.files) ? pkg.files : [];
      if (!files.includes("dist")) {
        problems.push('package.json "files" must include "dist" so dist/tui/<platform>-<arch>/toolroll-tui is packed');
      }
      if (pkg.scripts?.["build:tui"] !== "node scripts/build-tui-release.mjs") {
        problems.push('package.json scripts["build:tui"] should be "node scripts/build-tui-release.mjs"');
      }
      pkgValid = true;
    } catch {
      problems.push("package.json could not be parsed");
    }
  } else {
    problems.push(`Missing package.json at ${pkgPath}`);
  }

  const stagedPath = stagedBinaryPath(packageRoot, key);
  const stagedExists = existsSync(stagedPath);
  let stagedCheck = null;
  if (stagedExists && Object.hasOwn(PLATFORMS, key)) {
    stagedCheck = verifyStagedBinary(stagedPath, key, effectiveDigest, options);
    problems.push(...stagedCheck.problems);
  } else if (requireStaged) {
    problems.push(`Missing staged binary at ${stagedPath} (run: npm run build:tui)`);
  }

  const cargoProbe = runTool("cargo", ["--version"], buildCargoEnv(options.env ?? process.env));
  const cargoVersion = cargoProbe !== null && cargoProbe.status === 0 ? cargoProbe.stdout : null;

  return {
    ok: problems.length === 0,
    mode: "check",
    platform: key,
    manifestPath,
    stagedPath,
    staged: stagedExists,
    contractSource: distContract.digest !== null ? "dist" : "tui-source",
    contract: effectiveDigest,
    cargo: cargoVersion,
    packageValid: pkgValid,
    ...(stagedCheck !== null ? { stagedVerification: stagedCheck } : {}),
    problems,
  };
}

/**
 * Compile `tui/` in release mode, stage into `dist/tui/<platform>-<arch>/toolroll-tui` (0755),
 * ad-hoc sign on macOS, and verify headers + `--version` contract digest against `engineContractDigest()`.
 */
export async function buildAndStageTuiRelease(options = {}) {
  const packageRoot = resolve(options.packageRoot ?? DEFAULT_ROOT);
  const key = options.target ?? hostPlatformKey();
  if (!Object.hasOwn(PLATFORMS, key)) {
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: [`Unsupported platform "${key}". Expected one of: ${Object.keys(PLATFORMS).join(", ")}`],
    };
  }

  const manifestPath = join(packageRoot, "tui", "Cargo.toml");
  if (!existsSync(manifestPath)) {
    return { ok: false, mode: "build", platform: key, problems: [`Missing ${manifestPath}`] };
  }

  const distContract = await resolveEngineContractDigest(packageRoot);
  const sourceDigest = readSourceContractDigest(packageRoot);
  if (distContract.digest === null) {
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: [`Missing ${distContract.path} — run \`npm run build\` before \`npm run build:tui\` so engineContractDigest() can be verified.`],
    };
  }
  if (sourceDigest !== null && sourceDigest !== distContract.digest) {
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: [
        `Contract digest mismatch between dist/contracts/engine-api.js (${distContract.digest.slice(0, 12)}…) ` +
          `and tui/crates/toolroll-api/src/contract-digest.txt (${sourceDigest.slice(0, 12)}…).`,
      ],
    };
  }

  const env = buildCargoEnv(options.env ?? process.env);
  const started = Date.now();
  const buildArgs = ["build", "--release", "--locked", "--manifest-path", manifestPath, "-p", "toolroll-tui"];
  const built = spawnSync("cargo", buildArgs, {
    cwd: packageRoot,
    env,
    encoding: "utf8",
    stdio: ["ignore", "inherit", "pipe"],
  });
  if (built.error !== undefined) {
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: [`Failed to run cargo: ${built.error.code ?? built.error.message}`],
    };
  }
  if (built.status !== 0) {
    const errLines = `${built.stderr ?? ""}`
      .split("\n")
      .map(l => l.trim())
      .filter(l => l.startsWith("error"))
      .slice(0, 5);
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: errLines.length > 0 ? errLines : [`cargo build exited ${built.status}`],
    };
  }

  const builtBinary = join(packageRoot, "tui", "target", "release", BINARY);
  if (!existsSync(builtBinary)) {
    return {
      ok: false,
      mode: "build",
      platform: key,
      problems: [`Expected compiled binary not found at ${builtBinary}`],
    };
  }

  const dest = stagedBinaryPath(packageRoot, key);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
  chmodSync(dirname(dest), 0o755);
  copyFileSync(builtBinary, dest);
  chmodSync(dest, 0o755);

  if (PLATFORMS[key].os === "darwin" && process.platform === "darwin") {
    execFileSync("codesign", ["--sign", "-", "--force", dest]);
  }

  const verified = verifyStagedBinary(dest, key, distContract.digest, options);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  return {
    ok: verified.ok,
    mode: "build",
    platform: key,
    stagedPath: dest,
    contract: distContract.digest,
    sha256: verified.sha256,
    bytes: verified.bytes,
    selfCheck: verified.selfCheck,
    seconds,
    problems: verified.problems,
  };
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "Usage: node scripts/build-tui-release.mjs [--check] [--require-staged] [--target <platform>-<arch>] [--json]",
        "",
        "  (default)          Build tui/ in release mode, stage to dist/tui/<platform>-<arch>/toolroll-tui (0755), and verify.",
        "  --check            Dry-run verification for CI/tests without compiling Rust.",
        "  --require-staged   With --check, fail if the staged binary is missing.",
        "  --target <key>     Target platform key (darwin-arm64, darwin-x64, linux-x64, linux-arm64).",
      ].join("\n"),
    );
    return 0;
  }
  const opt = name => {
    const idx = argv.indexOf(name);
    return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : undefined;
  };
  const target = opt("--target");
  const isCheck = argv.includes("--check");
  const requireStaged = argv.includes("--require-staged");

  const report = isCheck
    ? await checkReleasePackaging({ ...(target !== undefined ? { target } : {}), requireStaged })
    : await buildAndStageTuiRelease({ ...(target !== undefined ? { target } : {}) });

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    for (const problem of report.problems) console.error(`FAIL: ${problem}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
