/** Person-started Canvas capture. The console and phone share one job per canonical project.
 * The Mac's Simulator trust prompt is local and never authorizes a paired device to run Xcode. */
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { canvasCacheRoot, canvasWebStateKey, imageMime, repoHash, webSlug } from "./canvas-reads.js";
import { withCanvasServer, type ServerFence } from "./canvas-server.js";
import { installedCaptureBrowser, captureTarget, type StaticCapture, type ServerCapture } from "./canvas-target.js";
import { chromeLaunchArgs } from "./chrome-launch.js";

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
  fullResolution?: boolean;
  projectId: string;
  repo: string;
  target: "all" | "web" | "app";
  surface?: string;
  digest?: string;
}

export interface CanvasCaptureRunnerDeps {
  disabled?: boolean;
  home?: () => string;
  consolePort?: () => number | null;
  fence?: ServerFence;
  onUpdated?: () => void;
  /** Test seam: override headless browser resolution. */
  browser?: () => string | null;
  /** Test seam: override approved web capture execution. */
  execute?: (input: CanvasCaptureStartInput, progress: (line: string) => void) => Promise<number>;
}

const SETUP = "Open Canvas on your Mac and choose Set up capture. Approve a server or HTML files.";

function busyCapture(project: string, web: boolean): CanvasCaptureStatus {
  return {
    project, state: "failed", progress: null, capturedCount: 0, startedAt: null, finishedAt: null,
    error: "A capture is already running. Try again in a moment.", capabilities: { web, app: [] },
  };
}

// The outer document has no project markup. A sandboxed data frame has an opaque origin, no scripts,
// forms, popups or top navigation. Both documents forbid network resources, even during parsing.
function offlineDocument(html: string): string {
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
  const head = (csp: string) => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const child = Buffer.from(head(policy) + html).toString("base64");
  return head(policy + "; frame-src data:") + `<iframe sandbox style="position:fixed;inset:0;border:0;width:100%;height:100%" src="data:text/html;charset=utf-8;base64,${child}"></iframe>`;
}

async function render(browser: string, argsForPage: readonly string[], html: string, viewport: string, fullResolution: boolean, signal: AbortSignal): Promise<Buffer> {
  const profile = mkdtempSync(join(tmpdir(), "so-cmd-canvas-browser-"));
  try {
    const page = join(profile, "preview.html");
    const shot = join(profile, "screen.png");
    writeFileSync(page, offlineDocument(html), { flag: "wx", mode: 0o600 });
    const args = chromeLaunchArgs([
      ...argsForPage, ...(fullResolution ? ["--force-device-scale-factor=2"] : []), `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-quic",
      "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://offline.invalid:80", "--proxy-bypass-list=<-loopback>",
      `--window-size=${viewport}`, `--screenshot=${shot}`, pathToFileURL(page).href,
    ], { ephemeral: true });
    await new Promise<void>((resolve, reject) => {
      const child = spawn(browser, args, {
        cwd: profile, stdio: "ignore", signal, timeout: 25_000, killSignal: "SIGKILL",
        env: { HOME: profile, TMPDIR: profile, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
      });
      child.once("error", () => { if (!child.pid) reject(new Error("Chrome couldn’t start.")); });
      child.once("close", code => code === 0 ? resolve() : reject(new Error("Chrome couldn’t capture this page.")));
    });
    if (statSync(shot).size > 16 * 1024 * 1024) throw new Error();
    const bytes = readFileSync(shot);
    if (imageMime(bytes) !== "image/png") throw new Error();
    return bytes;
  } catch {
    throw new Error("Chrome couldn’t save a screenshot. Check the HTML files and try again.");
  } finally {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort: Chrome helpers may linger */ }
  }
}

// Check each parent before creating the next directory. Never follow a cache alias into a checkout.
function prepareCache(home: string, out: string): string {
  try {
    let dir = home;
    for (const part of relative(home, out).split(sep)) {
      dir = join(dir, part);
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0 || realpathSync(dir) !== dir) throw new Error();
    }
    return mkdtempSync(join(out, "incoming-"));
  } catch { throw new Error("Check your Canvas cache folder."); }
}

/** One active job per console. */
export class CanvasCaptureManager {
  private readonly home: () => string;
  private readonly browserResolver: (() => string | null) | undefined;
  private readonly onUpdated: (() => void) | undefined;
  private readonly executeOverride: CanvasCaptureRunnerDeps["execute"] | undefined;
  private readonly jobs = new Map<string, { fullResolution: boolean; digest: string | null; job: CanvasCaptureStatus }>();
  private readonly shutdown = new AbortController();
  private pending: Promise<void> | undefined;
  private activeProject: string | null = null;

  constructor(private readonly deps: CanvasCaptureRunnerDeps = {}) {
    this.home = deps.home ?? homedir;
    this.browserResolver = deps.browser;
    this.onUpdated = deps.onUpdated;
    this.executeOverride = deps.execute;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.pending;
  }

  private target(repo: string) {
    if (this.deps.disabled) return null;
    return captureTarget(this.home(), repo, this.deps.consolePort?.() ?? null);
  }

  digest(repo: string): string | null {
    return this.target(repo)?.digest ?? null;
  }

  status(projectId: string, repo: string): CanvasCaptureStatus {
    const digest = this.digest(repo);
    const capabilities = { web: digest !== null, app: [] };
    const saved = this.jobs.get(repo);
    if (saved && saved.digest === digest) return { ...saved.job, project: projectId, capabilities };
    if (saved?.job.state === "running") return busyCapture(projectId, capabilities.web);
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

  start(input: CanvasCaptureStartInput, checkAccess: () => void = () => {}): CanvasCaptureStatus {
    const web = (input.target === "all" || input.target === "web") && input.surface === undefined;
    const existing = this.jobs.get(input.repo);
    if (existing?.job.state === "running") {
      if (web && existing.fullResolution === (input.fullResolution === true) && (input.digest === undefined || input.digest === existing.digest)) {
        return this.status(input.projectId, input.repo);
      }
      return busyCapture(input.projectId, this.digest(input.repo) !== null);
    }
    if (this.activeProject !== null || this.shutdown.signal.aborted) {
      throw Object.assign(new Error("Another project is capturing screens on your Mac right now. Try again in a moment."), { code: "busy" });
    }
    const home = this.home();
    const config = this.target(input.repo);
    const capabilities = { web: config !== null, app: [] };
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
    this.jobs.set(input.repo, { fullResolution: input.fullResolution === true, digest: config?.digest ?? null, job });
    if (!config || !web || (input.digest !== undefined && input.digest !== config.digest)) {
      job.state = "failed";
      job.progress = null;
      job.error = !web ? "Start a Simulator capture in Canvas on your Mac." : config ? "Capture settings changed. Check the target and try again." : SETUP;
      job.startedAt = null;
      job.finishedAt = nowIso;
      return { ...job };
    }
    this.activeProject = input.repo;
    this.onUpdated?.();

    const updateProgress = (msg: string) => {
      job.progress = msg;
      this.onUpdated?.();
    };

    const run = async () => {
      checkAccess();
      if (this.digest(input.repo) !== config.digest) throw new Error(SETUP);
      if (this.executeOverride) return this.executeOverride(input, updateProgress);
      return this.captureWeb(home, input.repo, config, updateProgress, checkAccess, input.fullResolution === true);
    };

    this.pending = run().then(count => {
      job.state = "done";
      job.capturedCount = count;
      job.progress = count === 1 ? "Captured 1 screen" : `Captured ${count} screens`;
      job.finishedAt = new Date().toISOString();
      if (this.activeProject === input.repo) this.activeProject = null;
      this.onUpdated?.();
    }).catch((err: unknown) => {
      job.state = "failed";
      job.error = err instanceof Error && !("path" in err) && !("syscall" in err)
        ? err.message : "Couldn't save the screens. Check the available disk space on your Mac.";
      job.progress = null;
      job.finishedAt = new Date().toISOString();
      if (this.activeProject === input.repo) this.activeProject = null;
      this.onUpdated?.();
    });

    return { ...job };
  }

  private async captureWeb(home: string, repo: string, config: StaticCapture | ServerCapture, progress: (line: string) => void, checkAccess: () => void, fullResolution: boolean): Promise<number> {
    const check = () => {
      checkAccess();
      this.shutdown.signal.throwIfAborted();
      if (this.digest(repo) !== config.digest) {
        // Report the changed target before cleanup releases the capture slot.
        this.onUpdated?.();
        throw new Error(SETUP);
      }
    };
    const stateKey = await canvasWebStateKey(repo) ?? "latest";
    check();
    const out = join(canvasCacheRoot(home), repoHash(repo), stateKey + "-o" + config.digest.slice(0, 12));
    const staging = prepareCache(home, out);
    const files: string[] = [];
    const requireBrowser = () => {
      const browser = this.browserResolver ? this.browserResolver() : installedCaptureBrowser();
      if (!browser) throw new Error("Install Google Chrome in Applications on your Mac to capture these screens.");
      return browser;
    };
    const capture = async (shot: (browser: string, index: number, size: string) => Promise<Buffer>) => {
      for (const [index, page] of config.pages.entries()) {
        progress(`Capturing ${page.path} (${index + 1} of ${config.pages.length})…`);
        for (const [name, size] of [["desktop", "1440,900"], ["mobile", "390,844"]] as const) {
          check();
          const png = await shot(requireBrowser(), index, size);
          const file = webSlug(page.path) + "-" + name + ".png";
          writeFileSync(join(staging, file), png, { flag: "wx", mode: 0o600 });
          files.push(file);
        }
      }
    };
    try {
      if ("port" in config) {
        requireBrowser();
        if (!this.deps.fence) throw new Error("Open Canvas on your Mac to run a capture server.");
        progress(`Starting the capture server on port ${config.port}…`);
        const { renderLive } = await import("./canvas-browser.js");
        await withCanvasServer(repo, config, this.deps.fence, check, this.shutdown.signal,
          read => capture((browser, index, size) => renderLive(browser, config.port, config.pages[index]!.path, size, read, this.shutdown.signal, fullResolution)));
      } else await capture((browser, index, size) => render(browser, config.args, config.pages[index]!.html, size, fullResolution, this.shutdown.signal));
      check();
      if (realpathSync(staging) !== staging) throw new Error("Check your Canvas cache folder.");
      for (const file of files) renameSync(join(staging, file), join(out, file));
      return config.pages.length;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
