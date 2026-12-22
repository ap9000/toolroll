import { execFileSync } from "node:child_process";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../api-tokens.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { workspaceOf } from "../../test/serve-kit.js";
import type { BrowserSearchView } from "../browser-workspace.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const T0 = new Date("2026-10-27T12:00:00.000Z");

type World = { root: string; repo: string; other: string; store: Store; cookie: string; port: number;
  send: (path: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>;
  close: () => Promise<void> };

async function openWorld(): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dc-search-http-")));
  const repo = join(root, "payments-api"), other = join(root, "billing-api");
  for (const dir of [repo, other]) {
    mkdirSync(dir);
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV });
    writeFileSync(join(dir, "README.md"), "# repo\n");
    execFileSync("git", ["-C", dir, "add", "README.md"], { env: GIT_ENV });
    execFileSync("git", ["-C", dir, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { env: GIT_ENV });
  }
  const configDir = join(root, "config");
  mkdirSync(configDir);
  const store = openStore(join(configDir, "state.db"));
  const op = addApprover(store, "alex", T0);
  if (!op.ok) throw new Error("addApprover failed");
  declareNewInstallSolo(store, "alex", T0);
  const server: Server = createDecisionServer({ store, evidenceRoot: join(root, "evidence"), repo, admittedRepos: () => [repo, other], configDir,
    directChatSeams: { stateRoot: join(root, "dc-state") } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const send = (path: string, headers: Record<string, string> = {}, method = "GET", body?: string) =>
    new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host: "127.0.0.1:" + port, connection: "close", ...headers } }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const login = await send("/login", { "content-type": "application/x-www-form-urlencoded" }, "POST", new URLSearchParams({ name: "alex", token: op.token }).toString());
  if (login.status !== 303) throw new Error("login failed: " + login.status);
  const cookie = login.headers["set-cookie"]!.map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  return { root, repo, other, store, cookie, port, send,
    async close() {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
}

let n = 0;
function chat(store: Store, input: { owner: string; repo: string; title: string; turns: [string, string][]; archived?: boolean }): string {
  const id = (++n).toString(16).padStart(32, "0");
  const at = new Date(T0.getTime() + n * 60_000).toISOString();
  store.handle.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, archived_at) VALUES (?, ?, 1, ?, ?, '/tmp/clone', 'dc/1', ?, 'claude', 'sonnet', ?, ?, ?)")
    .run(id, input.owner, input.title, input.repo, "a".repeat(40), at, at, input.archived ? at : null);
  input.turns.forEach(([prompt, reply], i) => {
    store.handle.prepare("INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at) VALUES (?, ?, ?, ?, '/tmp/log', '/tmp/err', 'completed', ?, ?)")
      .run((0x1000 + n * 100 + i).toString(16).padStart(32, "0"), id, i + 1, prompt, reply, at);
  });
  return id;
}

describe("Search finds Direct Chat messages", () => {
  const worlds: World[] = [];
  afterEach(async () => { while (worlds.length > 0) await worlds.pop()!.close(); });
  const search = async (w: World, q: string, headers: Record<string, string> = { cookie: w.cookie }) => {
    const res = await w.send("/search?q=" + encodeURIComponent(q), headers);
    return { status: res.status, body: res.body, view: res.status === 200 ? workspaceOf(res.body).view as BrowserSearchView : null };
  };

  test("matches prompts, replies and titles of the signed-in owner's chats, and links each hit to its chat", async () => {
    const w = await openWorld(); worlds.push(w);
    const mine = chat(w.store, { owner: "alex", repo: w.repo, title: "Checkout retries", turns: [["Why does the zephyr webhook time out?", "The zephyr callback waits on a lock."], ["Rename the button", "Done, renamed."]] });
    const titled = chat(w.store, { owner: "alex", repo: w.repo, title: "Zephyr migration plan", turns: [["List the steps", "Here they are."]] });
    const found = await search(w, "zephyr");
    expect(found.status).toBe(200);
    const hits = found.view!.directChats ?? [];
    expect(hits.map(one => [one.threadId, one.matched])).toEqual(expect.arrayContaining([[mine, "prompt"], [mine, "reply"], [titled, "title"]]));
    expect(hits).toHaveLength(3);
    for (const hit of hits) expect(hit.href).toBe("/direct-chats/" + hit.threadId);
    expect(hits.find(one => one.matched === "reply")!.snippet).toBe("The zephyr callback waits on a lock.");
    expect(hits.every(one => one.project === "payments-api")).toBe(true);
    expect(found.body).toContain("Direct Chats");
    expect(found.body).toContain('href="/direct-chats/' + mine + '"');
    const none = await search(w, "nothing-like-this");
    expect(none.view!.directChats).toBeUndefined();
  });

  test("never shows another person's chats, deleted chats, or chats in a project this server doesn't admit", async () => {
    const w = await openWorld(); worlds.push(w);
    chat(w.store, { owner: "blair", repo: w.repo, title: "Blair private", turns: [["quokka secret prompt", "quokka secret reply"]] });
    chat(w.store, { owner: "alex", repo: w.repo, title: "Deleted quokka chat", turns: [["quokka deleted prompt", "quokka deleted reply"]], archived: true });
    chat(w.store, { owner: "alex", repo: join(w.root, "not-admitted"), title: "Elsewhere", turns: [["quokka elsewhere", "reply"]] });
    const kept = chat(w.store, { owner: "alex", repo: w.other, title: "Kept", turns: [["quokka kept prompt", "ok"]] });
    const found = await search(w, "quokka");
    expect(found.status).toBe(200);
    expect((found.view!.directChats ?? []).map(one => one.threadId)).toEqual([kept]);
    expect(found.body).not.toContain("Blair private");
    expect(found.body).not.toContain("quokka secret");
    expect(found.body).not.toContain("Deleted quokka chat");
    expect(found.body).not.toContain("quokka elsewhere");
  });

  test("keeps Direct Chat behind its own admission: anonymous, bearer and proxied requests get no Direct Chat results", async () => {
    const w = await openWorld(); worlds.push(w);
    chat(w.store, { owner: "alex", repo: w.repo, title: "Private", turns: [["pangolin prompt", "pangolin reply"]] });
    const anonymous = await w.send("/search?q=pangolin");
    expect(anonymous.status).not.toBe(200);
    expect(anonymous.body).not.toContain("pangolin");
    const proxied = await search(w, "pangolin", { cookie: w.cookie, "x-forwarded-for": "100.64.0.1" });
    expect(proxied.body).not.toContain("pangolin prompt");
    const direct = await search(w, "pangolin");
    expect(direct.view!.directChats ?? []).toHaveLength(2);
  });

  test("gives no Direct Chat results to a request signed in with a bearer API token instead of the browser cookie", async () => {
    const w = await openWorld(); worlds.push(w);
    chat(w.store, { owner: "alex", repo: w.repo, title: "Private", turns: [["pangolin prompt", "pangolin reply"]] });
    const minted = mintApiToken();
    w.store.createApiToken({ id: minted.id, account: "alex", name: "search-bearer", secretHash: minted.hash, access: "act",
      expiresAt: new Date(Date.UTC(2099, 0, 1)).toISOString(), by: "alex" }, T0);
    const raw = await w.send("/search?q=pangolin", { authorization: "Bearer " + minted.token });
    // A bearer request gets the signed-out Search page (no workspace snapshot), which lists no Direct Chat hits.
    expect(raw.body).not.toContain("standing-orders-workspace-data");
    expect(raw.body).not.toContain("/direct-chats/");
    expect(raw.body).not.toContain("pangolin prompt");
    expect(raw.body).not.toContain("pangolin reply");
    const cookie = await search(w, "pangolin");
    expect(cookie.view!.directChats ?? []).toHaveLength(2);
  });
});
