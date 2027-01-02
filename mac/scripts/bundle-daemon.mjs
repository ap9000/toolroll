#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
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

export const BUNDLED_NODE_VERSION = "v24.24.0";
export const BUNDLED_NODE_SHASUMS = Object.freeze({
  arm64: "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  x64: "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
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

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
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

function runCheck(file, args, options) {
  return execFileSync(file, args, options).toString();
}

export function verifyBundledDaemon(resourcesDir, arches = [process.arch], run = runCheck) {
  const missing = expectedBundledPaths(resourcesDir, arches).filter(p => !lstatSync(p, { throwIfNoEntry: false })?.isFile());
  if (missing.length > 0) {
    throw new Error(`Bundled daemon is incomplete. Missing: ${missing.join(", ")}`);
  }
  const manifest = JSON.parse(readFileSync(join(resourcesDir, "daemon", "manifest.json"), "utf8"));
  if (!manifest.version || !Array.isArray(manifest.arches) || !arches.every(a => manifest.arches.includes(a))) {
    throw new Error("Bundled daemon manifest.json is invalid or missing target architectures.");
  }
  const daemon = join(resourcesDir, "daemon");
  const node = join(daemon, "node");
  const host = mkdtempSync(join(tmpdir(), "toolroll-runtime-"));
  try {
    const options = {
      cwd: daemon, encoding: "utf8", timeout: 30_000,
      env: { PATH: "/usr/bin:/bin", HOME: host, TMPDIR: host, XDG_CONFIG_HOME: host },
    };
    const cpu = arch => arch === "x64" ? "x86_64" : arch;
    run("/usr/bin/lipo", [node, "-verify_arch", ...arches.map(cpu)], options);
    for (const arch of arches) {
      const engine = join(daemon, "dist", "engine", `darwin-${arch}`, "toolroll-engine");
      run("/usr/bin/lipo", [engine, "-verify_arch", cpu(arch)], options);
      if (arch === process.arch && !/^toolroll-engine \S+ schema /.test(run(engine, ["--version"], options))) {
        throw Error("Bundled engine self-check failed.");
      }
    }
    if (arches.includes(process.arch)) {
      if (run(node, ["--version"], options).trim() !== manifest.nodeVersion
          || run(join(resourcesDir, "bin", "toolroll"), ["--version"], options).trim() !== manifest.version) {
        throw Error("Bundled runtime versions do not match the manifest.");
      }
      run(node, ["-e", 'require("@lydell/node-pty")'], options);
      run(node, ["--input-type=module", "-e", 'import { activeUpdateWork } from "./dist/update-gate.js"'], options);
    }
  } finally {
    rmSync(host, { recursive: true, force: true });
  }
  return manifest;
}

function downloadVerifiedNodeBinary(arch, cacheDir, stage) {
  const expectedSha = BUNDLED_NODE_SHASUMS[arch];
  if (!expectedSha) throw new Error(`No pinned Node 24 checksum for darwin-${arch}`);
  mkdirSync(cacheDir, { recursive: true });
  const name = `node-${BUNDLED_NODE_VERSION}-darwin-${arch}`;
  const tarball = join(cacheDir, name + ".tar.gz");
  let bytes = lstatSync(tarball, { throwIfNoEntry: false })?.isFile() ? readFileSync(tarball) : null;
  if (!bytes || sha256(bytes) !== expectedSha) {
    const url = `https://nodejs.org/dist/${BUNDLED_NODE_VERSION}/${name}.tar.gz`;
    const temp = mkdtempSync(join(cacheDir, "download-"));
    try {
      const download = join(temp, "node.tar.gz");
      execFileSync("/usr/bin/curl", ["--proto", "=https", "--proto-redir", "=https", "-fsSL", url, "-o", download], {
        stdio: "inherit",
      });
      bytes = readFileSync(download);
      if (sha256(bytes) !== expectedSha) throw Error(`Node ${BUNDLED_NODE_VERSION} (${arch}) SHA-256 mismatch`);
      renameSync(download, tarball);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const member = `${name}/bin/node`;
  execFileSync("/usr/bin/tar", ["-xzf", "-", "-C", stage, member], { input: bytes });
  return join(stage, member);
}

function stageNodeBinary(targetNodePath, arches, cacheDir, requirePinned) {
  if (arches.length === 1 && !requirePinned && arches[0] === process.arch && Number(process.versions.node.split(".")[0]) >= 24) {
    copyFileSync(process.execPath, targetNodePath);
    chmodSync(targetNodePath, 0o755);
    return process.version;
  }
  const stage = mkdtempSync(join(tmpdir(), "toolroll-node-"));
  try {
    const binaries = arches.map(arch => downloadVerifiedNodeBinary(arch, cacheDir, stage));
    if (binaries.length === 1) copyFileSync(binaries[0], targetNodePath);
    else execFileSync("/usr/bin/lipo", ["-create", ...binaries, "-output", targetNodePath], { stdio: "inherit" });
    chmodSync(targetNodePath, 0o755);
    return BUNDLED_NODE_VERSION;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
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

const MACH_O = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

export function listBundleMachOBinaries(daemonDir) {
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const fd = openSync(full, "r");
        try {
          const header = Buffer.alloc(4);
          if (readSync(fd, header) === 4 && MACH_O.has(header.readUInt32BE())) files.push(full);
        } finally {
          closeSync(fd);
        }
      }
    }
  };
  if (lstatSync(daemonDir, { throwIfNoEntry: false })?.isDirectory()) walk(daemonDir);
  return files.sort();
}

function buildDistAndEngine(repoRoot, daemonDir, arches, skipBuild) {
  const distSrc = join(repoRoot, "dist");
  if (!skipBuild || !existsSync(join(distSrc, "bin.js"))) {
    if (!existsSync(join(repoRoot, "node_modules", "typescript", "bin", "tsc"))
        || spawnSync("npm", ["ls", "--all", "--include=dev"], { cwd: repoRoot, stdio: "ignore" }).status !== 0) {
      execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: repoRoot, stdio: "inherit" });
    }
    execFileSync("npm", ["run", "build:dist"], { cwd: repoRoot, stdio: "inherit" });
  }
  cpSync(distSrc, join(daemonDir, "dist"), {
    recursive: true,
    filter: src => src !== join(distSrc, "engine"),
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
  if (process.argv[2] === "--list-mach-o") {
    for (const path of listBundleMachOBinaries(process.argv[3])) process.stdout.write(path + "\0");
  } else if (process.argv[2] === "--verify") {
    const opts = parseArgs(process.argv.slice(3));
    verifyBundledDaemon(opts.resourcesDir, normalizeTargetArches(opts));
  } else {
    const manifest = bundleDaemon(parseArgs(process.argv.slice(2)));
    console.log(`==> Bundled Toolroll daemon v${manifest.version} (Node ${manifest.nodeVersion}, ${manifest.arches.join("+")})`);
  }
}
