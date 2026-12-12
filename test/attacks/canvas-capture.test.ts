import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CanvasCaptureManager } from "../../src/canvas-capture.js";
import { canvasWorld, dropCanvasWorld, type CanvasWorld } from "../canvas-fixture.js";
import { approveServer, approveStatic, sha } from "../canvas-capture-fixture.js";

let world: CanvasWorld;
beforeEach(() => {
  world = canvasWorld();
  mkdirSync(join(world.repo, "src"));
  writeFileSync(join(world.repo, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
});
afterEach(() => dropCanvasWorld(world));

function refuse(target: "web" | "all" | "app" = "web") {
  const { repo, home } = world;
  const fence = vi.fn(async (): Promise<never> => { throw new Error("Unexpected server launch"); });
  const browser = vi.fn(() => "/usr/bin/false");
  const deps = { home: () => home, consolePort: () => 4180, fence, browser };
  const manager = new CanvasCaptureManager(deps);
  expect(manager.status("one", repo).capabilities).toEqual({ web: false, app: [] });
  const job = manager.start({ projectId: "one", repo, target });
  expect(job.state).toBe("failed");
  expect(job.error).toBeTruthy();
  expect(job.capabilities).toEqual({ web: false, app: [] });
  expect(fence).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
}

test("a planted src/serve.ts cannot choose the console", () => {
  writeFileSync(join(world.repo, "src/serve.ts"), "");
  refuse();
});

test("a port in package.json cannot select another localhost service or launch a script", () => {
  writeFileSync(join(world.repo, "package.json"), JSON.stringify({ scripts: { dev: "vite --port 6108" } }));
  writeFileSync(join(world.repo, "pnpm-lock.yaml"), "");
  refuse();
});

test("a repo manifest alone never authorizes a simulator build, even through all", () => {
  refuse("app");
  refuse("all");
});

test.each(["http://127.0.0.1:4180", "//localhost:6108", "/\\localhost:6108", "http://169.254.169.254", "http://[fe80::1]", "/../outside", "/%2f%2flocalhost"])("refuses a destination in place of a route: %s", path => {
  approveStatic(world.home, world.repo, "hello", { routes: [{ file: "dist/work.html", path, sha256: sha("hello") }] });
  refuse();
});

test.each([
  '<MeTa http-equiv="refresh" content="0;url=http://127.0.0.1:4180">',
  '<meta/http-equiv=ref&#114;esh content="0;URL=//localhost:6108">',
  '<script>location="http://169.254.169.254/"</script>',
  '<base href="http://localhost:6108"><iframe src="/"></iframe>',
])("rejects redirect documents before rendering %s", html => {
  approveStatic(world.home, world.repo, html);
  refuse();
});

test("does not follow a redirected settings file or build folder", () => {
  const { home, repo } = world;
  const file = approveStatic(home, repo);
  renameSync(file, join(repo, "settings"));
  symlinkSync(join(repo, "settings"), file);
  refuse();
  renameSync(join(repo, "settings"), file);
  renameSync(join(repo, "dist"), join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), join(repo, "dist"));
  refuse();
});

test("a changed digest, project or executable invalidates the target", () => {
  const { home, repo } = world;
  const file = approveStatic(home, repo);
  writeFileSync(file, readFileSync(file, "utf8").replace("390x844", "390x845"));
  refuse();
  approveStatic(home, repo, "hello", { project: home });
  refuse();
  approveStatic(home, repo, "hello", { executable: join(repo, "node_modules/.bin/chrome") });
  refuse();
  approveStatic(home, repo, "hello", { arguments: ["--no-sandbox"] });
  refuse();
  approveStatic(home, repo);
  writeFileSync(join(repo, "dist/work.html"), "different");
  refuse();
});

test("switching approved targets while a capture starts cancels the job before Chrome", async () => {
  const { home, repo } = world;
  approveStatic(home, repo);
  const browser = vi.fn(() => "/usr/bin/false");
  const failed = Promise.withResolvers<void>();
  const manager = new CanvasCaptureManager({
    home: () => home, browser,
    onUpdated: () => {
      if (manager.status("one", repo).state === "failed") failed.resolve();
      if (manager.status("one", repo).progress?.includes("/work")) approveStatic(home, repo, "<h1>Other page</h1>");
    },
  });
  expect(manager.start({ projectId: "one", repo, target: "web" }).state).toBe("running");
  await failed.promise;
  expect(browser).not.toHaveBeenCalled();
});

test("a settings route must match the page selected on the Mac", () => {
  approveStatic(world.home, world.repo, "hello", { routes: [{ file: "dist/work.html", path: "/admin", sha256: sha("hello") }] });
  refuse();
});

test("a linked cache ancestor cannot send capture writes into the project", async () => {
  const { home, repo } = world;
  approveStatic(home, repo);
  renameSync(join(home, ".cache"), join(home, "previous"));
  symlinkSync(repo, join(home, ".cache"));
  const manager = new CanvasCaptureManager({ home: () => home, browser: () => null,
    onUpdated: () => { if (manager.status("one", repo).state === "failed") failed.resolve(); },
  });
  const failed = Promise.withResolvers<void>();
  manager.start({ projectId: "one", repo, target: "web" });
  await failed.promise;
  expect(manager.status("one", repo).error).toMatch(/cache/);
  expect(manager.status("one", repo).state).toBe("failed");
  expect(existsSync(join(repo, "toolroll"))).toBe(false);
});

test("the console port is unavailable even with explicit server settings", () => {
  approveServer(world.home, world.repo, { port: 4180 });
  refuse();
});

test("changing a package script cannot replace what the person approved", () => {
  const { home, repo } = world;
  approveServer(home, repo);
  const manager = new CanvasCaptureManager({ home: () => home, consolePort: () => 4200 });
  expect(manager.status("one", repo).capabilities.web).toBe(true);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { dev: "node other.js" } }));
  expect(manager.start({ projectId: "one", repo, target: "web" }).state).toBe("failed");
});

test("a running build cannot grant itself capture access before the first approval exists", async () => {
  const { agentFence } = await import("../../src/agent-fence.js");
  const { home, repo } = world;
  const settings = join(home, ".config/toolroll/canvas");
  const state = join(home, ".config/toolroll");
  mkdirSync(state, { recursive: true });
  const fence = () => agentFence({ home, worktree: repo, databaseFile: join(state, "orders.db") });
  expect(fence()).toContain(settings);
  mkdirSync(join(settings, ".git"), { recursive: true });
  expect(fence()).toContain(settings);
});
