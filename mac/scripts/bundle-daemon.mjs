#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "../..");

export const BUNDLED_NODE_VERSION = "v24.21.0";
export const BUNDLED_NODE_SHASUMS = Object.freeze({
  arm64: "bed7eea5325e1108f32ce5228ddd6a5f0f08a499ee42aa7442aea583702f6057",
  x64: "1462cb3b3046b815cf8ea436d3da450ec1a9f11dac7e5a46b0ada5305d7e8097",
});

export const CLI_LAUNCHER_SCRIPT = `#!/bin/sh
set -eu
SOURCE="$0"
while [ -L "$SOURCE" ]; do
  DIR="$(CDPATH= cd -- "$(dirname -- "$SOURCE")" && pwd)"
  TARGET="$(readlink "$SOURCE")"
  case "$TARGET" in
    [!/]*) SOURCE="$DIR/$TARGET" ;;
    *) SOURCE="$TARGET" ;;
  esac
done
RESOURCES="$(CDPATH= cd -- "$(dirname -- "$SOURCE")/.." && pwd)"
exec "$RESOURCES/daemon/node" "$RESOURCES/daemon/dist/bin.js" "$@"
`;

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha512Sri(bytes) {
  return "sha512-" + createHash("sha512").update(bytes).digest("base64");
}

export function normalizeTargetArches({ universal = false, arch = "" } = {}) {
  if (universal) return ["arm64", "x64"];
  const raw = String(arch || process.arch).trim().toLowerCase();
  if (raw === "arm64" || raw === "aarch64") return ["arm64"];
  if (raw === "x64" || raw === "x86_64") return ["x64"];
  throw new Error(`Unsupported macOS architecture for bundled daemon: ${raw}`);
}

export function expectedBundledPaths(resourcesDir, arches = ["arm64"]) {
  const paths = [
    join(resourcesDir, "daemon", "node"),
    join(resourcesDir, "daemon", "package.json"),
    join(resourcesDir, "daemon", "manifest.json"),
    join(resourcesDir, "daemon", "dist", "bin.js"),
    join(resourcesDir, "bin", "toolroll"),
    join(resourcesDir, "bin", "standing-orders"),
  ];
  for (const arch of arches) {
    paths.push(join(resourcesDir, "daemon", "dist", "engine", `darwin-${arch}`, "toolroll-engine"));
  }
  return paths;
}

export function verifyBundledDaemon(resourcesDir, arches = ["arm64"]) {
  const missing = expectedBundledPaths(resourcesDir, arches).filter(p => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(`Bundled daemon is incomplete. Missing: ${missing.join(", ")}`);
  }
  const manifest = JSON.parse(readFileSync(join(resourcesDir, "daemon", "manifest.json"), "utf8"));
  if (!manifest.version || !Array.isArray(manifest.arches) || !arches.every(a => manifest.arches.includes(a))) {
    throw new Error("Bundled daemon manifest.json is invalid or missing target architectures.");
  }
  return manifest;
}

function downloadVerifiedNodeBinary(arch, cacheDir) {
  const expectedSha = BUNDLED_NODE_SHASUMS[arch];
  if (!expectedSha) throw new Error(`No pinned Node 24 checksum for darwin-${arch}`);
  mkdirSync(cacheDir, { recursive: true });
  const tarballName = `node-${BUNDLED_NODE_VERSION}-darwin-${arch}.tar.gz`;
  const tarballPath = join(cacheDir, tarballName);
  const extractedBin = join(cacheDir, `node-${BUNDLED_NODE_VERSION}-darwin-${arch}`);

  if (existsSync(extractedBin) && existsSync(tarballPath) && sha256File(tarballPath) === expectedSha) {
    return extractedBin;
  }

  if (!existsSync(tarballPath) || sha256File(tarballPath) !== expectedSha) {
    const tmpTar = `${tarballPath}.tmp-${process.pid}`;
    const url = `https://nodejs.org/dist/${BUNDLED_NODE_VERSION}/${tarballName}`;
    execFileSync("/usr/bin/curl", ["--proto", "=https", "--proto-redir", "=https", "-fsSL", url, "-o", tmpTar], {
      stdio: "inherit",
    });
    const actualSha = sha256File(tmpTar);
    if (actualSha !== expectedSha) {
      rmSync(tmpTar, { force: true });
      throw new Error(`Node ${BUNDLED_NODE_VERSION} (${arch}) SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
    }
    rmSync(tarballPath, { force: true });
    copyFileSync(tmpTar, tarballPath);
    rmSync(tmpTar, { force: true });
  }

  const stage = mkdtempSync(join(tmpdir(), `toolroll-node-${arch}-`));
  try {
    const member = `node-${BUNDLED_NODE_VERSION}-darwin-${arch}/bin/node`;
    execFileSync("/usr/bin/tar", ["-xzf", tarballPath, "-C", stage, member], { stdio: "inherit" });
    copyFileSync(join(stage, member), extractedBin);
    chmodSync(extractedBin, 0o755);
    return extractedBin;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function stageNodeBinary(targetNodePath, arches, cacheDir, requirePinned) {
  if (arches.length === 1) {
    const arch = arches[0];
    if (!requirePinned && arch === process.arch && Number(process.versions.node.split(".")[0]) >= 24) {
      copyFileSync(process.execPath, targetNodePath);
      chmodSync(targetNodePath, 0o755);
      return process.version;
    }
    const bin = downloadVerifiedNodeBinary(arch, cacheDir);
    copyFileSync(bin, targetNodePath);
    chmodSync(targetNodePath, 0o755);
    return BUNDLED_NODE_VERSION;
  }

  const arm64Bin = downloadVerifiedNodeBinary("arm64", cacheDir);
  const x64Bin = downloadVerifiedNodeBinary("x64", cacheDir);
  execFileSync("/usr/bin/lipo", ["-create", arm64Bin, x64Bin, "-output", targetNodePath], { stdio: "inherit" });
  chmodSync(targetNodePath, 0o755);
  execFileSync("/usr/bin/lipo", [targetNodePath, "-verify_arch", "arm64", "x86_64"], { stdio: "inherit" });
  return BUNDLED_NODE_VERSION;
}

function installSecondaryPtyPrebuild(daemonDir, lockfile, arch) {
  const pkgName = `@lydell/node-pty-darwin-${arch}`;
  const destDir = join(daemonDir, "node_modules", "@lydell", `node-pty-darwin-${arch}`);
  if (existsSync(destDir)) return;
  const entry = lockfile.packages?.[`node_modules/${pkgName}`];
  if (!entry?.resolved || !entry?.integrity) {
    throw new Error(`Missing lockfile entry for ${pkgName} needed for universal DMG.`);
  }
  const stage = mkdtempSync(join(tmpdir(), `toolroll-pty-${arch}-`));
  try {
    const tgz = join(stage, "pkg.tgz");
    execFileSync("/usr/bin/curl", ["--proto", "=https", "--proto-redir", "=https", "-fsSL", entry.resolved, "-o", tgz], {
      stdio: "inherit",
    });
    const actual = sha512Sri(readFileSync(tgz));
    if (actual !== entry.integrity) {
      throw new Error(`Integrity mismatch for ${pkgName}: expected ${entry.integrity}, got ${actual}`);
    }
    mkdirSync(destDir, { recursive: true });
    execFileSync("/usr/bin/tar", ["-xzf", tgz, "--strip-components=1", "-C", destDir], { stdio: "inherit" });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function listBundleMachOBinaries(daemonDir) {
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const isBinary = entry.name.endsWith(".node")
          || entry.name.endsWith(".dylib")
          || entry.name === "spawn-helper"
          || entry.name === "toolroll-engine";
        if (isBinary) files.push(full);
      }
    }
  };
  if (existsSync(daemonDir)) walk(daemonDir);
  return files.sort();
}

function buildDistAndEngine(repoRoot, daemonDir, arches, skipBuild) {
  const distSrc = join(repoRoot, "dist");
  if (!skipBuild || !existsSync(join(distSrc, "bin.js"))) {
    execFileSync("npm", ["run", "build:dist"], { cwd: repoRoot, stdio: "inherit" });
  }
  cpSync(distSrc, join(daemonDir, "dist"), {
    recursive: true,
    filter: src => !src.includes(`${join("dist", "engine")}`),
  });
  rmSync(join(daemonDir, "dist", "agent-thread", "_test-kit.js"), { force: true });

  const targets = arches.map(a => `darwin-${a}`);
  const engineOut = join(daemonDir, "dist", "engine");
  mkdirSync(engineOut, { recursive: true });

  const missingTargets = targets.filter(target => !existsSync(join(distSrc, "engine", target, "toolroll-engine")));
  if (!skipBuild || missingTargets.length > 0) {
    const profile = arches.length > 1 ? "release" : "ci";
    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "engine-build.mjs"), "--bundle", engineOut, "--targets", targets.join(","), "--profile", profile],
      { cwd: repoRoot, stdio: "inherit" },
    );
  } else {
    for (const target of targets) {
      const dest = join(engineOut, target);
      mkdirSync(dest, { recursive: true });
      copyFileSync(join(distSrc, "engine", target, "toolroll-engine"), join(dest, "toolroll-engine"));
      chmodSync(join(dest, "toolroll-engine"), 0o755);
    }
  }
}

export function bundleDaemon(options) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const resourcesDir = resolve(options.resourcesDir);
  const arches = normalizeTargetArches({ universal: options.universal, arch: options.arch });
  const cacheDir = resolve(options.nodeCacheDir ?? join(repoRoot, "mac", ".build", "node-cache"));
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const lockfile = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  const version = String(options.version || pkg.version || "1.0.0").trim();
  const commit = String(options.commit || process.env.TOOLROLL_RELEASE_COMMIT || "").trim() || null;

  const daemonDir = join(resourcesDir, "daemon");
  const binDir = join(resourcesDir, "bin");
  rmSync(daemonDir, { recursive: true, force: true });
  mkdirSync(daemonDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const pkgOut = {
    name: pkg.name,
    version,
    type: pkg.type,
    bin: pkg.bin,
    engines: pkg.engines,
    dependencies: pkg.dependencies,
    optionalDependencies: pkg.optionalDependencies,
  };
  writeFileSync(join(daemonDir, "package.json"), JSON.stringify(pkgOut, null, 2) + "\n");
  copyFileSync(join(repoRoot, "package-lock.json"), join(daemonDir, "package-lock.json"));
  for (const file of ["CHANGELOG.md", "THIRD_PARTY_NOTICES.md"]) {
    const src = join(repoRoot, file);
    if (existsSync(src)) copyFileSync(src, join(daemonDir, file));
  }
  const evalsSrc = join(repoRoot, "evals");
  if (existsSync(evalsSrc)) cpSync(evalsSrc, join(daemonDir, "evals"), { recursive: true });

  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: daemonDir,
    stdio: "inherit",
  });
  rmSync(join(daemonDir, "package-lock.json"), { force: true });

  for (const arch of arches) {
    installSecondaryPtyPrebuild(daemonDir, lockfile, arch);
  }

  buildDistAndEngine(repoRoot, daemonDir, arches, Boolean(options.skipBuild));

  const nodeVersion = stageNodeBinary(join(daemonDir, "node"), arches, cacheDir, Boolean(options.requirePinned));

  for (const name of ["toolroll", "standing-orders"]) {
    const launcherPath = join(binDir, name);
    writeFileSync(launcherPath, CLI_LAUNCHER_SCRIPT, { mode: 0o755 });
    chmodSync(launcherPath, 0o755);
  }

  const manifest = {
    version,
    commit,
    nodeVersion,
    arches,
  };
  writeFileSync(join(daemonDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  for (const file of listBundleMachOBinaries(daemonDir)) {
    const mode = statSync(file).mode & 0o777;
    if ((mode & 0o111) === 0 && (file.endsWith("spawn-helper") || file.endsWith("toolroll-engine"))) {
      chmodSync(file, 0o755);
    }
  }

  return verifyBundledDaemon(resourcesDir, arches);
}

function parseArgs(argv) {
  const opts = { universal: false, skipBuild: false, requirePinned: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--resources") opts.resourcesDir = argv[++i];
    else if (arg === "--universal") opts.universal = true;
    else if (arg === "--arch") opts.arch = argv[++i];
    else if (arg === "--version") opts.version = argv[++i];
    else if (arg === "--commit") opts.commit = argv[++i];
    else if (arg === "--node-cache") opts.nodeCacheDir = argv[++i];
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--require-pinned-node") opts.requirePinned = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.resourcesDir) throw new Error("--resources <dir> is required");
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = bundleDaemon(parseArgs(process.argv.slice(2)));
  console.log(`==> Bundled Toolroll daemon v${manifest.version} (Node ${manifest.nodeVersion}, ${manifest.arches.join("+")})`);
}
