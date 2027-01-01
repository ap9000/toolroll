import { execFileSync } from "node:child_process";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, recordCiChecks, type Store } from "../store.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const T0 = new Date("2026-10-27T12:00:00.000Z");

type World = { root: string; repo: string; other: string; store: Store; port: number; token: string; cookie: string; csrf: string;
  send: (path: string, headers?: Record<string, string>, method?: string, body?: string) => Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>;
  close: () => Promise<void> };

async function openWorld(empty = false): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pages-http-")));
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
  if (!empty) {
    store.upsertProject(repo, "payments-api", T0);
    store.upsertProject(other, "billing-api", T0);
  } else {
    store.setChatConfig({provider:"claude-subscription",model:"default",dailyTurns:50,weeklyCeilingMicrousd:0,priceInMicrousd:0,priceOutMicrousd:0},"alex",T0);
  }
  const steps = [
    {id:"discover",name:"find_tools",args:{query:"page_create"}},
    {id:"save",name:"page_create",args:{repo:"personal",slug:"athletes",title:"Athlete bookings",body:"Fees unresolved.",rationale:"Save research"}},
  ];
  const server: Server = createDecisionServer({ store, evidenceRoot: join(root, "evidence"), ...(empty ? {} : {repo}), admittedRepos: () => empty ? [] : [repo, other], configDir,
    subscriptionChatRunner: async () => {
      const step = steps.shift();
      return {ok:true,answer:{text:step ? "" : "The research is in Library.",calls:step ? [step] : [],tokensIn:10,tokensOut:5,reportedCostMicrousd:null}};
    },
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
  const home = await send("/projects", { cookie });
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(home.body)?.[1] ?? "";
  if (!csrf) throw new Error("no csrf");
  return { root, repo, other, store, port, token: op.token, cookie, csrf, send,
    async close() {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
}

describe("Pages HTTP API", () => {
  const worlds: World[] = [];
  afterEach(async () => { while (worlds.length > 0) await worlds.pop()!.close(); });

  test("first personal chat can save research before any repository exists", async () => {
    const w = await openWorld(true); worlds.push(w);
    const cookie = {cookie:w.cookie};
    const mac = await w.send("/engine/chat",cookie);
    expect(JSON.parse(mac.body)).toMatchObject({canSend:true});
    const chat = await w.send("/chat",cookie);
    expect(chat.body).toContain('name="request-session" value="0"');
    const sent = await w.send("/chat",{...cookie,"content-type":"application/x-www-form-urlencoded"},"POST",
      new URLSearchParams({csrf:w.csrf, message:"Save a research Page about athlete bookings", "request-session":"0"}).toString());
    expect(sent.status,sent.body.slice(0,120)).toBe(303);
    const library = await w.send("/engine/library/items?kind=page",cookie);
    expect(JSON.parse(library.body).items).toContainEqual(expect.objectContaining({project:"Personal",title:"Athlete bookings"}));
    expect((await w.send("/library?page=athletes",cookie)).status).toBe(200);
    expect(w.store.listProjects()).toHaveLength(0);
  });

  test("Personal Pages open in Library, save once with the same draft, and reject stale revisions", async () => {
    const w = await openWorld(); worlds.push(w);
    const cookie = {cookie:w.cookie};
    const list = async () => JSON.parse((await w.send("/engine/library/items?kind=page",cookie)).body);
    const {draftScope, projects} = await list();
    const project = projects.find(([,name]:string[]) => name === "Personal")?.[0];
    expect(project).toBeTruthy();
    const api = "/engine/canvas/pages";
    const save = (path:string, extra:object) => w.send(api + path,{...cookie,"x-csrf-token":w.csrf,"content-type":"application/json"},
      "POST",JSON.stringify({project,draftScope,title:"Booking brief",body:"Open questions",rationale:"Research",...extra}));
    const creation = {slug:"brief",idempotencyKey:"22345678-1234-1234-1234-123456789abc"};
    vi.useFakeTimers({toFake:["Date"]});
    try {
    const made = await save("",creation);
    expect(made.status,made.body.slice(0,120)).toBe(201);
    const expectedDigest = JSON.parse(made.body).page.digest;
    expect((await save("",creation)).status).toBe(201);
    expect((await save("/brief",{expectedDigest,body:"Revised fees"})).status).toBe(200);
    expect((await save("/brief",{expectedDigest,body:"Outdated"})).status).toBe(409);
    expect((await list()).items).toContainEqual(expect.objectContaining({title:"Booking brief",snippet:"Revised fees"}));
    const native = await w.send(api + "?project=personal", cookie);
    expect(JSON.parse(native.body)).toMatchObject({ project: {id:project}, pages:[{slug:"brief"}] });
    expect(native.body).not.toContain("personal-pages-");
    expect((await w.send(api + "/brief?project=personal", cookie)).status).toBe(404);
    const current = JSON.parse((await w.send(api + "/brief?project=" + project,cookie)).body).page;
    const history = async (ref:string, digest = current.digest) => JSON.parse((await w.send(api +
      "/brief?project=" + project + "&digest=" + digest + "&history=" + ref,cookie)).body);
    expect(await history("list",expectedDigest)).toEqual({state:"moved"});
    const versions = await history("list");
    expect(versions.entries).toHaveLength(1);
    expect(versions.entries[0].commit).toBe(expectedDigest);
    expect(await history(versions.entries[0].ref)).toMatchObject({state:"version",title:"Booking brief",body:"Open questions"});
    expect(await history("v"+"0".repeat(48))).toEqual({state:"expired"});
    const restored = JSON.parse((await save("/brief",{expectedDigest:current.digest})).body).page;
    const repeated = JSON.parse((await save("/brief",{expectedDigest:restored.digest,body:"Revised fees"})).body).page;
    expect(repeated.digest).not.toBe(current.digest);
    expect((await history("list", repeated.digest)).entries.map((row:{commit:string}) => row.commit))
      .toEqual([restored.digest,current.digest,expectedDigest]);
    let digest = repeated.digest;
    for (let i = 0; i < 31; i++) {
      const revision = await save("/brief",{expectedDigest:digest,body:"Revised fees " + i});
      expect(revision.status).toBe(200);
      digest = JSON.parse(revision.body).page.digest;
    }
    const first = await history("list", digest);
    expect(first.entries).toHaveLength(20);
    const rest = await history(first.next, digest);
    expect(rest.state, JSON.stringify(rest).slice(0,100)).toBe("list");
    expect(first.entries.length + rest.entries.length).toBe(32);
    expect((await history(first.next, digest)).entries.map((row:{commit:string}) => row.commit))
      .toEqual(rest.entries.map((row:{commit:string}) => row.commit));
    } finally { vi.useRealTimers(); }
    const opened = await w.send("/library?page=brief&project=" + project,cookie);
    expect(opened.status).toBe(200);
    expect(opened.body).toContain("Revised fees");
    expect(opened.body).not.toContain("personal-pages-");
    expect((await w.send("/canvas/brief?project=" + project,cookie)).status).toBe(302);
    expect((await w.send(api+"/brief?project="+project,{authorization:"Bearer "+w.token})).status).not.toBe(200);
  });

  test.each(["/api/pages", "/api/canvas/pages", "/engine/canvas/pages"])("large edits and bounded requests at %s", async base => {
    const w = await openWorld(); worlds.push(w);
    const send = (path: string, fields: object) => w.send(base + path,
      { cookie: w.cookie, "x-csrf-token": w.csrf, "content-type": "application/json" }, "POST",
      JSON.stringify({ repo: w.repo, rationale: "Write notes", ...fields }));
    const body = 'é"\n'.repeat(65_400);
    const made = await send("", { slug: "notes", body });
    expect(made.status, made.body.slice(0, 120)).toBe(201);
    const saved = await send("/notes", { expectedDigest: JSON.parse(made.body).page.digest, body: body + "End" });
    expect(saved.status).toBe(200);
    const expectedDigest = JSON.parse(saved.body).page.digest;
    for (const size of [256 * 1024, 256 * 1024 + 1, 2 * 1024 * 1024]) {
      const refused = await send("/notes", { expectedDigest, body: "x".repeat(size) });
      expect(refused.status).toBe(413);
      expect(JSON.parse(refused.body)).toMatchObject({ ok: false, message: expect.stringMatching(/256 KB/) });
    }
    for (const action of ["link", "attach"]) {
      const refused = await send("/notes/" + action, { padding: "x".repeat(64 * 1024), target: "other", taskId: "one" });
      expect(refused.status).toBe(413);
    }
    const read = await w.send(base + "/notes?repo=" + encodeURIComponent(w.repo), { cookie: w.cookie });
    expect(JSON.parse(read.body).page).toMatchObject({ digest: expectedDigest, body: body + "End" });
    const address = base + "/notes?project=" + JSON.parse(read.body).project.id + "&digest=" + expectedDigest + "&history=";
    const history = await w.send(address + "list", { cookie: w.cookie });
    expect(JSON.parse(history.body)).toEqual({ state: "list", entries: [], limited: false });
    expect((await w.send(address + "list&base=head", { cookie: w.cookie })).status).toBe(400);
  });

  test.each(["/login", `/join/${"a".repeat(32)}`])("only Pages read past their limit; %s cuts an oversized request off at 64 KB", async path => {
    const w = await openWorld(); worlds.push(w);
    // Promises 2 MB, sends a little over the limit, then waits. Nothing but the server can end this request.
    let answered: unknown;
    const ended = await new Promise<string>(resolve => {
      const req = httpRequest({ host: "127.0.0.1", port: w.port, path, method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(2 * 1024 * 1024) } }, res => { answered = [res.statusCode, res.headers.connection]; res.resume(); });
      req.on("error", () => { /* A cut connection is the expected end. */ });
      req.on("close", () => resolve("closed"));
      req.write("x".repeat(96 * 1024));
    });
    expect(ended).toBe("closed");
    expect(answered).toEqual([413, "close"]);
  });

  test("anonymous callers are refused; a signed-in approver creates, reads, links, resolves embeds and backlinks", async () => {
    const w = await openWorld(); worlds.push(w);
    const anon = await w.send("/api/pages?repo=" + encodeURIComponent(w.repo));
    expect([301, 302, 303, 401, 403]).toContain(anon.status);
    const anonPost = await w.send("/api/pages", { "content-type": "application/json" }, "POST", JSON.stringify({ repo: w.repo, slug: "sneaky", rationale: "x" }));
    expect(anonPost.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(join(w.repo, "docs", "pages", "sneaky.md"))).toBe(false);

    const jsonPost = (path: string, body: unknown) => w.send(path, { cookie: w.cookie, "x-csrf-token": w.csrf, "content-type": "application/json" }, "POST", JSON.stringify(body));
    const q = "?repo=" + encodeURIComponent(w.repo);
    const made = await jsonPost("/api/pages", { repo: w.repo, slug: "plan", genre: "spec", title: "Plan", rationale: "start the spec" });
    expect(made.status, made.body).toBe(201);
    expect(readFileSync(join(w.repo, "docs", "pages", "plan.md"), "utf8")).toContain('updated_by: "alex"');
    expect((await jsonPost("/api/pages", { repo: w.repo, slug: "notes", body: "See [[plan]] and [[rm-1]]\n", rationale: "notes" })).status).toBe(201);
    expect((await jsonPost("/api/pages", { repo: w.repo, slug: "plan", rationale: "again" })).status).toBe(409);
    expect((await jsonPost("/api/pages", { repo: w.repo, slug: "why", genre: "spec" })).status).toBe(400);
    const traversal = await jsonPost("/api/pages", { repo: w.repo, slug: "../../escape", rationale: "bad" });
    expect(traversal.status).toBe(400);
    expect(existsSync(join(w.root, "escape.md"))).toBe(false);
    expect((await w.send("/api/pages/..%2F..%2Fescape" + q, { cookie: w.cookie })).status).toBeGreaterThanOrEqual(400);
    const outside = await w.send("/api/pages?repo=" + encodeURIComponent(w.root), { cookie: w.cookie });
    expect(outside.status).toBe(404);

    const list = await w.send("/api/pages" + q, { cookie: w.cookie });
    expect(list.status, list.body).toBe(200);
    expect(JSON.parse(list.body).pages.map((p: { slug: string }) => p.slug)).toEqual(["notes", "plan"]);

    const read = await w.send("/api/pages/plan" + q, { cookie: w.cookie });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body).backlinks.map((b: { slug: string }) => b.slug)).toEqual(["notes"]);
    const backlinks = await w.send("/api/pages/plan/backlinks" + q, { cookie: w.cookie });
    expect(JSON.parse(backlinks.body).backlinks).toHaveLength(1);
    const embeds = await w.send("/api/pages/notes/embeds" + q, { cookie: w.cookie });
    expect(embeds.status, embeds.body).toBe(200);
    expect(JSON.parse(embeds.body).links.map((l: { kind: string; exists: boolean }) => [l.kind, l.exists])).toEqual([["page", true], ["roadmap-item", false]]);

    const linked = await jsonPost("/api/pages/plan/link", { repo: w.repo, target: "notes", rationale: "cross-link" });
    expect(linked.status, linked.body).toBe(200);
    expect(JSON.parse(linked.body).added).toBe(true);
    const updated = await jsonPost("/api/pages/plan", { repo: w.repo, status: "active", rationale: "ready" });
    expect(updated.status, updated.body).toBe(200);
    expect(JSON.parse(updated.body).page.frontmatter).toMatchObject({ status: "active", rationale: "ready", links: ["notes"] });

    const data = await w.send("/api/pages/data" + q + "&source=roadmap_items", { cookie: w.cookie });
    expect(data.status, data.body).toBe(200);
    expect(JSON.parse(data.body).source).toBe("roadmap_items");
    expect((await w.send("/api/pages/data" + q + "&source=nope", { cookie: w.cookie })).status).toBe(400);
    const rmBack = await w.send("/api/pages/roadmap/rm-1" + q, { cookie: w.cookie });
    expect(JSON.parse(rmBack.body).pages.map((p: { slug: string }) => p.slug)).toEqual(["notes"]);
  });

  test("a cross-site or tokenless write without the session is refused", async () => {
    const w = await openWorld(); worlds.push(w);
    const forged = await w.send("/api/pages", { cookie: w.cookie, "x-csrf-token": w.csrf, "content-type": "application/json", origin: "https://evil.example" }, "POST",
      JSON.stringify({ repo: w.repo, slug: "forged", rationale: "x" }));
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(join(w.repo, "docs", "pages", "forged.md"))).toBe(false);
  });

  test("Pages answer inside Canvas, attach to a thread and a task, and say where to return", async () => {
    const w = await openWorld(); worlds.push(w);
    const thread = "c".repeat(32), stamp = T0.toISOString();
    w.store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
      VALUES (?, 'alex', 1, 'Canvas thread', ?, '/tmp/clone', 'main', 'abc', 'claude', 'm', ?, ?)`).run(thread, w.repo, stamp, stamp);
    w.store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-3', 'Drawer task', 'queued', ?, ?)").run(stamp, stamp);
    const jsonPost = (path: string, body: unknown) => w.send(path, { cookie: w.cookie, "x-csrf-token": w.csrf, "content-type": "application/json" }, "POST", JSON.stringify(body));
    const q = "?repo=" + encodeURIComponent(w.repo);
    const body = "# UX\n\n## Option A: Drawer\n\n## Option B: Sheet\n\n## Option C: Focus\n";
    const made = await jsonPost("/api/canvas/pages", { repo: w.repo, slug: "ux", genre: "ab-decision", title: "UX", body, threadIds: [thread], rationale: "plan the UX" });
    expect(made.status, made.body).toBe(201);
    expect((await jsonPost("/engine/canvas/pages", { repo: w.repo, slug: "other", taskIds: ["t-3"], rationale: "task page" })).status).toBe(201);

    const attached = await jsonPost("/api/canvas/pages/ux/attach", { repo: w.repo, taskId: "t-3", rationale: "also the task" });
    expect(attached.status, attached.body).toBe(200);
    expect(JSON.parse(attached.body).changed).toBe(true);
    expect((await jsonPost("/api/pages/ux/attach", { repo: w.repo, threadId: "nope", rationale: "bad" })).status).toBe(400);

    for (const base of ["/api/pages", "/api/canvas/pages", "/engine/canvas/pages"]) {
      const byThread = JSON.parse((await w.send(base + q + "&thread=" + thread, { cookie: w.cookie })).body);
      expect(byThread.pages.map((p: { slug: string }) => p.slug), base).toEqual(["ux"]);
      const byTask = JSON.parse((await w.send(base + q + "&task=t-3", { cookie: w.cookie })).body);
      expect(byTask.pages.map((p: { slug: string }) => p.slug), base).toEqual(["ux", "other"]);
      const read = JSON.parse((await w.send(base + "/ux" + q, { cookie: w.cookie })).body);
      expect(read.options, base).toEqual([{ key: "A", title: "Drawer" }, { key: "B", title: "Sheet" }, { key: "C", title: "Focus" }]);
      expect(read.returns, base).toEqual([
        { kind: "thread", id: thread, href: "/direct-chats/" + thread, title: "Canvas thread", visible: true },
        { kind: "task", id: "t-3", href: "/t/t-3", title: "Drawer task", visible: true },
      ]);
    }
    expect((await w.send("/api/canvas/pages" + q + "&thread=zz", { cookie: w.cookie })).status).toBe(400);
    expect([301, 302, 303, 401, 403]).toContain((await w.send("/engine/canvas/pages" + q)).status);

    const chose = await jsonPost("/engine/canvas/pages/ux", { repo: w.repo, chosenOption: "A", status: "decided", rationale: "pick A" });
    expect(chose.status, chose.body).toBe(200);
    expect(JSON.parse(chose.body).page.frontmatter).toMatchObject({ chosen_option: "A", thread_ids: [thread], task_ids: ["t-3"] });
    const detached = await jsonPost("/api/canvas/pages/ux/attach", { repo: w.repo, taskId: "t-3", detach: true, rationale: "done" });
    expect(JSON.parse(detached.body).page.frontmatter.task_ids).toEqual([]);

    const canvas = await w.send("/canvas", { cookie: w.cookie });
    expect([200, 302, 303]).toContain(canvas.status);
  });

  test("an account limited to one project gets no other project's CI and no work without a project", async () => {
    const w = await openWorld(); worlds.push(w);
    const pat = addApprover(w.store, "pat", T0, { name: "alex", token: w.token });
    if (!pat.ok) throw new Error("addApprover failed");
    expect(w.store.setAccountProjects("pat", [w.repo], "alex", T0)).toEqual({ ok: true });
    for (const [n, id, repo] of [[1, "mine", w.repo], [2, "theirs", w.other], [3, "loose", null]] as const) {
      w.store.createTask({ id, title: id }, T0);
      const ref = w.store.lookupRef(id)?.id ?? Number(w.store.handle.prepare("INSERT INTO task_ref(external_id) VALUES(?)").run(id).lastInsertRowid);
      w.store.handle.prepare("UPDATE task_ref SET repo = ? WHERE id = ?").run(repo, ref);
      const run = Number(w.store.handle.prepare("INSERT INTO run(task_ref, lease_id, runner, branch, worktree, started_at) VALUES(?, ?, 'r', ?, ?, 't')").run(ref, id, id, id).lastInsertRowid);
      w.store.createPublicationIntent({ run, taskRef: ref, githubRepo: "acme/mono", remote: "origin", base: "main", head: id, headSha: "sha" + n, bodyHash: "h", draft: false }, T0);
      w.store.handle.prepare("UPDATE publication SET pr_number = ? WHERE run = ?").run(n, run);
      recordCiChecks(w.store, "acme/mono", n, "sha" + n, [{ name: "unit", workflow: null, state: "passed", startedAt: null, completedAt: null, url: null }], T0);
    }
    const login = await w.send("/login", { "content-type": "application/x-www-form-urlencoded" }, "POST", new URLSearchParams({ name: "pat", token: pat.token }).toString());
    const cookie = login.headers["set-cookie"]!.map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const read = async (as: string, base: string, source: string, field: string) => {
      const got = await w.send(base + "/data?repo=" + encodeURIComponent(w.repo) + "&source=" + source, { cookie: as });
      expect(got.status, got.body).toBe(200);
      return JSON.parse(got.body).rows.map((row: Record<string, unknown>) => String(row[field])).sort((a: string, b: string) => a.localeCompare(b));
    };
    for (const base of ["/api/pages", "/api/canvas/pages", "/engine/canvas/pages"]) {
      expect(await read(cookie, base, "pr_ci_budgets", "pr"), base).toEqual(["1"]);
      expect(await read(cookie, base, "tasks_runs", "task"), base).toEqual(["mine"]);
      // An unrestricted account still sees only this project on its Page.
      expect(await read(w.cookie, base, "pr_ci_budgets", "pr"), base).toEqual(["1"]);
      expect(await read(w.cookie, base, "tasks_runs", "task"), base).toEqual(["mine"]);
    }
  });
});
