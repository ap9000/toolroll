import { execFileSync } from "node:child_process";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const T0 = new Date("2026-10-27T12:00:00.000Z");

type World = { root: string; repo: string; other: string; store: Store; cookie: string;
  send: (path: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>;
  close: () => Promise<void> };

async function openWorld(): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pages-view-")));
  const repo = join(root, "payments-api"), other = join(root, "billing-api");
  for (const dir of [repo, other]) {
    mkdirSync(dir);
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV });
    writeFileSync(join(dir, "README.md"), "# repo\n");
    execFileSync("git", ["-C", dir, "add", "README.md"], { env: GIT_ENV });
    execFileSync("git", ["-C", dir, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { env: GIT_ENV });
  }
  mkdirSync(join(repo, "docs", "pages"), { recursive: true });
  writeFileSync(join(repo, "docs", "pages", "notes.md"), '---\ntoolroll: page/v1\ntitle: "Notes"\ngenre: note\nstatus: draft\nupdated_at: "2026-10-27T12:00:00.000Z"\nlinks: []\n---\n\n# Notes\n\n> [!RISK]\n> Careful.\n');
  const configDir = join(root, "config");
  mkdirSync(configDir);
  const store = openStore(join(configDir, "state.db"));
  const op = addApprover(store, "alex", T0);
  if (!op.ok) throw new Error("addApprover failed");
  declareNewInstallSolo(store, "alex", T0);
  store.upsertProject(repo, "payments-api", T0);
  store.upsertProject(other, "billing-api", T0);
  const server: Server = createDecisionServer({ store, evidenceRoot: join(root, "evidence"), repo, admittedRepos: () => [repo, other], configDir,
    directChatSeams: { stateRoot: join(root, "dc-state") } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const send = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers: { host: "127.0.0.1:" + port, connection: "close", ...headers } }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  const login = await new Promise<{ status: number; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const body = new URLSearchParams({ name: "alex", token: op.token }).toString();
    const req = httpRequest({ host: "127.0.0.1", port, path: "/login", method: "POST", headers: { host: "127.0.0.1:" + port, connection: "close", "content-type": "application/x-www-form-urlencoded" } }, res => {
      res.resume(); res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
  if (login.status !== 303) throw new Error("login failed: " + login.status);
  const cookie = login.headers["set-cookie"]!.map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  return { root, repo, other, store, cookie, send,
    async close() {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
}

describe("Pages browser surface", () => {
  const worlds: World[] = [];
  afterEach(async () => { while (worlds.length > 0) await worlds.pop()!.close(); });

  test("/pages and /pages/:slug send a signed-out browser to sign in and never show page content", async () => {
    const w = await openWorld(); worlds.push(w);
    for (const path of ["/pages", "/pages/notes?repo=" + encodeURIComponent(w.repo)]) {
      const anon = await w.send(path);
      expect([301, 302, 303, 401, 403]).toContain(anon.status);
      expect(anon.body).not.toContain("Careful.");
      if (anon.status >= 300 && anon.status < 400) expect(String(anon.headers.location)).toMatch(/login|signin/);
    }
  });

  test("a signed-in reader gets the Pages list and a page drawn by the Library chunk", async () => {
    const w = await openWorld(); worlds.push(w);
    const q = "?repo=" + encodeURIComponent(w.repo);
    const list = await w.send("/pages" + q, { cookie: w.cookie });
    expect(list.status, list.body.slice(0, 300)).toBe(200);
    expect(list.body).toContain("data-pages-list");
    expect(list.body).toContain("/pages/notes?repo=");
    const page = await w.send("/pages/notes" + q, { cookie: w.cookie });
    expect(page.status, page.body.slice(0, 300)).toBe(200);
    expect(page.body).toContain('data-page-mode="preview"');
    expect(page.body).toContain('data-callout="risk"');
    const missing = await w.send("/pages/nope" + q, { cookie: w.cookie });
    expect(missing.status).toBe(200);
    expect(missing.body).toContain("Page unavailable");
    const outside = await w.send("/pages?repo=" + encodeURIComponent(w.root), { cookie: w.cookie });
    expect(outside.status).toBe(404);
    expect(outside.body).toContain("No such project.");
    const pick = await w.send("/pages", { cookie: w.cookie });
    expect(pick.status).toBe(200);
    expect(pick.body).toContain("payments-api");
    expect(pick.body).toContain("billing-api");
  });
});
