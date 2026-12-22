/**
 * In-sandbox PTY bridge for interactive Direct Chat terminals on macOS Seatbelt.
 *
 * Why this exists:
 * Toolroll's macOS Seatbelt profile (src/sandbox-runtime.ts) runs `(deny default)`
 * and grants `file-ioctl` on `/dev/ttys*` ONLY for pseudo-terminals created
 * INSIDE the sandbox (`(extension "com.apple.sandbox.pty")`), keeping all other
 * terminals (including the operator's own) inaccessible. Because `TerminalHost`
 * spawns the sandbox under an outer `node-pty` allocated outside Seatbelt, an
 * interactive TUI (such as Claude Code / Ink calling `setRawMode` / `tcsetattr`)
 * directly on that outer FD gets `EPERM` on `file-ioctl`.
 *
 * Running this small bridge INSIDE the unmodified Seatbelt fence allocates an
 * inner PTY inside the sandbox (carrying `com.apple.sandbox.pty`), relays raw
 * stdin/stdout transparently (the outer PTY is set raw before `sandbox-exec`),
 * and forwards window resizes from the launch's own private temp file on SIGWINCH.
 * Zero sandbox rules are widened.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const targetFile = args[0];
const targetArgs = args.slice(1);
if (!targetFile) {
  process.stderr.write("toolroll: missing target command for session-view PTY bridge\n");
  process.exit(126);
}

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

const initialCols = clamp(process.env["TOOLROLL_PTY_COLS"], 2, 500, 100);
const initialRows = clamp(process.env["TOOLROLL_PTY_ROWS"], 1, 200, 30);
const sizeFile = process.env["TOOLROLL_PTY_SIZE_FILE"] ?? "";

const childEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue;
  if (k === "TOOLROLL_PTY_COLS" || k === "TOOLROLL_PTY_ROWS" || k === "TOOLROLL_PTY_SIZE_FILE") continue;
  childEnv[k] = v;
}

const require = createRequire(import.meta.url);
const nodePty = require("@lydell/node-pty") as typeof import("@lydell/node-pty");

const child = nodePty.spawn(targetFile, targetArgs, {
  name: childEnv["TERM"] || "xterm-256color",
  cwd: process.cwd(),
  env: childEnv,
  cols: initialCols,
  rows: initialRows,
});

child.onData(data => {
  try { process.stdout.write(data); } catch { /* outer pipe closed */ }
});

child.onExit(({ exitCode, signal }) => {
  if (signal) {
    process.exit(128 + signal);
  }
  process.exit(exitCode ?? 0);
});

process.stdin.on("data", chunk => {
  try {
    child.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  } catch { /* child already exited */ }
});
process.stdin.on("end", () => {
  try { child.kill("SIGHUP"); } catch { /* already gone */ }
});
process.stdin.resume();

const applySizeFromFile = () => {
  if (!sizeFile) return;
  try {
    const parsed = JSON.parse(readFileSync(sizeFile, "utf8")) as { cols?: unknown; rows?: unknown };
    const cols = clamp(parsed.cols, 2, 500, initialCols);
    const rows = clamp(parsed.rows, 1, 200, initialRows);
    child.resize(cols, rows);
  } catch { /* ignore transient or malformed size updates */ }
};

process.on("SIGWINCH", applySizeFromFile);
for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    try { child.kill(sig); } catch { /* already exited */ }
  });
}
