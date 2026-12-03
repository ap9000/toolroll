import { execFileSync } from "node:child_process";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createDemoSandbox } from "../demo.js";
import type { CustodyIO, ProcessWitness, ProcRow, SignalResult } from "../agent-thread/custody.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { launchOf } from "../acp-attest.js";
import { register } from "../runner.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const T0 = new Date("2026-10-27T12:00:00.000Z");

class FakeCustody implements CustodyIO {
  readonly platform: NodeJS.Platform = "darwin";
  readonly self = 1;
  readonly identityBound = false;
  readonly rows = new Map<number, ProcRow>();
  add(pid: number, pgid = pid, start = "s1764028800"): void {
    this.rows.set(pid, { pid, ppid: 1, pgid, uid: 501, start, zombie: false });
  }
  table(): ProcRow[] {
    return [...this.rows.values()];
  }
  namespaceOf(): string | null {
    return null;
  }
  holdersOf(): number[] {
    return [];
  }
  bootId(): string | null {
    return null;
  }
  readonly sleep = async (): Promise<void> => {};
  signal(targets: readonly ProcessWitness[]): Map<number, SignalResult> {
    const result = new Map<number, SignalResult>();
    for (const t of targets) {
      const row = this.rows.get(t.pid);
      if (!row) result.set(t.pid, "gone");
      else if (row.start !== t.start) result.set(t.pid, "changed");
      else { this.rows.delete(t.pid); result.set(t.pid, "sent"); }
    }
    return result;
  }
}

type TestWorld = {
  root: string;
  repo: string;
  store: Store;
  server: Server;
  origin: string;
  port: number;
  token: string;
  cookie: string;
  csrf: string;
  custody: FakeCustody;
  send: (path: string, method: string, headers?: Record<string, string>, body?: string) => Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>;
  post: (path: string, form: Record<string, string>, extraHeaders?: Record<string, string>) => Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>;
  close: () => Promise<void>;
};

async function openDirectChatWorld(): Promise<TestWorld> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dc-http-")));
  const repo = join(root, "payments-api");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ENV });
  writeFileSync(join(repo, "README.md"), "# Payments\n");
  execFileSync("git", ["-C", repo, "add", "README.md"], { env: GIT_ENV });
  execFileSync("git", ["-C", repo, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { env: GIT_ENV });

  const configDir = join(root, "config");
  mkdirSync(configDir);
  const store = openStore(join(configDir, "state.db"));
  const op = addApprover(store, "alex", T0);
  if (!op.ok) throw new Error("addApprover failed");
  declareNewInstallSolo(store, "alex", T0);

  const custody = new FakeCustody();
  let nextPid = 8100;
  const server = createDecisionServer({
    store,
    evidenceRoot: join(root, "evidence"),
    repo,
    admittedRepos: () => [repo],
    configDir,
    directChatSeams: {
      stateRoot: join(root, "dc-state"),
      custody,
      bootId: () => "boot-http",
      locateBinary: () => "/fake/claude",
      testOnlyInProcessLaunch: true,
      spawnTurn: input => {
        mkdirSync(dirname(input.logPath), { recursive: true });
        writeFileSync(
          input.logPath,
          `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Working on it." }] } })}\n`,
          { mode: 0o600 },
        );
        const pid = nextPid++;
        custody.add(pid, pid, `start-${pid}`);
        return { pid, pgid: pid, startIdentity: `start-${pid}` };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  const send = (
    path: string,
    method: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, connection: "close", ...headers } },
        res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  const login = await send(
    "/login",
    "POST",
    { "content-type": "application/x-www-form-urlencoded" },
    new URLSearchParams({ name: "alex", token: op.token }).toString(),
  );
  if (login.status !== 303) throw new Error(`login failed: ${login.status}`);
  const cookie = login.headers["set-cookie"]!.map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const projectsPage = await send("/projects", "GET", { cookie });
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(projectsPage.body)![1]!;

  const post = (path: string, form: Record<string, string>, extraHeaders: Record<string, string> = {}) =>
    send(
      path,
      "POST",
      {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        ...extraHeaders,
      },
      new URLSearchParams({ csrf, ...form }).toString(),
    );

  return {
    root,
    repo,
    store,
    server,
    origin,
    port,
    token: op.token,
    cookie,
    csrf,
    custody,
    send,
    post,
    async close() {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("Direct Chat HTTP + SSE routes", () => {
  const worlds: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    while (worlds.length > 0) await worlds.pop()!.close();
  });

  test("Gemini models use the admitted project's repo and re-read its local services policy", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);
    register(world.store, { name: "test-runner", host: hostname(), capacity: 1, repos: [world.repo], now: T0, newToken: () => "test-token" });
    const launch = launchOf(realpathSync("/bin/sh"), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    world.store.recordAcpAttestation({ provider: "antigravity", runner: "test-runner", launch, agent: { name: "Test", version: "1" }, cliVersion: "1", models: ["gemini-4-preview"], checks: ["test"], recordedBy: "alex" }, T0);
    const started = await world.post("/engine/direct-chats", { project: "payments-api", provider: "claude", prompt: "Summarize README", request: "f".repeat(32) });
    expect(started.status).toBe(200);
    const id = (JSON.parse(started.body) as { threadId: string }).threadId;
    for (const loopback of ["proxy-only", "any"] as const) {
      world.store.setProjectNetwork(world.repo, { mode: "allowlist", hosts: [], loopback }, "alex", T0);
      const allowed = loopback === "any" || process.platform !== "darwin";
      for (const project of ["payments-api", world.repo]) {
        const res = await world.send(`/engine/direct-chats?project=${encodeURIComponent(project)}`, "GET", { cookie: world.cookie });
        expect(res.status).toBe(200);
        const models = (JSON.parse(res.body) as { models: Array<{ provider: string; id: string }> }).models.filter(m => m.provider === "gemini");
        expect(models.some(m => m.id === "gemini-4-preview")).toBe(allowed);
        const inventory = await world.send(`/engine/agents?project=${encodeURIComponent(project)}`, "GET", { cookie: world.cookie });
        expect(inventory.status).toBe(200);
      }
      for (const page of [`/direct-chats?project=payments-api`, `/direct-chats/${id}`]) {
        const res = await world.send(page, "GET", { cookie: world.cookie });
        expect(res.status).toBe(200);
        expect(res.body.includes('"id":"gemini-4-preview"')).toBe(allowed);
      }
    }
    // No project means no policy refusal: the start will decide using the actual repo.
    const unknown = await world.send("/engine/direct-chats", "GET", { cookie: world.cookie });
    expect(unknown.body).toContain('"id":"gemini-4-preview"');
  });

  test("enforces loopback-only (refuses forwarded proxy headers), bearer refusal, unadmitted repo, and team-mode refusal", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);

    // 1. Proxied / forwarded header is refused even with a valid owner cookie.
    const proxiedList = await world.send("/engine/direct-chats", "GET", {
      cookie: world.cookie,
      "x-forwarded-for": "100.64.0.1",
    });
    expect(proxiedList.status).toBe(403);
    expect(JSON.parse(proxiedList.body)).toMatchObject({ available: false });

    const proxiedStart = await world.post(
      "/engine/direct-chats",
      { project: world.repo, prompt: "hi", provider: "claude", request: "a".repeat(32) },
      { "x-forwarded-for": "100.64.0.1" },
    );
    expect(proxiedStart.status).toBe(403);
    expect(JSON.parse(proxiedStart.body)).toMatchObject({ ok: false });

    // 2. Bearer token is refused (cookie-only route rejects bearer auth and never admits it).
    const bearerList = await world.send("/engine/direct-chats", "GET", {
      authorization: "Bearer tr_fake_token",
    });
    expect(bearerList.status).not.toBe(200);
    expect([303, 401, 403]).toContain(bearerList.status);

    // 3. Unadmitted repository path is refused with 404.
    const badRepo = await world.post("/engine/direct-chats", {
      project: "/tmp/not-an-admitted-repo",
      prompt: "hi",
      provider: "claude",
      request: "b".repeat(32),
    });
    expect(badRepo.status).toBe(404);
    expect(JSON.parse(badRepo.body)).toMatchObject({ ok: false });

    // 4. Adding a second approver switches install to team mode -> Direct Chat refuses.
    const second = addApprover(world.store, "jordan", T0, { name: "alex", token: world.token });
    expect(second.ok).toBe(true);
    const teamList = await world.send("/engine/direct-chats", "GET", { cookie: world.cookie });
    expect(teamList.status).toBe(403);
    expect(JSON.parse(teamList.body)).toMatchObject({ available: false });
    const teamStart = await world.post("/engine/direct-chats", {
      project: world.repo,
      prompt: "hi",
      provider: "claude",
      request: "c".repeat(32),
    });
    expect(teamStart.status).toBe(403);
    expect(JSON.parse(teamStart.body)).toMatchObject({ ok: false });
  });

  test("a failed read of its copy is said, through the engine read and on the page, never as no changes (everyday-9 E4)", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);
    const startedRes = await world.post("/engine/direct-chats", { project: "payments-api", prompt: "Add divide", provider: "claude", model: "claude-sonnet-4-6", request: "d".repeat(32) });
    const started = JSON.parse(startedRes.body) as { ok: true; threadId: string };
    const saved = (diff: object) => world.store.handle.prepare("UPDATE direct_chat_thread SET diff_cache_json = ? WHERE id = ?").run(JSON.stringify(diff), started.threadId);
    const read = async () => (JSON.parse((await world.send(`/engine/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie })).body) as { diff: Record<string, unknown> }).diff;
    const page = async () => (await world.send(`/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie })).body;
    // Kept from an earlier read, the last one failed: both say so.
    saved({ changedFiles: ["math.js"], diffText: "+divide\n", dirty: true, unread: true });
    expect(await read()).toEqual({ changedFiles: ["math.js"], diffText: "+divide\n", dirty: true, unread: true });
    expect(await page()).toContain("data-direct-chat-diff-unread");
    // A first read that failed: nothing to show, and never "No changes".
    saved({ changedFiles: [], diffText: "", dirty: false, unread: true });
    expect(await read()).toMatchObject({ changedFiles: [], unread: true });
    expect(await page()).toContain("data-direct-chat-diff-unread");
    expect(await page()).not.toContain("No changes in its copy of the project.");
    // A read that worked: no mark at all.
    saved({ changedFiles: [], diffText: "", dirty: false });
    expect(await read()).toEqual({ changedFiles: [], diffText: "", dirty: false });
    expect(await page()).toContain("No changes in its copy of the project.");
  });

  test("the pages (everyday-8 #6): the same chats as a browser reads them, with the same admission", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);
    expect((await world.send("/direct-chats", "GET", { cookie: world.cookie })).body).toContain("No Direct Chats yet");
    const startedRes = await world.post("/engine/direct-chats", { project: "payments-api", prompt: "Summarize <README>", provider: "claude", model: "claude-sonnet-4-6", request: "e".repeat(32) });
    const started = JSON.parse(startedRes.body) as { ok: true; threadId: string };
    const list = await world.send("/direct-chats", "GET", { cookie: world.cookie });
    expect(list.status).toBe(200);
    expect(list.body).toContain(`href="/direct-chats/${started.threadId}"`);
    const detail = await world.send(`/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie });
    expect(detail.status).toBe(200);
    // The person's own words, escaped; the changes section says what it shows.
    expect(detail.body).toContain("Summarize &lt;README&gt;");
    expect(detail.body).toContain("Changes");
    // The same refusals as the API: forwarded, unknown, bearer, team.
    expect((await world.send(`/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie, "x-forwarded-for": "100.64.0.1" })).status).toBe(403);
    expect((await world.send(`/direct-chats/${"f".repeat(32)}`, "GET", { cookie: world.cookie })).status).toBe(404);
    expect((await world.send("/direct-chats", "GET", { authorization: "Bearer tr_fake_token" })).status).not.toBe(200);
    expect((await world.post(`/direct-chats/${started.threadId}/ship`, { mode: "ship", termsDigest: "0".repeat(32) }, { "x-forwarded-for": "100.64.0.1" })).status).toBe(403);
    // Reply from the page (everyday 9 B4): the app's own send, with its admission; once stopped, a reply is a new turn.
    expect((await world.post(`/direct-chats/${started.threadId}/reply`, { prompt: "Now list the modules", request: "a".repeat(32) }, { "x-forwarded-for": "100.64.0.1" })).status).toBe(403);
    expect((await world.post(`/direct-chats/${"f".repeat(32)}/reply`, { prompt: "Now list the modules", request: "a".repeat(32) })).status).toBe(404);
    await world.post(`/engine/direct-chats/${started.threadId}/stop`, {});
    expect((await world.post(`/direct-chats/${started.threadId}/reply`, { prompt: "  ", request: "a".repeat(32) })).status).toBe(400);
    const replied = await world.post(`/direct-chats/${started.threadId}/reply`, { prompt: "Now list the modules", request: "a".repeat(32) });
    expect(replied.status).toBe(303);
    expect(world.store.handle.prepare("SELECT count(*) AS n FROM direct_chat_turn WHERE thread_id = ?").get(started.threadId)?.["n"]).toBe(2);
    // Imported history (round 1, finding 6): read only, no reply box, and a posted reply is still refused.
    const legacy = "b".repeat(32);
    world.store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, local_generation, account_generation, create_request_id, title, repo, clone_path, git_dir, config_sha256,
      diff_cache_json, is_legacy, branch, base_sha, provider, model_id, provider_session_id, main_dirty_files, archived_at, created_at, updated_at)
      SELECT ?, owner, NULL, account_generation, NULL, 'Old chat', repo, '', NULL, NULL, NULL, 1, 'imported/bbbbbbbb', '', provider, model_id, NULL, NULL, NULL, created_at, updated_at
      FROM direct_chat_thread WHERE id = ?`).run(legacy, started.threadId);
    const old = await world.send(`/direct-chats/${legacy}`, "GET", { cookie: world.cookie });
    expect(old.status).toBe(200);
    expect(old.body).toContain("data-direct-chat-read-only");
    expect(old.body).not.toContain(`action="/direct-chats/${legacy}/reply"`);
    expect((await world.post(`/direct-chats/${legacy}/reply`, { prompt: "Go on", request: "c".repeat(32) })).status).toBe(409);
    // A Ship review or a Ship read again by a GET (a reload, Back): back to the chat page, never their git work or yes.
    const review = await world.send(`/direct-chats/${started.threadId}/ship-review`, "GET", { cookie: world.cookie });
    expect([review.status, review.headers.location]).toEqual([303, `/direct-chats/${started.threadId}?review=again`]);
    const shipAgain = await world.send(`/direct-chats/${started.threadId}/ship`, "GET", { cookie: world.cookie });
    expect([shipAgain.status, shipAgain.headers.location]).toEqual([303, `/direct-chats/${started.threadId}`]);
    expect((await world.send(`/direct-chats/${started.threadId}/ship-review`, "GET", { cookie: world.cookie, "x-forwarded-for": "100.64.0.1" })).status).toBe(403);
    expect(world.store.handle.prepare("SELECT count(*) AS n FROM direct_chat_ship").get()?.["n"]).toBe(0);
    // A saved branch shows the exact merge of its saved commit, in the recorded folder (quoted).
    const sha = "c".repeat(40);
    const repo = String(world.store.handle.prepare("SELECT repo FROM direct_chat_thread WHERE id = ?").get(started.threadId)?.["repo"]);
    world.store.handle.prepare(`INSERT INTO direct_chat_ship (id, thread_id, seq, repo, mode, base_sha, candidate_sha, branch, terms_json, approved_by, approved_generation, local_generation, proof, state,
      task_id, scope_digest, pr_url, merge_token, merge_reserved_at, detail, created_at, state_at) VALUES (?, ?, 1, ?, 'keep-branch', ?, ?, 'toolroll/chat-1', '{}', 'alex', 1, NULL, 'solo-session', 'kept',
      NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`).run("d".repeat(32), started.threadId, repo, "a".repeat(40), sha, T0.toISOString(), T0.toISOString());
    const saved = await world.send(`/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie });
    expect(saved.body).toMatch(new RegExp(`To bring it in: <code class="k-mono" data-direct-chat-merge(?:="")?>git -C (?:'|&#x27;|&#39;)${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:'|&#x27;|&#39;) merge --ff-only ${sha}</code>`));
    expect(addApprover(world.store, "jordan", T0, { name: "alex", token: world.token }).ok).toBe(true);
    expect((await world.send("/direct-chats", "GET", { cookie: world.cookie })).status).toBe(403);
  });

  test("refuses demo mode", async () => {
    const made = createDemoSandbox(new Date());
    const server = createDecisionServer({
      store: made.store,
      evidenceRoot: made.evidenceRoot,
      clock: () => new Date(),
      repos: made.seed.repos,
      demoLead: made.lead,
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    worlds.push({
      close: async () => {
        made.lead.stop();
        await new Promise<void>(resolve => server.close(() => resolve()));
        made.store.close();
        rmSync(made.sandbox, { recursive: true, force: true });
      },
    });

    const link = server.mintSignInLink(made.seed.login.name)!;
    const signed = await fetch(base + link, { redirect: "manual" });
    const cookie = signed.headers.getSetCookie().map(one => one.split(";")[0]).join("; ");
    const res = await fetch(`${base}/engine/direct-chats`, { headers: { cookie } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ available: false });
  });

  test("end-to-end loopback lifecycle: start, list, detail, SSE room, stop, switch model, follow-up, delete", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);

    // Start a new chat thread.
    const startedRes = await world.post("/engine/direct-chats", {
      project: "payments-api",
      prompt: "Summarize README",
      provider: "claude",
      model: "claude-sonnet-4-6",
      request: "d".repeat(32),
    });
    expect(startedRes.status).toBe(200);
    const started = JSON.parse(startedRes.body) as { ok: true; threadId: string; turnId: string; room: string };
    expect(started.ok).toBe(true);
    expect(started.room).toBe(`direct-chat:${started.threadId}`);

    // List threads returns the created thread with plain-English posture.
    const listRes = await world.send("/engine/direct-chats", "GET", { cookie: world.cookie });
    expect(listRes.status).toBe(200);
    const list = JSON.parse(listRes.body) as { available: boolean; models: Array<{ provider: string }>; threads: Array<{ id: string; providerLabel: string; pickerProvider: string; posture: { summary: string } }> };
    expect(list.available).toBe(true);
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.id).toBe(started.threadId);
    expect(list.threads[0]?.posture.summary).toBe("Runs commands without asking");
    // The server names the agent and the picker entry it sits under; one Gemini, nothing listed under antigravity.
    expect([list.threads[0]?.providerLabel, list.threads[0]?.pickerProvider]).toEqual(["Claude", "claude"]);
    expect(list.models.some(m => m.provider === "gemini")).toBe(true);
    expect(list.models.filter(m => m.provider === "antigravity")).toEqual([]);

    // Detail returns the thread, turn, and diff.
    const detailRes = await world.send(`/engine/direct-chats/${started.threadId}`, "GET", { cookie: world.cookie });
    expect(detailRes.status).toBe(200);
    const detail = JSON.parse(detailRes.body) as { room: string; turns: Array<{ userPrompt: string }> };
    expect(detail.room).toBe(started.room);
    expect(detail.turns[0]?.userPrompt).toBe("Summarize README");

    // SSE room admits the owner over loopback and emits hello.
    const sse = await new Promise<{ status: number; contentType: string; chunk: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: world.port,
          path: `/live?room=${encodeURIComponent(started.room)}`,
          method: "GET",
          headers: {
            host: `127.0.0.1:${world.port}`,
            cookie: world.cookie,
            accept: "text/event-stream",
            "x-toolroll-live": "1",
          },
        },
        res => {
          let buf = "";
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            req.destroy();
            resolve({ status: res.statusCode!, contentType: String(res.headers["content-type"] ?? ""), chunk: buf });
          };
          res.setEncoding("utf8");
          res.on("data", chunk => {
            buf += chunk;
            if (buf.includes("event: hello")) finish();
          });
          res.on("end", finish);
        },
      );
      req.on("error", err => {
        if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
      });
      req.end();
    });
    expect(sse.status).toBe(200);
    expect(sse.contentType).toContain("text/event-stream");
    expect(sse.chunk).toContain("event: hello");

    // Stop running turn.
    const stopRes = await world.post(`/engine/direct-chats/${started.threadId}/stop`, {});
    expect(stopRes.status).toBe(200);
    expect(JSON.parse(stopRes.body)).toMatchObject({ ok: true, said: "Stopped." });

    // Switch provider/model once stopped.
    const modelRes = await world.post(`/engine/direct-chats/${started.threadId}/model`, {
      provider: "codex",
      model: "gpt-5.4",
    });
    expect(modelRes.status).toBe(200);
    expect(JSON.parse(modelRes.body)).toMatchObject({ ok: true });

    // Send follow-up turn.
    const followUpRes = await world.post(`/engine/direct-chats/${started.threadId}/messages`, {
      prompt: "Now list the modules",
      request: "e".repeat(32),
    });
    expect(followUpRes.status).toBe(200);
    expect(JSON.parse(followUpRes.body)).toMatchObject({ ok: true, threadId: started.threadId });

    // Stop, test Phase 1b attachment upload + artifact serving, apply-main-edits, and keep-branch Ship!
    await world.post(`/engine/direct-chats/${started.threadId}/stop`, {});

    const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const attachRes = await world.post(`/engine/direct-chats/${started.threadId}/attachments`, {
      filename: "screen.png",
      mimeType: "image/png",
      dataBase64: tinyPngBase64,
    });
    expect(attachRes.status).toBe(200);
    const attached = JSON.parse(attachRes.body) as { ok: true; artifact: { id: string; url: string }; cloneRelativePath: string };
    expect(attached.ok).toBe(true);
    expect(attached.cloneRelativePath).toContain(".toolroll-attachments/");

    // Fetch artifact with sandboxed CSP and nosniff.
    const artRes = await world.send(attached.artifact.url, "GET", { cookie: world.cookie });
    expect(artRes.status).toBe(200);
    expect(artRes.headers["content-type"]).toBe("image/png");
    expect(artRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(artRes.headers["content-security-policy"] ?? "")).toContain("sandbox");

    // Reject SVG attachment upload (415).
    const badAttach = await world.post(`/engine/direct-chats/${started.threadId}/attachments`, {
      filename: "bad.svg",
      mimeType: "image/svg+xml",
      dataBase64: Buffer.from("<svg></svg>").toString("base64"),
    });
    expect(badAttach.status).toBe(415);

    // Dirty main checkout -> bring uncommitted changes into clone -> repair binding -> preview + keep-branch Ship!
    writeFileSync(join(world.repo, "README.md"), "# Payments\nMain uncommitted edit\n");
    const applyMainRes = await world.post(`/engine/direct-chats/${started.threadId}/apply-main-edits`, {});
    expect(applyMainRes.status).toBe(200);
    expect(JSON.parse(applyMainRes.body)).toMatchObject({ ok: true });

    const repairRes = await world.post(`/engine/direct-chats/${started.threadId}/repair`, {});
    expect(repairRes.status).toBe(200);
    expect(JSON.parse(repairRes.body)).toMatchObject({ ok: true });

    const previewRes = await world.post(`/engine/direct-chats/${started.threadId}/ship-preview`, {});
    expect(previewRes.status).toBe(200);
    const preview = JSON.parse(previewRes.body) as { termsDigest: string; mode: string; changedFiles: string[] };
    expect(preview.mode).toBe("keep-branch");
    expect(preview.changedFiles).toContain("README.md");

    const shipRes = await world.post(`/engine/direct-chats/${started.threadId}/ship`, {
      mode: "keep-branch",
      termsDigest: preview.termsDigest,
    });
    expect(shipRes.status).toBe(200);
    expect(JSON.parse(shipRes.body)).toMatchObject({ ok: true, ship: { state: "kept" } });

    // Delete the chat (now clean after snapshot commit, or discard).
    const delRes = await world.post(`/engine/direct-chats/${started.threadId}/delete`, { discard: "1" });
    expect(delRes.status).toBe(200);
    expect(JSON.parse(delRes.body)).toMatchObject({ ok: true });

    const afterList = JSON.parse((await world.send("/engine/direct-chats", "GET", { cookie: world.cookie })).body) as { threads: unknown[] };
    expect(afterList.threads).toHaveLength(0);
  });

  test("POST /engine/direct-chats/:id/delete returns quickly on heavy node_modules clones and cleans up off the event loop", async () => {
    const world = await openDirectChatWorld();
    worlds.push(world);
    const created = await world.post("/engine/direct-chats", {
      project: "payments-api",
      prompt: "Create heavy clone for delete latency test",
      provider: "claude",
      model: "claude-sonnet-4-6",
      request: "e".repeat(32),
    });
    expect(created.status).toBe(200);
    const started = JSON.parse(created.body) as { threadId: string };

    const stopRes = await world.post(`/engine/direct-chats/${started.threadId}/stop`, {});
    expect(stopRes.status).toBe(200);

    // Look up the clone path and fill it with 1,500 files under node_modules + an uncommitted edit.
    const row = world.store.handle.prepare("SELECT clone_path FROM direct_chat_thread WHERE id = ?").get(started.threadId) as { clone_path: string };
    const nm = join(row.clone_path, "node_modules");
    for (let p = 0; p < 30; p += 1) {
      const dir = join(nm, `dep-${p}`);
      mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 50; f += 1) {
        writeFileSync(join(dir, `m-${f}.js`), "module.exports = 1;\n");
      }
    }
    writeFileSync(join(row.clone_path, "dirty.ts"), "export const dirty = true;\n");

    // Without discard=1, 409 unmerged_changes still protects the edits.
    const protectedRes = await world.post(`/engine/direct-chats/${started.threadId}/delete`, {});
    expect(protectedRes.status).toBe(409);
    expect(JSON.parse(protectedRes.body)).toMatchObject({ ok: false, code: "unmerged_changes" });
    expect(existsSync(row.clone_path)).toBe(true);

    // With discard=1, HTTP delete returns fast without blocking on recursive unlink and clone path is gone immediately.
    const t0 = performance.now();
    const delRes = await world.post(`/engine/direct-chats/${started.threadId}/delete`, { discard: "1" });
    const elapsedMs = performance.now() - t0;
    expect(delRes.status).toBe(200);
    expect(JSON.parse(delRes.body)).toMatchObject({ ok: true });
    expect(elapsedMs).toBeLessThan(250);
    expect(existsSync(row.clone_path)).toBe(false);

    const listAfter = JSON.parse((await world.send("/engine/direct-chats", "GET", { cookie: world.cookie })).body) as { threads: unknown[] };
    expect(listAfter.threads).toHaveLength(0);
  });
});
