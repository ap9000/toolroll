import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

function newestMtimeMs(dir: string): number {
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestMtimeMs(full);
      if (sub > max) max = sub;
    } else if (/\.(?:ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      const m = statSync(full).mtimeMs;
      if (m > max) max = m;
    }
  }
  return max;
}

function distIsStale(): boolean {
  const required = [
    join(ROOT, "dist", "bin.js"),
    join(ROOT, "dist", "browser", "manifest.json"),
    join(ROOT, "dist", "ssr-workspace.js"),
  ];
  if (required.some(p => !existsSync(p))) return true;
  const oldestOutput = Math.min(...required.map(p => statSync(p).mtimeMs));
  return newestMtimeMs(join(ROOT, "src")) > oldestOutput;
}

export default function globalSetup(): () => void {
  const prev = { TMPDIR: process.env["TMPDIR"], TMP: process.env["TMP"], TEMP: process.env["TEMP"] };
  // Canvas reads only folders nobody else can change (src/canvas-fs.ts), so the worlds can't live under a sticky,
  // world-writable /tmp: on Linux they go in this checkout's ignored .test-outer folder, as the main suite's outside
  // folders do (test/temp-root.ts). macOS's per-user temp folder is already this user's own.
  const baseTmp = process.platform === "darwin"
    ? (tmpdir().startsWith("/private/var/") ? `/var/${tmpdir().slice("/private/var/".length)}` : tmpdir())
    : join(ROOT, ".test-outer");
  mkdirSync(baseTmp, { recursive: true, mode: 0o700 });
  const runTmp = mkdtempSync(join(baseTmp, "tr-e2e-"));
  process.env["TMPDIR"] = runTmp;
  process.env["TMP"] = runTmp;
  process.env["TEMP"] = runTmp;

  if (process.env["TOOLROLL_E2E_SKIP_BUILD"] !== "1" && distIsStale()) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const pathEnv = `/opt/homebrew/bin:/usr/local/bin:${process.env["PATH"] ?? ""}`;
    execFileSync(npm, ["run", "build"], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, PATH: pathEnv },
      timeout: 180_000,
    });
  }

  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(runTmp, { recursive: true, force: true });
  };
}
