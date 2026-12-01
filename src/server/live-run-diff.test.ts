/**
 * Track P3a: Live worktree hunk diff (`GET /agents/live/run/<id>/diff`), Fleet PeekSummary fields (`now`,
 * `subagentCount`, `changedFiles`) on `GET /agents/live`, and `terminal-remote` bearer auth on `GET /agents/live`,
 * `GET /agents/live/run/<id>/diff`, and SSE `GET /live?room=agents-live`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { attemptKeyOf } from "../agent-board.js";
import { mintApiToken } from "../api-tokens.js";
import { acquire } from "../claim.js";
import { storeEvidence } from "../evidence.js";
import { liveDir, openLiveLog } from "../live.js";
import { register } from "../runner.js";
import { addApprover, propose } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { presented, T0 } from "../../test/serve-kit.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const SEALED_PATCH = [
  "diff --git a/src/sealed.ts b/src/sealed.ts",
  "index 1111111..2222222 100644",
  "--- a/src/sealed.ts",
  "+++ b/src/sealed.ts",
  "@@ -1,2 +1,2 @@",
  "-export const v = 1;",
  "+export const v = 2;",
  "",
].join("\n");

let store: Store;
let server: Server;
let base: string;
let port: number;
let root: string;
let evidenceRoot: string;
let repoA: string;
let repoB: string;
let worktreeA: string;
let liveRun: number;
let hiddenRun: number;
let sealedRun: number;
let alexCookie: string;
let alexReadToken: string;
let robinReadToken: string;
let workspaceId: string;
let recoveryGen: string;
let nowMs = Date.now();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function remoteGet(path: string, token: string, extra: string[] = []): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: [
        "Host", `127.0.0.1:${port}`,
        "Authorization", `Bearer ${token}`,
        "x-toolroll-client", "terminal-remote",
        "x-toolroll-workspace", workspaceId,
        "x-toolroll-recovery", recoveryGen,
        ...extra,
      ],
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", c => chunks.push(Buffer.from(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function login(name: string, token: string): Promise<string> {
  const response = await fetch(`${base}/login`, {
    method: "POST",
    body: new URLSearchParams({ name, token }),
    redirect: "manual",
  });
  expect(response.status).toBe(303);
  return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
}

function startBuildRun(id: string, repo: string, worktree: string, sealed = false): number {
  store.createTask({ id, title: `Work ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  if (sealed) {
    propose(store, { taskId: id, goal: `Goal ${id}`, now: T0 });
    if (!store.sealScopeApproval(id, "alex", T0)) throw new Error("seal failed");
  }
  const taken = acquire(store, ref, "builder-1", { token: "tok-builder-1", now: new Date(nowMs), ttlMs: 3_600_000 });
  if (!taken.ok) throw new Error(`claim failed: ${taken.reason}`);
  return store.startRun({
    taskRef: ref,
    leaseId: taken.claim.leaseId,
    runner: "builder-1",
    branch: `b-${id}`,
    worktree,
    now: new Date(nowMs),
    ...presented(store, ref, "builder"),
  });
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-live-diff-")));
  evidenceRoot = join(root, "evidence");
  mkdirSync(evidenceRoot, { mode: 0o700 });
  mkdirSync(liveDir(evidenceRoot), { mode: 0o700 });
  repoA = join(root, "repo-a");
  repoB = join(root, "repo-b");
  worktreeA = join(root, "wt-a");
  for (const dir of [repoA, repoB]) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
  }

  // Seed an initial commit in repoA, then create worktreeA as a real git worktree of repoA.
  mkdirSync(join(repoA, "src"));
  writeFileSync(join(repoA, "src/app.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n");
  git(repoA, "add", "src/app.ts");
  git(repoA, "commit", "-qm", "initial");
  git(repoA, "worktree", "add", "-q", "-b", "b-t-live-wt", worktreeA);

  // Tracked modification (with an AWS secret that MUST be redacted in diff hunks)
  writeFileSync(
    join(worktreeA, "src/app.ts"),
    [
      "export const a = 1;",
      "export const b = 20;",
      "export const c = 3;",
      "export const d = 4;",
      "export const leak = 'AKIAIOSFODNN7EXAMPLE';",
      "",
    ].join("\n"),
  );
  // Untracked text file
  writeFileSync(join(worktreeA, "src/new-helper.ts"), "export function helper() {\n  return 42;\n}\n");
  // Untracked binary file (NUL byte -> skipped from diff preview)
  writeFileSync(join(worktreeA, "src/blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));

  store = openStore(":memory:");
  for (const phase of ["plan", "build", "review"]) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  const robin = addApprover(store, "robin", T0, { name: "alex", token: alex.token });
  if (!robin.ok) throw new Error("robin");
  expect(store.setAccountProjects("robin", [repoB], "alex", T0)).toEqual({ ok: true });

  const alexMinted = mintApiToken();
  store.createApiToken({
    id: alexMinted.id,
    account: "alex",
    name: "remote-alex",
    secretHash: alexMinted.hash,
    access: "read",
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    by: "alex",
  }, new Date(nowMs));
  alexReadToken = alexMinted.token;

  const robinMinted = mintApiToken();
  store.createApiToken({
    id: robinMinted.id,
    account: "robin",
    name: "remote-robin",
    secretHash: robinMinted.hash,
    access: "read",
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    by: "alex",
  }, new Date(nowMs));
  robinReadToken = robinMinted.token;

  const identity = store.workspaceIdentity();
  workspaceId = identity.id;
  recoveryGen = identity.recoveryGeneration;

  register(store, { name: "builder-1", host: "here", capacity: 6, repos: [repoA, repoB], now: new Date(nowMs), newToken: () => "tok-builder-1" });

  liveRun = startBuildRun("t-live-wt", repoA, worktreeA);
  const liveRef = store.lookupRef("t-live-wt")!.id;
  store.handle.prepare(
    "INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, said_note, diff_files) VALUES (?, ?, ?, 'busy', ?, ?, ?, ?)",
  ).run(liveRef, liveRun, attemptKeyOf(store, liveRun)!, new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), "Refactoring worktree diff helper", 2);
  const log = openLiveLog(evidenceRoot, liveRun, { base: worktreeA, commands: false })!;
  log.observe({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      content: [
        { type: "tool_use", id: "sub-1", name: "Task", input: { description: "Run tests" } },
        { type: "tool_use", id: "sub-2", name: "Task", input: { description: "Scan files" } },
      ],
    },
  });
  log.observe({
    type: "assistant",
    parent_tool_use_id: "sub-1",
    message: { content: [{ type: "text", text: "Subagent checking unit tests" }] },
  });
  log.observe({
    type: "assistant",
    parent_tool_use_id: "sub-2",
    message: { content: [{ type: "text", text: "Second subagent scanning files" }] },
  });
  log.close();

  hiddenRun = startBuildRun("t-repo-b", repoB, repoB);
  sealedRun = startBuildRun("t-sealed", repoA, repoA, true);
  store.finishRun(sealedRun, { outcome: "built", committed: true, now: new Date(nowMs) } as never);
  store.setTaskState("t-sealed", "done", T0);
  storeEvidence(store, evidenceRoot, sealedRun, "terminal-diff", "diff.patch", Buffer.from(SEALED_PATCH), "git diff (exit 0)", T0, { captureStatus: "ok" });

  server = createDecisionServer({
    store,
    evidenceRoot,
    repos: [repoA, repoB],
    localRunner: "builder-1",
    clock: () => new Date(nowMs),
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  port = address.port;
  base = `http://127.0.0.1:${port}`;
  alexCookie = await login("alex", alex.token);
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("GET /agents/live/run/<id>/diff", () => {
  test("returns live worktree diff (tracked + untracked text, skipping binary, redacting secrets) and supports file & context queries", async () => {
    const res = await fetch(`${base}/agents/live/run/${liveRun}/diff`, { headers: { cookie: alexCookie } });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      version: number;
      live: boolean;
      run: number;
      files: { file: number; path: string; additions: number; deletions: number; binary: boolean; hunks: number }[];
      totals: { files: number; additions: number; deletions: number; binary: number; filesTruncated: boolean };
    };
    expect(body.version).toBe(1);
    expect(body.live).toBe(true);
    expect(body.run).toBe(liveRun);
    const paths = body.files.map(f => f.path);
    expect(paths).toContain("src/app.ts");
    expect(paths).toContain("src/new-helper.ts");
    expect(paths).not.toContain("src/blob.bin");
    expect(body.totals.files).toBe(2);
    expect(body.totals.additions).toBeGreaterThan(0);

    // File hunk view redacts AWS secret
    const appFile = body.files.find(f => f.path === "src/app.ts")!;
    const hunkRes = await fetch(`${base}/agents/live/run/${liveRun}/diff?file=${appFile.file}`, { headers: { cookie: alexCookie } });
    expect(hunkRes.status).toBe(200);
    const hunkBody = await hunkRes.json() as { live: boolean; file: { path: string; hunks: { lines: { text: string }[] }[] } };
    expect(hunkBody.live).toBe(true);
    expect(hunkBody.file.path).toBe("src/app.ts");
    const joinedHunks = hunkBody.file.hunks.flatMap(h => h.lines.map(l => l.text)).join("\n");
    expect(joinedHunks).toContain("export const b = 20;");
    expect(joinedHunks).not.toContain("AKIAIOSFODNN7EXAMPLE");

    // Context lines from live worktree
    const ctxRes = await fetch(`${base}/agents/live/run/${liveRun}/diff?file=${appFile.file}&from=1&count=3`, { headers: { cookie: alexCookie } });
    expect(ctxRes.status).toBe(200);
    const ctxBody = await ctxRes.json() as { live: boolean; from: number; lines: { newLine: number; text: string }[]; problem: string | null };
    expect(ctxBody.live).toBe(true);
    expect(ctxBody.from).toBe(1);
    expect(ctxBody.problem).toBeNull();
    expect(ctxBody.lines[0]!.text).toContain("export const a = 1;");
  });

  test("caches live git diff for ~3s per run and refreshes after TTL expires", async () => {
    writeFileSync(join(worktreeA, "src/cached-check.ts"), "export const cached = 1;\n");
    // Within 3s TTL -> still sees cached snapshot (2 files)
    const cachedRes = await fetch(`${base}/agents/live/run/${liveRun}/diff`, { headers: { cookie: alexCookie } });
    expect(cachedRes.status).toBe(200);
    const cachedBody = await cachedRes.json() as { files: { path: string }[] };
    expect(cachedBody.files.map(f => f.path)).not.toContain("src/cached-check.ts");

    // Advance clock past 3s TTL -> picks up the new file
    nowMs += 4_000;
    const freshRes = await fetch(`${base}/agents/live/run/${liveRun}/diff`, { headers: { cookie: alexCookie } });
    expect(freshRes.status).toBe(200);
    const freshBody = await freshRes.json() as { files: { path: string }[] };
    expect(freshBody.files.map(f => f.path)).toContain("src/cached-check.ts");
    rmSync(join(worktreeA, "src/cached-check.ts"));
    nowMs += 4_000;
  });

  test("falls back to sealed diff with live: false for finished runs", async () => {
    const res = await fetch(`${base}/agents/live/run/${sealedRun}/diff`, { headers: { cookie: alexCookie } });
    expect(res.status).toBe(200);
    const body = await res.json() as { live: boolean; run: number; files: { path: string }[] };
    expect(body.live).toBe(false);
    expect(body.run).toBe(sealedRun);
    expect(body.files.map(f => f.path)).toEqual(["src/sealed.ts"]);

    const fileRes = await fetch(`${base}/agents/live/run/${sealedRun}/diff?file=0`, { headers: { cookie: alexCookie } });
    expect(fileRes.status).toBe(200);
    expect(await fileRes.json()).toMatchObject({ live: false, file: { path: "src/sealed.ts" } });
  });

  test("admits terminal-remote bearer tokens with project scoping and refuses non-remote bearer tokens", async () => {
    // Plain bearer without terminal-remote headers is refused
    const plain = await fetch(`${base}/agents/live/run/${liveRun}/diff`, {
      headers: { authorization: `Bearer ${alexReadToken}` },
    });
    expect(plain.status).toBe(403);

    // Admitted terminal-remote bearer in scope -> 200
    const allowed = await remoteGet(`/agents/live/run/${liveRun}/diff`, alexReadToken, ["Accept", "application/json"]);
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body)).toMatchObject({ live: true, run: liveRun });

    // Admitted terminal-remote bearer out of scope (robin only sees repoB) -> 404
    const outOfScope = await remoteGet(`/agents/live/run/${liveRun}/diff`, robinReadToken, ["Accept", "application/json"]);
    expect(outOfScope.status).toBe(404);
  });
});

describe("Fleet PeekSummary + Bearer Auth on GET /agents/live and SSE room=agents-live", () => {
  test("GET /agents/live returns now, subagentCount, changedFiles and works with terminal-remote bearer", async () => {
    const res = await remoteGet("/agents/live", alexReadToken, ["Accept", "application/json"]);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      tiles: { kind: string; id: number; runId?: number; taskId?: string; now?: string | null; subagentCount?: number; changedFiles?: number }[];
    };
    const liveTile = body.tiles.find(t => (t.kind === "run" && t.id === liveRun) || t.runId === liveRun);
    expect(liveTile).toBeDefined();
    expect(liveTile!.now).toBe("Refactoring worktree diff helper");
    expect(liveTile!.subagentCount).toBe(2);
    expect(liveTile!.changedFiles).toBe(2);

    // Robin (scoped to repoB only) sees hiddenRun and NOT liveRun
    const robinRes = await remoteGet("/agents/live", robinReadToken, ["Accept", "application/json"]);
    expect(robinRes.status).toBe(200);
    const robinBody = JSON.parse(robinRes.body) as { tiles: { kind: string; id: number; runId?: number }[] };
    expect(robinBody.tiles.some(t => (t.kind === "run" && t.id === hiddenRun) || t.runId === hiddenRun)).toBe(true);
    expect(robinBody.tiles.some(t => (t.kind === "run" && t.id === liveRun) || t.runId === liveRun)).toBe(false);
  });

  test("GET /live?room=agents-live admits terminal-remote bearer tokens and streams an initial frame", async () => {
    const firstChunk = await new Promise<{ status: number; contentType: string; chunk: string }>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/live?room=agents-live",
        method: "GET",
        headers: [
          "Host", `127.0.0.1:${port}`,
          "Authorization", `Bearer ${alexReadToken}`,
          "x-toolroll-client", "terminal-remote",
          "x-toolroll-workspace", workspaceId,
          "x-toolroll-recovery", recoveryGen,
          "Accept", "text/event-stream",
        ],
      }, res => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        res.once("data", buf => {
          req.destroy();
          resolve({ status, contentType, chunk: Buffer.from(buf).toString("utf8") });
        });
      });
      req.on("error", err => {
        if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
      });
      req.end();
    });
    expect(firstChunk.status).toBe(200);
    expect(firstChunk.contentType).toContain("text/event-stream");
    expect(firstChunk.chunk.length).toBeGreaterThan(0);
  });
});
