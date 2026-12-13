import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canvasWorld, dropCanvasWorld, type CanvasWorld } from "../test/canvas-fixture.js";
import { approveServer, approveStatic } from "../test/canvas-capture-fixture.js";
import { CanvasCaptureManager } from "./canvas-capture.js";

let world: CanvasWorld;
const execute = vi.fn(async () => 2);
let manager: CanvasCaptureManager;
beforeEach(() => {
  world = canvasWorld();
  execute.mockClear();
  manager = new CanvasCaptureManager({ home: () => world.home, consolePort: () => 4900, execute });
  writeFileSync(join(world.repo, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
});
afterEach(() => dropCanvasWorld(world));

test.each([{ command: "node server.js" }, { port: 5400 }, { folder: "app" }])("changing %j invalidates approval", change => {
  const { repo, home } = world;
  mkdirSync(join(repo, "app"));
  const file = approveServer(home, repo);
  expect(manager.status("one", repo).capabilities.web).toBe(true);
  const box = JSON.parse(readFileSync(file, "utf8"));
  box.terms = JSON.stringify({ ...JSON.parse(box.terms), ...change });
  writeFileSync(file, JSON.stringify(box));
  expect(manager.start({ projectId: "one", repo, target: "web" }).state).toBe("failed");
  expect(execute).not.toHaveBeenCalled();
});

test("one job follows one approved target across clients and never leaks the Mac's project path", async () => {
  const { repo, home } = world;
  approveServer(home, repo);
  expect(manager.start({ projectId: repo, repo, target: "web" }).state).toBe("running");
  expect(manager.status("phone", repo)).toMatchObject({ project: "phone", state: "running" });
  expect(manager.start({ projectId: "phone", repo, target: "web" }).state).toBe("running");
  await vi.waitFor(() => expect(manager.status("phone", repo).state).toBe("done"));
  expect(execute).toHaveBeenCalledTimes(1);
  approveStatic(home, repo);
  expect(manager.status("phone", repo).state).toBe("idle");
});

test("a linked working folder or a missing console identity blocks launch", () => {
  const { repo, home } = world;
  const folder = join(repo, "linked");
  symlinkSync(home, folder);
  approveServer(home, repo, { folder, command: "node server.js", script: "" });
  expect(manager.status("one", repo).capabilities.web).toBe(false);
  approveServer(home, repo);
  expect(new CanvasCaptureManager({ home: () => home }).status("one", repo).capabilities.web).toBe(false);
});

test.each(["command", "port", "folder"])("a stale request cannot use a newly approved %s", key => {
  const { repo, home } = world;
  const original = { command: "node server.js", script: "" };
  approveServer(home, repo, original);
  const digest = manager.digest(repo)!;
  const folder = join(repo, "app");
  mkdirSync(folder);
  approveServer(home, repo, { ...original, [key]: { command: "node app.js", port: 7020, folder }[key] });
  expect(manager.digest(repo)).toBeTruthy();
  expect(manager.digest(repo)).not.toBe(digest);
  expect(manager.start({ projectId: "one", repo, target: "web", digest }).state).toBe("failed");
  expect(execute).not.toHaveBeenCalled();
});

test("errors from one job do not follow a replacement target", async () => {
  const { repo, home } = world;
  approveServer(home, repo);
  execute.mockRejectedValueOnce(new Error("Capture failed"));
  manager.start({ projectId: "one", repo, target: "web" });
  await manager.close();
  expect(manager.status("one", repo).state).toBe("failed");
  approveStatic(home, repo);
  expect(manager.status("one", repo).state).toBe("idle");
});

test.each(["fails", "succeeds"])("a replacement can retry after the running capture %s", async outcome => {
  const { repo, home } = world;
  approveServer(home, repo);
  const first = Promise.withResolvers<number>();
  execute.mockReturnValueOnce(first.promise);
  manager.start({ projectId: "mac", repo, target: "web", digest: manager.digest(repo)! });
  expect(manager.start({ projectId: "phone", repo, target: "web", fullResolution: true, digest: manager.digest(repo)! }).state).toBe("failed");
  approveStatic(home, repo);
  const replacement = { projectId: "phone", repo, target: "all" as const, digest: manager.digest(repo)! };
  const refused = manager.start(replacement);
  const pending = manager.status("phone", repo);
  if (outcome === "fails") first.reject(new Error("Server stopped"));
  else first.resolve(7);
  expect(refused).toMatchObject({
    project: "phone", state: "failed", error: expect.stringMatching(/already running/i), startedAt: null, progress: null,
  });
  expect(pending.state).not.toBe("running");
  await vi.waitFor(() => expect(manager.status("phone", repo)).toMatchObject({ state: "idle", capturedCount: 0, error: null }));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(manager.start(replacement).state).toBe("running");
  await manager.close();
  expect(execute).toHaveBeenCalledTimes(2);
  expect(execute).toHaveBeenLastCalledWith(replacement, expect.any(Function));
  expect(manager.status("phone", repo)).toMatchObject({ state: "done", capturedCount: 2, error: null });
});

test("a rehearsal cannot use the person's approval", () => {
  const { repo, home } = world;
  approveStatic(home, repo);
  const rehearsal = new CanvasCaptureManager({ home: () => home, disabled: true, execute });
  expect(rehearsal.start({ projectId: "one", repo, target: "web" }).state).toBe("failed");
  expect(execute).not.toHaveBeenCalled();
});

test("a package tool must still resolve to the exact Node entry reviewed in the project", () => {
  const { repo, home } = world;
  const bin = join(repo, "node_modules/.bin/vite");
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(repo, "tool.js"), "");
  symlinkSync(join(repo, "tool.js"), bin);
  approveServer(home, repo, { argv: [join(repo, "tool.js"), "--host", "127.0.0.1", "--port", "5173", "--strictPort"] });
  expect(manager.status("one", repo).capabilities.web).toBe(true);
  unlinkSync(bin);
  writeFileSync(join(repo, "other.js"), "");
  symlinkSync(join(repo, "other.js"), bin);
  expect(manager.status("one", repo).capabilities.web).toBe(false);
});

test("a missing browser is reported before starting project code", async () => {
  const { home, repo } = world;
  approveServer(home, repo);
  const { promise, resolve } = Promise.withResolvers<void>();
  const server = await import("./canvas-server.js");
  const start = vi.spyOn(server, "withCanvasServer").mockRejectedValue(new Error("Unexpected server launch"));
  try {
    const capture = new CanvasCaptureManager({
      home: () => home, consolePort: () => 4180, browser: () => null,
      fence: async () => { throw new Error("Unexpected server launch"); },
      onUpdated: () => { if (capture.status("one", repo).state === "failed") resolve(); },
    });
    capture.start({ repo, projectId: "one", target: "web" });
    await promise;
    expect(start).not.toHaveBeenCalled();
    expect(capture.status("one", repo).error).toMatch(/Chrome/);
  } finally { start.mockRestore(); }
});
