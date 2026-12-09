/**
 * Remote Canvas capture runner (src/companion/canvas.ts `canvas.capture.start` / `canvas.capture.status`).
 *
 * Lets a paired iPhone/iPad trigger Web and/or App Canvas captures on this Mac while away from the desk, streaming
 * progress and writing screenshots directly into the same cache (`~/.cache/toolroll/canvas/<repoHash>/...`) that
 * `canvas-reads.ts` and the Mac Canvas read.
 *
 * Security & bounds:
 * - Only invoked after the caller proved active approver standing and project scope.
 * - One capture job at a time across the Mac (bounded CPU/RAM/Simulator use).
 * - Never executes untrusted scripts from the target repo for iOS captures: runs Toolroll's own `scripts/canvas-capture-ios.sh`.
 * - Transient dev servers (when none is already listening) are strictly bounded by timeout and torn down in `finally`.
 * - Every screenshot written is verified as a real PNG and written atomically via temp+rename into the user's cache dir.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canvasCacheRoot, imageMime, repoHash, webSlug } from "./canvas-reads.js";
import { gitStateKey } from "./canvas-state-key.js";
import { chromeLaunchArgs } from "./chrome-launch.js";
import { withoutLeadTokenEnv } from "./names.js";
import { drainPipesAfterExit } from "./pipes-after-exit.js";

export type CanvasCaptureState = "idle" | "running" | "done" | "failed";

export interface CanvasCaptureCapabilities {
  web: boolean;
  app: string[];
}

export interface CanvasCaptureStatus {
  project: string;
  state: CanvasCaptureState;
  progress: string | null;
  capturedCount: number;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  capabilities: CanvasCaptureCapabilities;
}

export interface CanvasCaptureStartInput {
  projectId: string;
  repo: string;
  target: "all" | "web" | "app";
  surface?: string;
}

export interface CanvasCaptureRunnerDeps {
  home?: () => string;
  consoleUrl?: () => string | null;
  onUpdated?: () => void;
  /** Test seam: override headless browser resolution. */
  browser?: () => string | null;
  /** Test seam: override HTTP readiness probe for local dev servers. */
  probe?: (url: string) => Promise<boolean>;
  /** Test seam: override actual web/app capture execution. */
  execute?: (input: CanvasCaptureStartInput, progress: (line: string) => void) => Promise<number>;
}

const MAX_WEB_ROUTES = 10;
const DEV_SERVER_WAIT_MS = 28_000;
const CHROME_SHOT_TIMEOUT_MS = 25_000;
const IOS_SCRIPT_TIMEOUT_MS = 8 * 60_000;

/** Resolves Toolroll's own bundled iOS capture script (never from the target repo). */
function bundledIosCaptureScript(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../scripts/canvas-capture-ios.sh", "../../scripts/canvas-capture-ios.sh"]) {
    const candidate = resolve(here, rel);
    try {
      const st = lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink()) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

/** Finds an installed headless Chrome/Chromium binary on macOS/Linux. */
export function findHeadlessBrowser(home = homedir()): string | null {
  const fixed = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const p of fixed) {
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  const pwDir = join(home, "Library", "Caches", "ms-playwright");
  try {
    const entries = readdirSync(pwDir).filter(n => n.startsWith("chromium")).sort().reverse();
    for (const entry of entries) {
      const candidates = [
        join(pwDir, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        join(pwDir, entry, "chrome-mac", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        join(pwDir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      ];
      for (const c of candidates) {
        try { if (statSync(c).isFile()) return c; } catch { /* next */ }
      }
    }
  } catch { /* no playwright cache */ }
  return null;
}

function readJsonSafe(path: string, maxBytes = 256 * 1024): Record<string, unknown> | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Reads declared iOS/app surface ids from `<repo>/.youi/screens/app.json`. */
function appSurfacesOf(repo: string): string[] {
  const manifest = readJsonSafe(join(repo, ".youi", "screens", "app.json"));
  if (!manifest || !Array.isArray(manifest["surfaces"])) return [];
  const ids: string[] = [];
  for (const item of manifest["surfaces"]) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>)["id"];
      const kind = (item as Record<string, unknown>)["kind"];
      if (typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id) && kind === "ios") ids.push(id);
    }
  }
  return ids;
}

interface DetectedWebServer {
  command: string;
  args: string[];
  port: number;
  label: string;
}

function parsePort(scriptBody: string): number | null {
  const m = /(?:--port|-p|PORT=)\s*=?\s*(\d{2,5})/i.exec(scriptBody);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

function defaultPort(scriptBody: string): number {
  const lower = scriptBody.toLowerCase();
  if (lower.includes("vite")) return 5173;
  if (lower.includes("astro")) return 4321;
  if (lower.includes("gatsby")) return 8000;
  if (lower.includes("expo")) return 8081;
  return 3000;
}

function detectWebServer(repo: string): DetectedWebServer | null {
  const pkg = readJsonSafe(join(repo, "package.json"));
  if (!pkg) return null;
  const scripts = pkg["scripts"];
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return null;
  const map = scripts as Record<string, unknown>;
  const scriptName = typeof map["dev"] === "string" && map["dev"].trim() !== "" ? "dev"
    : typeof map["preview"] === "string" && map["preview"].trim() !== "" ? "preview" : null;
  if (!scriptName) return null;
  const body = String(map[scriptName]);
  const port = parsePort(body) ?? defaultPort(body);
  const pm = existsSync(join(repo, "pnpm-lock.yaml")) ? "pnpm"
    : existsSync(join(repo, "bun.lock")) || existsSync(join(repo, "bun.lockb")) ? "bun"
      : existsSync(join(repo, "yarn.lock")) ? "yarn" : "npm";
  const args = pm === "npm" ? ["run", scriptName] : [scriptName];
  return { command: pm, args, port, label: `${pm} ${scriptName}` };
}

/** Discovers concrete web routes from `.youi/screens/screens.json` or common framework conventions. */
function discoverWebRoutes(repo: string): Array<{ route: string; path: string }> {
  const screensFile = readJsonSafe(join(repo, ".youi", "screens", "screens.json"));
  if (screensFile && Array.isArray(screensFile["screens"])) {
    const out: Array<{ route: string; path: string }> = [];
    for (const item of screensFile["screens"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const path = typeof rec["path"] === "string" ? rec["path"].trim() : "";
      const route = typeof rec["route"] === "string" && rec["route"].trim() !== "" ? rec["route"].trim() : path;
      if (!path.startsWith("/") || path.includes("[") || path.includes(":")) continue;
      out.push({ route, path });
      if (out.length >= MAX_WEB_ROUTES) break;
    }
    if (out.length > 0) return out;
  }

  // Fallback route discovery (Next.js app/pages, Astro/SvelteKit/Vite)
  const routes: Array<{ route: string; path: string }> = [{ route: "/", path: "/" }];
  const seen = new Set<string>(["/"]);
  const add = (p: string) => {
    if (seen.has(p) || routes.length >= MAX_WEB_ROUTES) return;
    seen.add(p);
    routes.push({ route: p, path: p });
  };
  for (const base of [join(repo, "app"), join(repo, "src", "app")]) {
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name.startsWith("_") || name.startsWith(".") || name.startsWith("[") || name.startsWith("(") || name === "api") continue;
        if (existsSync(join(base, name, "page.tsx")) || existsSync(join(base, name, "page.jsx")) || existsSync(join(base, name, "page.ts"))) {
          add(`/${name}`);
        }
      }
    } catch { /* ignore */ }
  }
  for (const base of [join(repo, "pages"), join(repo, "src", "pages")]) {
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const m = /^([a-zA-Z0-9-]+)\.(?:tsx|jsx|astro|vue|svelte|html)$/.exec(entry.name);
        if (!m || m[1] === "index" || m[1] === "_app" || m[1] === "_document" || m[1] === "404" || m[1] === "500") continue;
        add(`/${m[1]}`);
      }
    } catch { /* ignore */ }
  }
  return routes;
}

function canvasCapabilitiesOf(repo: string, consoleUrl: string | null = null): CanvasCaptureCapabilities {
  const app = appSurfacesOf(repo);
  const hasScreensJson = existsSync(join(repo, ".youi", "screens", "screens.json"));
  const hasWebServer = detectWebServer(repo) !== null;
  const isSelfConsole = consoleUrl !== null && existsSync(join(repo, "src", "serve.ts"));
  return { web: hasWebServer || (hasScreensJson && isSelfConsole), app };
}

function probeHttp(url: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise(resolveProbe => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      res.resume();
      resolveProbe((res.statusCode ?? 500) < 500);
    });
    req.on("error", () => resolveProbe(false));
    req.on("timeout", () => { req.destroy(); resolveProbe(false); });
  });
}

async function waitForUrl(url: string, deadlineMs: number, probe: (u: string) => Promise<boolean> = probeHttp): Promise<boolean> {
  while (Date.now() < deadlineMs) {
    if (await probe(url)) return true;
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

function resolveExecutableOnPath(cmd: string): string {
  const dirs = [...(process.env["PATH"] ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  for (const d of dirs) {
    if (!d) continue;
    const candidate = join(d, cmd);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return cmd;
}

async function captureUrlWithBrowser(browser: string, url: string, width: number, height: number, outPath: string): Promise<boolean> {
  const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}.png`;
  const tmpProfile = mkdtempSync(join(tmpdir(), "toolroll-canvas-chrome-"));
  const args = chromeLaunchArgs([
    "--headless=new",
    `--user-data-dir=${tmpProfile}`,
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    `--window-size=${width},${height}`,
    "--virtual-time-budget=2500",
    `--screenshot=${tmpPath}`,
    url,
  ], { ephemeral: true });
  let child: ChildProcess;
  try {
    child = spawn(browser, args, { stdio: "ignore", env: withoutLeadTokenEnv({ ...process.env, HOME: homedir() }) });
  } catch {
    try { rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
    return false;
  }
  return new Promise(resolveShot => {
    let settled = false;
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, CHROME_SHOT_TIMEOUT_MS);
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
      if (!ok) { try { unlinkSync(tmpPath); } catch { /* ignore */ } }
      resolveShot(ok);
    };
    child.on("error", () => done(false));
    child.on("close", code => {
      if (code !== 0) {
        done(false);
        return;
      }
      try {
        const bytes = readFileSync(tmpPath);
        if (bytes.length > 0 && imageMime(bytes) === "image/png") {
          renameSync(tmpPath, outPath);
          done(true);
          return;
        }
      } catch { /* fall through */ }
      done(false);
    });
  });
}

function runIosCaptureScript(scriptPath: string, repo: string, surface: string, progress: (line: string) => void): Promise<number> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("/bin/bash", [scriptPath, "--repo", repo, "--surface", surface], {
      cwd: repo,
      env: withoutLeadTokenEnv({ ...process.env, HOME: homedir() }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, IOS_SCRIPT_TIMEOUT_MS);
    let lastError = "";
    let captured = 0;
    const handleChunk = (buf: Buffer) => {
      for (const rawLine of buf.toString("utf8").split("\n")) {
        const line = rawLine.trim();
        if (line.startsWith("progress:")) {
          const msg = line.slice("progress:".length).trim();
          if (msg) progress(msg);
          if (/captured|saved/i.test(msg)) captured += 1;
        } else if (line.startsWith("error:")) {
          lastError = line.slice("error:".length).trim();
        }
      }
    };
    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.on("error", err => { clearTimeout(timer); rejectRun(err); });
    drainPipesAfterExit(child);
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolveRun(Math.max(1, captured));
      else rejectRun(new Error(lastError || `iOS capture script exited with code ${code ?? "unknown"}`));
    });
  });
}

/** Manages bounded remote Canvas captures on this Mac (at most one active capture at a time). */
export class CanvasCaptureManager {
  private readonly home: () => string;
  private readonly browserResolver: (() => string | null) | undefined;
  private readonly probeUrl: (url: string) => Promise<boolean>;
  private readonly consoleUrl: () => string | null;
  private readonly onUpdated: (() => void) | undefined;
  private readonly executeOverride: CanvasCaptureRunnerDeps["execute"] | undefined;
  private readonly jobs = new Map<string, CanvasCaptureStatus>();
  private activeProject: string | null = null;

  constructor(deps: CanvasCaptureRunnerDeps = {}) {
    this.home = deps.home ?? homedir;
    this.browserResolver = deps.browser;
    this.probeUrl = deps.probe ?? probeHttp;
    this.consoleUrl = deps.consoleUrl ?? (() => null);
    this.onUpdated = deps.onUpdated;
    this.executeOverride = deps.execute;
  }

  status(projectId: string, repo: string): CanvasCaptureStatus {
    const capabilities = canvasCapabilitiesOf(repo, this.consoleUrl());
    const saved = this.jobs.get(projectId);
    if (saved) return { ...saved, capabilities };
    return {
      project: projectId,
      state: "idle",
      progress: null,
      capturedCount: 0,
      error: null,
      startedAt: null,
      finishedAt: null,
      capabilities,
    };
  }

  start(input: CanvasCaptureStartInput): CanvasCaptureStatus {
    const existing = this.jobs.get(input.projectId);
    if (existing?.state === "running") return this.status(input.projectId, input.repo);
    if (this.activeProject !== null && this.activeProject !== input.projectId) {
      throw Object.assign(new Error("Another project is capturing screens on your Mac right now. Try again in a moment."), { code: "busy" });
    }
    const capabilities = canvasCapabilitiesOf(input.repo, this.consoleUrl());
    const nowIso = new Date().toISOString();
    const job: CanvasCaptureStatus = {
      project: input.projectId,
      state: "running",
      progress: "Preparing capture on your Mac…",
      capturedCount: 0,
      error: null,
      startedAt: nowIso,
      finishedAt: null,
      capabilities,
    };
    this.jobs.set(input.projectId, job);
    this.activeProject = input.projectId;
    this.onUpdated?.();

    const updateProgress = (msg: string) => {
      job.progress = msg;
      this.onUpdated?.();
    };

    const run = this.executeOverride
      ? this.executeOverride(input, updateProgress)
      : this.executeReal(input, updateProgress);

    run.then(count => {
      job.state = "done";
      job.capturedCount = count;
      job.progress = count === 1 ? "Captured 1 screen" : `Captured ${count} screens`;
      job.finishedAt = new Date().toISOString();
      if (this.activeProject === input.projectId) this.activeProject = null;
      this.onUpdated?.();
    }).catch((err: unknown) => {
      job.state = "failed";
      job.error = err instanceof Error ? err.message : "Couldn't capture screens on your Mac.";
      job.progress = null;
      job.finishedAt = new Date().toISOString();
      if (this.activeProject === input.projectId) this.activeProject = null;
      this.onUpdated?.();
    });

    return { ...job };
  }

  private async executeReal(input: CanvasCaptureStartInput, progress: (line: string) => void): Promise<number> {
    const repo = realpathSync(input.repo);
    const caps = canvasCapabilitiesOf(repo, this.consoleUrl());
    const wantWeb = (input.target === "all" || input.target === "web") && caps.web;
    const wantAppSurfaces = (input.target === "all" || input.target === "app")
      ? (input.surface ? caps.app.filter(s => s === input.surface) : caps.app)
      : [];

    if (!wantWeb && wantAppSurfaces.length === 0) {
      throw new Error("No web dev server (package.json dev/preview) or iOS Canvas manifest (.youi/screens/app.json) was found in this project.");
    }

    let totalCaptured = 0;

    if (wantWeb) {
      totalCaptured += await this.captureWeb(repo, progress);
    }
    if (wantAppSurfaces.length > 0) {
      const script = bundledIosCaptureScript();
      if (script === null) {
        if (totalCaptured === 0) throw new Error("iOS capture script isn't available in this Toolroll install.");
      } else {
        for (const surface of wantAppSurfaces) {
          progress(`Capturing ${surface} app screens…`);
          totalCaptured += await runIosCaptureScript(script, repo, surface, progress);
        }
      }
    }

    if (totalCaptured === 0) {
      throw new Error("No screenshots were produced. Check that the project's dev server starts cleanly.");
    }
    return totalCaptured;
  }

  private async captureWeb(repo: string, progress: (line: string) => void): Promise<number> {
    const browser = this.browserResolver ? this.browserResolver() : findHeadlessBrowser(this.home());
    if (browser === null) {
      throw new Error("No Chrome or Chromium browser was found on your Mac to capture web screens.");
    }
    const routes = discoverWebRoutes(repo);
    const detected = detectWebServer(repo);
    let baseUrl: string | null = null;
    let transientServer: ChildProcess | null = null;

    // 1. Prefer an already running server (Toolroll's own console or an already-running dev server on the expected port)
    const selfUrl = this.consoleUrl();
    if (selfUrl && existsSync(join(repo, "src", "serve.ts")) && await this.probeUrl(selfUrl)) {
      baseUrl = selfUrl.replace(/\/$/, "");
    } else if (detected) {
      const candidate = `http://127.0.0.1:${detected.port}`;
      if (await this.probeUrl(candidate)) {
        baseUrl = candidate;
      } else {
        if (!existsSync(join(repo, "node_modules"))) {
          throw new Error(`Dependencies aren't installed yet in this project (missing node_modules for ${detected.label}).`);
        }
        progress(`Starting ${detected.label} on port ${detected.port}…`);
        const exe = resolveExecutableOnPath(detected.command);
        transientServer = spawn(exe, detected.args, {
          cwd: repo,
          env: withoutLeadTokenEnv({ ...process.env, PORT: String(detected.port), BROWSER: "none", CI: "1" }),
          stdio: "ignore",
          detached: true,
        });
        const ready = await waitForUrl(candidate, Date.now() + DEV_SERVER_WAIT_MS, this.probeUrl);
        if (!ready) {
          throw new Error(`Dev server (${detected.label}) didn't answer on port ${detected.port} within ${Math.round(DEV_SERVER_WAIT_MS / 1000)}s.`);
        }
        baseUrl = candidate;
      }
    }

    if (baseUrl === null) {
      throw new Error("No running local web server or package.json dev/preview script found for this project.");
    }

    try {
      const appPaths = appSurfacesOf(repo).length > 0 ? [":(exclude)ios"] : [];
      const stateKey = gitStateKey(repo, appPaths) ?? "latest";
      const outDir = join(canvasCacheRoot(this.home()), repoHash(repo), stateKey);
      mkdirSync(outDir, { recursive: true });
      let captured = 0;
      for (let i = 0; i < routes.length; i += 1) {
        const entry = routes[i]!;
        const slug = webSlug(entry.route);
        const targetUrl = `${baseUrl}${entry.path}`;
        progress(`Capturing ${entry.route} (${i + 1} of ${routes.length})…`);
        const desktopOk = await captureUrlWithBrowser(browser, targetUrl, 1440, 900, join(outDir, `${slug}-desktop.png`));
        const mobileOk = await captureUrlWithBrowser(browser, targetUrl, 390, 844, join(outDir, `${slug}-mobile.png`));
        if (desktopOk || mobileOk) captured += 1;
      }
      return captured;
    } finally {
      if (transientServer && transientServer.pid) {
        try { process.kill(-transientServer.pid, "SIGTERM"); } catch { try { transientServer.kill("SIGTERM"); } catch { /* ignore */ } }
      }
    }
  }
}
