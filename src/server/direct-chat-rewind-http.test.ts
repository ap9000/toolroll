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

describe("Direct Chat rewind and fork HTTP routes", () => {
  test("owner session, CSRF, 404 and success on /api and /engine rewind and fork", async () => {
    const world = await openDirectChatWorld();
    try {
      const started = await world.post("/engine/direct-chats", { project: "payments-api", provider: "claude", prompt: "Summarize README", request: "f".repeat(32) });
      expect(started.status).toBe(200);
      const id = (JSON.parse(started.body) as { threadId: string }).threadId;
      const turn = String(world.store.handle.prepare("SELECT id FROM direct_chat_turn WHERE thread_id = ?").get(id)!["id"]);
      // Not signed in: refused, never run.
      for (const path of [`/api/direct-chats/${id}/rewind`, `/engine/direct-chats/${id}/fork`]) {
        const anon = await world.send(path, "POST", { origin: world.origin, "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ turnId: turn, mode: "conversation" }).toString());
        expect([401, 403]).toContain(anon.status);
      }
      // Signed in without the form token: refused.
      const noCsrf = await world.send(`/api/direct-chats/${id}/rewind`, "POST", { cookie: world.cookie, origin: world.origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ turnId: turn, mode: "conversation" }).toString());
      expect(noCsrf.status).toBe(403);
      // Unknown chat, and a chat owned by someone else: 404.
      expect((await world.post(`/api/direct-chats/${"a".repeat(32)}/rewind`, { turnId: turn, mode: "conversation" })).status).toBe(404);
      world.store.handle.prepare("UPDATE direct_chat_thread SET owner = 'someone-else' WHERE id = ?").run(id);
      expect((await world.post(`/engine/direct-chats/${id}/fork`, { turnId: turn })).status).toBe(404);
      expect((await world.post(`/api/direct-chats/${id}/rewind`, { turnId: turn, mode: "both" })).status).toBe(404);
      world.store.handle.prepare("UPDATE direct_chat_thread SET owner = 'alex' WHERE id = ?").run(id);
      // While the turn runs: 409.
      expect((await world.post(`/api/direct-chats/${id}/rewind`, { turnId: turn, mode: "conversation" })).status).toBe(409);
      world.store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', assistant_text = 'Done' WHERE id = ?").run(turn);
      expect((await world.post(`/api/direct-chats/${id}/rewind`, { turnId: turn, mode: "nope" })).status).toBe(400);
      const forked = await world.post(`/engine/direct-chats/${id}/fork`, { turnId: turn });
      expect(forked.status, forked.body).toBe(200);
      const forkId = (JSON.parse(forked.body) as { threadId: string }).threadId;
      expect(forkId).toMatch(/^[0-9a-f]{32}$/); expect(forkId).not.toBe(id);
      const rewound = await world.post(`/api/direct-chats/${id}/rewind`, { turnId: turn, mode: "both" });
      expect(rewound.status, rewound.body).toBe(200);
      expect(JSON.parse(rewound.body)).toMatchObject({ ok: true, removedTurns: 0, restoredFiles: true });
    } finally { await world.close(); }
  });
});
