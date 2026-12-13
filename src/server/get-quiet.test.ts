/**
 * A plain GET only reads (docs/plans/get-side-effects.md). For every GET and HEAD row in the route table, signed in and
 * signed out, against a world where each action a page visit used to take would fire (test/quiet-world.ts): no table
 * changes outside the allowed bookkeeping, no child process starts, nothing reaches the network, and no notification is
 * queued.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.js";
import { listDirectChatSubscriptionModels, locateDirectChatBinary } from "../agent-thread/providers.js";
import { recordAgyCatalog } from "../model-catalog.js";
import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const effects = vi.hoisted(() => ({ list: [] as string[], on: false }));
const note = (what: string) => { if (effects.on) effects.list.push(what); };
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  const wrap = <F extends (...args: never[]) => unknown>(name: string, fn: F): F => ((...args: Parameters<F>) => {
    if (effects.on) effects.list.push(`spawn ${name} ${String(args[0])} ${Array.isArray(args[1]) ? (args[1] as string[]).join(" ") : ""}`.trim());
    return fn(...args);
  }) as F;
  const spied = { spawn: wrap("spawn", real.spawn), spawnSync: wrap("spawnSync", real.spawnSync), execFile: wrap("execFile", real.execFile),
    execFileSync: wrap("execFileSync", real.execFileSync), exec: wrap("exec", real.exec), execSync: wrap("execSync", real.execSync), fork: wrap("fork", real.fork) };
  return { ...real, ...spied, default: { ...real, ...spied } };
});
vi.mock("node:https", async original => {
  const real = await original<typeof import("node:https")>();
  const request = ((...args: Parameters<typeof real.request>) => { if (effects.on) effects.list.push(`https ${String(args[0])}`); return real.request(...args); }) as typeof real.request;
  const get = ((...args: Parameters<typeof real.get>) => { if (effects.on) effects.list.push(`https ${String(args[0])}`); return real.get(...args); }) as typeof real.get;
  return { ...real, request, get, default: { ...real, request, get } };
});

import { ROUTES } from "./route-table.js";
import { backgroundInstalled } from "../laptop-background.js";
import * as prompt from "../prompt.js";
import { asReadOnlyRequest, inReadOnlyRequest } from "../read-only-request.js";
import { openQuietWorld, type QuietWorld } from "../../test/quiet-world.js";

test("Direct Chat reads the captured catalog without spawning an installed agy", () => {
  const dir = mkdtempSync(join(tmpdir(), "quiet-agy-"));
  const store = openStore(":memory:");
  try {
    writeFileSync(join(dir, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    vi.stubEnv("PATH", dir);
    expect(locateDirectChatBinary("gemini")).not.toBeNull();
    recordAgyCatalog([{ id: "gemini-example-low", label: "Example (Low)" }], store);
    effects.list.length = 0;
    effects.on = true;
    const models = asReadOnlyRequest(() => listDirectChatSubscriptionModels(store, dir));
    expect(models.some(row => row.id === "gemini-example")).toBe(true);
    expect(effects.list).toEqual([]);
  } finally {
    effects.on = false;
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background installation status never runs the command-only agent ancestry probe", () => {
  const probe = vi.spyOn(prompt, "underAgent").mockImplementation(() => { throw Error("status read probed process ancestry"); });
  try {
    expect(backgroundInstalled({ platform: "linux", home: import.meta.dirname })).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  } finally { probe.mockRestore(); }
});

describe("console reads", () => {
let world: QuietWorld;
beforeEach(async () => {
  effects.list.length = 0; effects.on = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => { note(`fetch ${String(input instanceof Request ? input.url : input)}`); throw new Error("no network in this test"); });
  world = await openQuietWorld(note);
});
afterEach(async () => {
  effects.on = false;
  vi.restoreAllMocks();
  await world.close();
});

test("every GET and HEAD row only reads: no writes beyond bookkeeping, no process, no network, no notification", async () => {
  const { cookie } = await world.signIn();
  world.signExpiredMode();
  // The world is as seeded: the mode still open, the turn still running, the pause still open.
  expect(world.openModes()).toBe(1);
  expect(world.store.getLeadTurn(world.turnId)?.state).toBe("running");
  expect(world.pauseOpen()).toBe(true);
  const notified = world.notifications();
  // Let the start-up look finish (it is not a page visit), then the agent signs in: a probe from here on would see it.
  await new Promise(done => setTimeout(done, 200));
  world.setSignedIn(true);
  // The lead's follow pass (every 5 s) settles that turn on its own: it is not a page visit, so while the routes are
  // walked it waits, and only a page could settle the turn (which this would then see).
  const sweep = world.store.sweepStaleLeadTurns.bind(world.store);
  vi.spyOn(world.store, "sweepStaleLeadTurns").mockImplementation(now => inReadOnlyRequest() ? sweep(now) : 0);
  const rows = ROUTES.filter(row => row.method !== "POST");
  expect(rows.length).toBeGreaterThan(100);
  // Each row's own sample, then the addresses that reach deeper into the pages that used to act: a project named,
  // a search typed, the old "check now" query strings, a task's chat.
  const project = encodeURIComponent(world.repo);
  const deeper = [`/settings/pull-requests?repo=${project}`, `/settings/knowledge?repo=${project}&q=refunds`, `/settings/tools?repo=${project}`,
    `/settings/project?repo=${project}`, "/control?provider=openrouter&refresh-models=1", "/control?check-connection=1", "/settings?check-connection=claude",
    "/settings/updates?check=now", "/chat?task=one", "/chat/mate/status?task=one", "/chat/task-status?task=one", "/?scope=all", "/?task=one", "/t/one"];
  const targets = [...rows.flatMap(row => (row.method === "GET,HEAD" ? ["GET", "HEAD"] : ["GET"]).map(method => ({ method, path: row.sample, id: row.id }))),
    ...deeper.map(path => ({ method: "GET", path, id: "deeper" }))];
  const found: string[] = [];
  const answered = new Map<string, number>();
  for (const { method, path, id } of targets) {
    for (const who of [{ cookie }, {}]) {
      const before = world.snapshot(), files = world.files();
      effects.list.length = 0; effects.on = true;
      const answer = await world.send(path, method, who);
      // Anything a page set off in the background has a moment to land.
      await new Promise(done => setTimeout(done, 20));
      effects.on = false;
      if ("cookie" in who && method === "GET") answered.set(path, answer.status);
      const writes = world.changed(before, world.snapshot());
      const touched = world.changed(files, world.files());
      const label = `${method} ${path} (${id}${"cookie" in who ? "" : ", signed out"}) ${answer.status}`;
      if (writes.length > 0) found.push(`${label}: writes ${writes.join(", ")}`);
      if (touched.length > 0) found.push(`${label}: files ${touched.join(", ")}`);
      // Kept on GET (the plan, "Kept on GET"): Settings → Knowledge's search reads the project with the hardened git
      // only: its config inspected, then git with no network, no attributes, hooks or fsmonitor (and, once per process,
      // whether git has --no-lazy-fetch: teardown-git.ts lazyFetchSupported).
      // On macOS the /usr/bin/git shim is unwrapped to its developer-dir git (teardown-git.ts resolveGitExecutable): git
      // runs by its real path, after one `xcode-select -p` per process.
      const git = String.raw`(?:git|\/\S+\/git)`;
      const kept = (one: string) => path.startsWith("/settings/knowledge?") && (new RegExp(String.raw`^spawn spawnSync ${git} (config --file \S+ --no-includes|--no-optional-locks config --list|--no-lazy-fetch version$)`).test(one)
        || one === "spawn spawnSync /usr/bin/xcode-select -p"
        // The hardened git's own checks of the checkout (config includes, links in .git), in the engine binary
        // (teardown-git.ts engine git-check): they read files only.
        || new RegExp(String.raw`^spawn spawnSync \S+\/toolroll-engine git-check (config-include --file|pinned --common|lfs-config --checkout|nested --path) `).test(one)
        || new RegExp(String.raw`^spawn spawnSync ${git} .*(--no-lazy-fetch )?--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904 -c protocol\.allow=never `).test(one));
      // Kept on GET too (the plan, "Kept on GET"): Projects browse and the GitHub page read the person's folders in a
      // child process of this same Node (folder-look.ts), its script fixed and its request the one argument.
      // The repository picker (Add project's Browse…) reads them the same way, and so does the engine API's Projects read
      // (the picker's own look, for the repositories an approver could add).
      const looked = (one: string) => (/^\/projects\/(browse|github|pick)(\?|$)/.test(path) || /^\/engine\/projects(\?|$)/.test(path)) && one.startsWith(`spawn spawn ${process.execPath} -e "use strict";`);
      const acted = effects.list.filter(one => !kept(one) && !looked(one));
      if (acted.length > 0) found.push(`${label}: ${[...new Set(acted)].join("; ")}`);
    }
  }
  expect(found).toEqual([]);
  // The pages that used to act really rendered (no redirect or refusal hid their handler).
  const rendered = ["/lead/status", "/", "/chat", "/settings", "/settings/lead", "/settings/models", "/settings/integrations", "/settings/updates",
    "/settings/storage", "/settings/skills", "/settings/learning", "/control", "/control/connection", "/projects/github", "/push/key", "/mode", "/t/one",
    ...deeper];
  expect(Object.fromEntries(rendered.map(path => [path, answered.get(path)]))).toEqual(Object.fromEntries(rendered.map(path => [path, 200])));
  // The search really ran (through the hardened git) and found the committed file.
  expect((await world.send(`/settings/knowledge?repo=${project}&q=refunds`, "GET", { cookie })).body).toContain("README.md");
  expect(world.store.getChatConfig()).toBeNull();
  expect(world.openModes()).toBe(1);
  expect(world.pauseOpen()).toBe(true);
  expect(world.notifications()).toBe(notified);
});

test("a probe of a real open stream (GET /live/ping, fluid pages 1b) only reads: no writes beyond bookkeeping, no process, no network", async () => {
  const { cookie } = await world.signIn();
  // The page's frames stream, held open; its hello names it.
  const opened = await new Promise<{ conn: string; close: () => void }>((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port: world.port, path: "/live?room=workspace", method: "GET",
      headers: { host: `127.0.0.1:${world.port}`, cookie, accept: "text/event-stream", "x-toolroll-live": "1" } }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        text += chunk;
        const conn = /event: hello\ndata: (\{[^\n]*\})/.exec(text)?.[1];
        if (conn !== undefined && text.includes("event: synced")) resolve({ conn: (JSON.parse(conn) as { conn: string }).conn, close: () => request.destroy() });
      });
    });
    request.on("error", reject); request.end();
  });
  await new Promise(done => setTimeout(done, 50));
  const before = world.snapshot(), files = world.files();
  effects.list.length = 0; effects.on = true;
  const answer = await world.send(`/live/ping?conn=${opened.conn}&n=1`, "GET", { cookie });
  await new Promise(done => setTimeout(done, 20));
  effects.on = false;
  opened.close();
  expect(answer.status).toBe(204);
  expect(world.changed(before, world.snapshot())).toEqual([]);
  expect(world.changed(files, world.files())).toEqual([]);
  expect(effects.list).toEqual([]);
});
});
