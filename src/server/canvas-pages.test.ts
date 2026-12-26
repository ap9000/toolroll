import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { canvasWorld, dropCanvasWorld } from "../../test/canvas-fixture.js";
import { citationRun } from "../../test/page-evidence.mjs";
import { storeEvidence } from "../evidence.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import { serverRequest } from "../../test/server-request.js";
import { gitIn } from "../../test/warm-pool.js";
import { mintApiToken } from "../api-tokens.js";
import { createDemoSandbox } from "../demo.js";
import { leadClaim } from "../lead-voice.js";
import { libraryIdentity } from "../library/access.js";
import { createPage, pageProjectId, readPage } from "../pages.js";
import { attachReadExecutor, ReadExecutor } from "../read-executor.js";
import { createRoadmapItem } from "../roadmap.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { listDecisions } from "../project-memory.js";
import { openStore } from "../store.js";

test("a demo Page shows its own Ready build alongside other tasks", async () => {
  const now = new Date();
  const { store, seed, evidenceRoot, sandbox } = createDemoSandbox(now);
  const host = "127.0.0.1:12345";
  const server = createDecisionServer({ store, evidenceRoot, repos: seed.repos, clock: () => now, allowedHosts: [host] });
  try {
    const repo = store.lookupRef("fix-payout-rounding")!.repo!;
    store.upsertProject(repo, "Payments", now);
    const made = createPage(repo, "work", { actor: seed.login.name, rationale: "Review", now, body: "[[live:tasks limit=20]]" });
    if (!made.ok) throw Error(made.message);
    const login = await serverRequest(server, "/login", { host, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams({ name: seed.login.name, token: seed.login.password }).toString() });
    const cookie = login.headers.getSetCookie().map(s => s.split(";")[0]!).find(s => s.startsWith("standing-orders_session="))!;
    const path = "/engine/canvas/pages/work?project=" + pageProjectId(repo) + "&digest=" + made.page.digest + "&blocks=0";
    const answer = await serverRequest(server, path, { host, cookie });
    expect(answer.status).toBe(200);
    const block = JSON.parse(answer.body).blocks[0];
    expect(block.state).toBe("ok");
    expect(block.rows).toContainEqual(expect.objectContaining({ id: "fix-payout-rounding", status: "Ready" }));
    expect(block.rows.length).toBeGreaterThan(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Page selectors follow current thread ownership, project membership and write authority", async () => {
  const w = canvasWorld(), now = new Date();
  const store = openStore(join(w.base, "pages.db")), db = store.handle;
  const other = join(w.base, "other");
  for (const repo of [w.repo, other]) {
    mkdirSync(join(repo, ".git"), { recursive: true });
    store.upsertProject(repo, repo === w.repo ? "Studio" : "Other", now);
  }
  const owner = addApprover(store, "alex", now);
  if (!owner.ok) throw Error("fixture");
  const guest = addApprover(store, "guest", now, { name: "alex", token: owner.token });
  if (!guest.ok) throw Error("fixture");
  db.prepare("UPDATE approver SET role='viewer', projects_json=? WHERE name='guest'").run(JSON.stringify([w.repo]));
  const thread = "a".repeat(32), hidden = "b".repeat(32);
  for (const [id, name] of [[thread, "alex"], [hidden, "guest"]] as const) {
    db.prepare(`INSERT INTO direct_chat_thread (id,owner,account_generation,title,repo,clone_path,branch,base_sha,provider,model_id,created_at,updated_at)
      VALUES (?,?,1,'Design',?,?,'main','abc','claude','m','t','t')`).run(id, name, w.repo, join(w.base, id));
  }
  for (const [id, path] of [["plan", w.repo], ["private", other]] as const) {
    store.createTask({ id, title: id }, now);
    store.placeTask(store.lookupRef(id)!.id, path, {}, now);
  }
  const made = createPage(w.repo, "layout", { actor: "alex", rationale: "Review layouts", now, threadIds: [thread], taskIds: ["plan"],
    body: "# Design\n## Option A: Split\n**Keep** the chat\n## B: Sheet\n[Open](https://example.org) the page\n## Why\nSpace" });
  if (!made.ok) throw Error(made.message);
  gitIn(w.repo, "init", "-q", "-b", "main");
  gitIn(w.repo, "add", "docs/pages/layout.md");
  gitIn(w.repo, "commit", "-qm", "Save layout");
  const project = libraryIdentity(w.repo)!;
  const server = createDecisionServer({ store, repos: [w.repo, other], configDir: w.base, evidenceRoot: w.base,
    readWorkers: 0, allowedHosts: ["127.0.0.1:4180"] });
  try {
    async function login(name: string, token: string) {
      const answer = await serverRequest(server, "/login", { "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name, token }).toString() });
      const cookie = answer.headers.getSetCookie().map(s => s.split(";")[0]!).find(s => s.startsWith("standing-orders_session="))!;
      const home = await serverRequest(server, "/library?format=workspace", { cookie });
      return { cookie, "x-csrf-token": JSON.parse(home.body).csrf as string, "content-type": "application/json" };
    }
    const alex = await login("alex", owner.token), viewer = await login("guest", guest.token);
    const root = "/engine/canvas/pages";
    for (const [prefix, selector, headers, status] of [
      [root, "thread=" + thread, alex, 200],
      ["/api/pages", "task=plan", viewer, 200],
      ["/api/canvas/pages", "project=" + project, alex, 200],
      [root, "thread=" + hidden, alex, 404],
      [root, "repo=" + encodeURIComponent(w.repo) + "&thread=" + thread, viewer, 404],
      [root, "task=private", viewer, 404],
      [root, "task=absent", alex, 404],
      [root, "project=" + encodeURIComponent(w.repo), alex, 404],
    ] as const) {
      const listed = await serverRequest(server, prefix + "?" + selector, headers);
      const read = await serverRequest(server, prefix + "/layout?" + selector, headers);
      expect([listed.status, read.status], selector).toEqual([status, status]);
      if (status === 404) {
        expect(listed.body + read.body).not.toContain("Design");
      } else {
        const context = { project: { id: project, name: "Studio" }, canEdit: headers === alex };
        expect(JSON.parse(listed.body)).toMatchObject({ ...context, total: 1, pages: [{ slug: "layout", options: [
          { key: "A", preview: "Keep the chat" }, { key: "B", preview: "Open the page" },
        ] }] });
        expect(JSON.parse(read.body)).toMatchObject({ ...context, page: { digest: made.page.digest } });
      }
    }
    const dashboard = createPage(w.repo, "work", { actor: "alex", rationale: "Recent work", now,
      body: "[[live:spend period=month limit=5]]\n[[live:tasks limit=8]]\n[[roadmap:board=global view=list]]" });
    if (!dashboard.ok) throw Error(dashboard.message);
    const live = root + "/work?project=" + project + "&digest=" + dashboard.page.digest + "&blocks=";
    for (const prefix of ["/api/pages", "/api/canvas/pages", root]) {
      const data = prefix + "/data?project=" + project + "&source=spend_tokens";
      expect.soft((await serverRequest(server, data, viewer)).status).toBe(403);
      expect((await serverRequest(server, data, alex)).status).toBe(200);
    }
    const spending = async (headers = viewer) => JSON.parse((await serverRequest(server, live + "dashboard:0", headers)).body);
    expect(await spending()).toMatchObject({ blocks: [{ source: "spend", restricted: true, rows: [], truncated: false }] });
    expect(await spending(alex)).toMatchObject({ blocks: [{ source: "spend", state: "ok", rows: [] }] });
    const address = root + "/layout?project=" + project + "&digest=" + made.page.digest + "&history=";
    const token = mintApiToken();
    store.createApiToken({ id: token.id, account: "guest", name: "history", secretHash: token.hash, access: "read",
      expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "guest" }, now);
    const use = vi.spyOn(store, "touchApiToken");
    try {
      const result = await serverRequest(server, address + "list", { authorization: "Bearer " + token.token });
      expect(JSON.parse(result.body).state).toBe("list");
      expect(use).toHaveBeenCalledTimes(1);
    } finally { use.mockRestore(); }
    for (const limit of ["", "0", "1.5", "1e1", "-1", "101", "8&limit=5"]) {
      const data = root + "/data?project=" + project + "&source=tasks_runs&limit=" + limit;
      expect((await serverRequest(server, data, viewer)).status).toBe(400);
    }
    store.createTask({ id: "unplaced", title: "Unassigned" }, now);
    for (const prefix of ["/api/pages", "/api/canvas/pages", root]) {
      const data = await serverRequest(server, prefix + "/data?project=" + project + "&source=tasks_runs", alex);
      expect(JSON.parse(data.body).rows).toMatchObject([{ task: "plan" }]);
    }
    for (const secret of [token.token, store.mintLeadCredential("alex", "alex", now).token]) {
      const denied = await serverRequest(server, live + "0", { authorization: "Bearer " + secret });
      expect(secret === token.token ? [404] : [303, 401, 403]).toContain(denied.status);
      expect(denied.body).not.toContain("plan");
    }
    for (const bad of ["", "-1", "0.1", "0,0", "1,0", "6", "0,1,2,3,4,5,6", "0&blocks=0", "0&base=head", "0&history=list", "0&repo=x"]) {
      expect((await serverRequest(server, live + bad, viewer)).status, bad).toBe(400);
    }
    // An older app still numbers Tasks and Roadmap from zero.
    const refresh = async (headers = viewer) => JSON.parse((await serverRequest(server, live + "0,1", headers)).body);
    const scans = vi.spyOn(store, "listProjects");
    const probe = await serverRequest(server, live + "capabilities", viewer);
    expect.soft(scans).toHaveBeenCalledTimes(1);
    scans.mockRestore();
    expect(JSON.parse(probe.body)).toMatchObject({ state: "supported", sources: ["tasks", "roadmap"] });
    expect(await refresh()).toMatchObject({ project, slug: "work", digest: dashboard.page.digest, blocks: [
      { index: 0, source: "tasks", rows: [{ id: "plan", status: "Needs you" }] },
      { index: 1, source: "roadmap", rows: [], state: "ok" },
    ] });
    const reader = new ReadExecutor(join(w.base, "pages.db"), 1);
    const detach = attachReadExecutor(store, reader);
    try {
      const read = reader.pageTaskStatus.bind(reader);
      let ended = false;
      server.prependOnceListener("request", (_, response) => {
        reader.pageTaskStatus = async (...args) => {
          const pending = read(...args);
          response.emit("close");
          try { return await pending; }
          catch (error) { ended = error instanceof Error && error.message === "The request ended."; throw error; }
        };
      });
      await refresh();
      expect(ended).toBe(true);
    } finally { detach(); await reader.close(); }
    expect(leadClaim(store, { account: "alex", lead: true }, "plan", now).ok).toBe(true);
    expect.soft((await refresh(alex)).blocks[0].rows[0].status).toBe("Waiting");
    expect((await refresh(viewer)).blocks[0].rows[0].status).toBe("Needs you");
    store.recordAction({ at: now.toISOString(), actor: "lead for alex", repo: w.repo, taskId: "plan", runId: null,
      action: "task handed to a person", outcome: "recorded", source: "work" });
    db.prepare("UPDATE task SET state='failed' WHERE id='plan'").run();
    for (const [title, repo] of [["Delivery", w.repo], ["Private", other]] as const) {
      const item = createRoadmapItem(store, { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person",
        repos: null, includeUnscoped: true, role: "approver", now }, { title, repo, idempotencyKey: title });
      expect(item.ok).toBe(true);
    }
    for (const headers of [alex, viewer]) {
      expect(await refresh(headers)).toMatchObject({ blocks: [
        { rows: [{ id: "plan", status: "Failed" }] }, { rows: [{ title: "Delivery", status: "Inbox" }] },
      ] });
    }
    expect(readPage(w.repo, "work")).toEqual(dashboard);
    const absent = await serverRequest(server, live.replace("/work?", "/absent?") + "0", viewer);
    expect(absent.status).toBe(404);
    expect((await serverRequest(server, live.replace(dashboard.page.digest, "0".repeat(64)) + "0", viewer)).body).toBe(absent.body);
    const credential = "ghp_" + "C".repeat(36), name = "ghp_" + "N".repeat(36);
    const keyBody = "Private" + "Material".repeat(2);
    const edge = (word: string) => "-----" + word + " PRIVATE KEY-----";
    const file = (name: string, ...lines: string[]) => [`diff --git a/${name} b/${name}`, "--- a/" + name, "+++ b/" + name, "@@ -1,9 +1,9 @@", ...lines, ""].join("\n");
    // As the build saved it: the block's first line already replaced, its body still there, inside code.
    const savedKey = file("signing.ts", " const key = [", "[redacted: private-key detected on this line]", `+  "${keyBody}",`, `+  "short tail",`, " ];");
    const removedKey = file("old-key.asc", edge("-BEGIN PGP") + " BLOCK", "-" + keyBody.toLowerCase(), "-short tail");
    const patch = [`diff --git a/${name} b/${name}`, "index 111..222", "--- a/" + name, "+++ b/" + name,
      "@@ -0,0 +1,3004 @@ " + credential, "+" + credential,
      ("+" + credential + "\n").repeat(3000) + "+public tail", ""].join("\n") + savedKey + removedKey + file("tail-of-key.ts", ` "${keyBody}",`, ` "${edge("END")}",`, "+export {};") + file("middle-of-key.ts", ` "${"Ab3/xK9q".repeat(8)}\\r\\n" +`, ` "short\\n" +`)
      + file("commented-key.ts", `+ // ${"0c9d4e7f".repeat(8)}`) + file("last.pem", "+" + edge("BEGIN"), "+" + keyBody);
    const command = "npm\u202e test";
    const own = citationRun(store, w.repo, w.base, now, "plan", storeEvidence, sealVerificationReceipt, { extraPatch: patch, command });
    store.createTask({ id: "lint", title: "Check\u202e formatting" }, now);
    store.placeTask(store.lookupRef("lint")!.id, w.repo, {}, now);
    const failed = citationRun(store, w.repo, w.base, now, "lint", storeEvidence, sealVerificationReceipt,
      { exitCode: 2, command, extraPatch: "diff --git a/receipt b/receipt\nnew file mode 100644\n" });
    // Saved diffs stop at 256 KiB, wherever that falls: inside a removed token, and inside a key-shaped file name.
    const upTo = (tail: string, head = "") => (before: number) => head + "+x\n".repeat(Math.floor((262_144 - before - head.length - tail.length) / 3) - 1) + "+" + "y".repeat((262_144 - before - head.length - tail.length) % 3 + 1) + "\n" + tail + "Z".repeat(9);
    const half = "ghp_" + "D".repeat(26);
    const cutRun = (id: string, extraPatch: (before: number) => string) => {
      store.createTask({ id, title: id }, now);
      store.placeTask(store.lookupRef(id)!.id, w.repo, {}, now);
      return citationRun(store, w.repo, w.base, now, id, storeEvidence, sealVerificationReceipt, { extraPatch, command });
    };
    const cut = cutRun("cut-line", upTo("-" + half, file("tail.txt", "+kept")));
    const longLines = cutRun("long-lines", () => file("long-line.ts", "+" + "\r".repeat(60_000), "+" + "BEGIN ".repeat(10_000), "+" + "/".repeat(80), `+const sha = "${"ab12".repeat(16)}";`));
    const cutName = cutRun("cut-name", before => upTo("diff --git a/" + half, "")(before));
    const foreign = citationRun(store, other, w.base, now, "private", storeEvidence, sealVerificationReceipt);
    const cited = createPage(w.repo, "proofs", { actor: "owner", rationale: "Trace changes", now,
      body: `[[run:${own}|forged]] [[check:${own}|failed]] [[file:${own}/0|unrelated]] [[pr:${own}|https://evil.invalid/]]
[[run:${foreign}|private]] [[run:999999|missing]] [[file:${own}/99|unknown]] [[file:${own}/1|Long diff]] [[file:${own}/2|Hidden]] [[run:${failed}|Lint]] [[check:${failed}|Tests]] [[file:${failed}/2|Empty file]] [[file:${own}/3|Key]] [[file:${own}/4|Old key]] [[file:${own}/5|Key end]] [[file:${own}/6|Key middle]] [[file:${own}/7|Comment]] [[file:${longLines}/2|Long line]] [[file:${own}/8|Pem]] [[file:${cut}/2|Cut line]] [[file:${cutName}/2|Cut name]]` });
    if (!cited.ok) throw Error(cited.message);
    const evidence = root + "/proofs?project=" + project + "&digest=" + cited.page.digest + "&evidence=";
    const bearer = { authorization: "Bearer " + token.token };
    const query = async (ref: string, headers: Record<string, string> = viewer) => serverRequest(server, evidence + ref, headers);
    const scope = JSON.parse((await query("capabilities")).body).scope;
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    const fetchItems = async (key: string) => JSON.parse((await query(scope + "." + key)).body);
    const preview = (await fetchItems("8,0")).items[0];
    expect(preview.parts).toBeGreaterThan(1);
    const pieces = [preview];
    for (let part = 0; part < preview.parts; part++) pieces.push((await fetchItems("8:" + part)).items[0]);
    for (const piece of pieces) {
      const wire = JSON.stringify(piece);
      for (const secret of [name, credential]) expect(wire.includes(secret)).toBe(false);
      expect(piece.title).toBe("[a name was hidden]");
      expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(piece === preview ? 4096 : 512 * 1024);
      expect(wire).toContain("[a line was hidden]");
    }
    expect(JSON.stringify(pieces.at(-1))).toContain("public tail");
    const result = await fetchItems("0,1,2,3");
    expect(result.items).toMatchObject([
      { kind: "run", title: "plan", task: "plan", finishedAt: now.getTime(), durationSeconds: 720, status: "Build finished" },
      { kind: "check", title: "Checks passed", command: "npm test" },
      { kind: "file", title: "cart", lines: [{ kind: "fold", text: "@@ -1 +1 @@" },
        { kind: "removed", text: "old" }, { kind: "added", text: "discount" }] },
      { kind: "pr", title: "example/shop #17", status: "Open", url: "https://github.com/example/shop/pull/17" },
    ]);
    expect(result.items[1]).not.toHaveProperty("exitCode");
    for (const item of result.items) expect(item.commit).toBe("aaaaaaa");
    expect(JSON.stringify(result)).not.toMatch(/a{40}|diff --git|--- |[+]{3} |index |T\d\d:\d\d:/);
    expect((await fetchItems("9,10")).items).toMatchObject([{ title: "Check formatting" },
      { title: "Checks failed", command: "npm test", exitCode: 2 }]);
    expect((await fetchItems("11:0")).items).toMatchObject([{ title: "receipt", lines: [] }]);
    expect(JSON.stringify(result)).not.toMatch(/forged|evil|unrelated/);
    const missing = { items: [null] };
    const long = (await fetchItems("7")).items[0];
    expect(long).toMatchObject({ title: "orders", shortened: true, parts: 2 });
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(4096);
    expect((await fetchItems("7:1")).items[0].lines).toContainEqual({ kind: "added", text: "last receipt" });
    expect(await fetchItems("7:2")).toEqual(missing);
    for (const n of ["12", "13", "14", "15", "16", "18"]) {
      for (const key of [n, n + ":0"]) {
        const wire = JSON.stringify(await fetchItems(key));
        expect(wire).toContain("may hold a private key");
        for (const secret of [keyBody, keyBody.toLowerCase(), "short tail", "BEGIN", "Ab3/", "0c9d4e7f"]) expect(wire.includes(secret)).toBe(false);
      }
    }
    // Ordinary long lines hide nothing, and none of them makes the check slow.
    const longFrom = performance.now(), ordinary = JSON.stringify(await fetchItems("17:0"));
    expect(performance.now() - longFrom).toBeLessThan(1_000);
    expect(ordinary).toContain("const sha");
    const last = (await fetchItems("19:0")).items[0];
    expect(last).toMatchObject({ title: "tail.txt", shortened: true });
    expect(last.lines).toContainEqual({ kind: "added", text: "kept" });
    for (const n of ["19", "19:0", "20", "20:0"]) expect(JSON.stringify(await fetchItems(n)).includes("ghp_")).toBe(false);
    for (const n of ["4", "5", "6", "21", "12:1"]) expect(await fetchItems(n)).toEqual(missing);
    expect(JSON.parse((await query(scope + ".4", alex)).body)).toEqual(missing);
    const operatorScope = JSON.parse((await query("capabilities", alex)).body).scope;
    expect(JSON.parse((await query(operatorScope + ".4", alex)).body)).toEqual(missing);
    for (const bad of ["40", "01", "0,0", "0,1,2,3,4,5,6,7,8,9,10", "1&base=head", "0&history=list", "0&evidence=0"]) {
      expect((await query(scope + "." + bad)).status).toBe(400);
    }
    const key = JSON.parse((await query("capabilities", bearer)).body).scope;
    expect(JSON.parse((await query(key + ".0", bearer)).body)).toMatchObject({ items: [{ title: "plan", task: "plan" }] });
    expect(JSON.parse((await query(scope + ".0", bearer)).body)).toEqual(missing);
    store.revokeApiToken(token.id, "guest", now);
    expect((await query(key + ".0", bearer)).body).not.toContain("plan");
    for (const file of ["changes.patch", "log"]) writeFileSync(join(w.base, String(own), file), "replaced");
    db.prepare("UPDATE publication SET pr_url='file:///other' WHERE run=?").run(own);
    expect(await fetchItems("3")).toEqual(missing);
    db.prepare("UPDATE publication SET pr_url='https://github.com/other/shop/pull/17', github_repo='other/shop' WHERE run=?").run(own);
    expect(await fetchItems("1,2,3")).toEqual({ items: [null, null, null] });
    db.prepare("UPDATE approver SET projects_json=? WHERE name='guest'").run(JSON.stringify([other]));
    expect((await query(scope + ".0")).status).toBe(404);
    db.prepare("UPDATE approver SET projects_json=? WHERE name='guest'").run(JSON.stringify([w.repo]));
    db.prepare("UPDATE task_ref SET revision_of='private' WHERE id=?").run(store.lookupRef("plan")!.id);
    expect(await fetchItems("0")).toEqual(missing);
    db.prepare("UPDATE task_ref SET revision_of=NULL WHERE id=?").run(store.lookupRef("plan")!.id);
    const history = async (ref: string, headers = viewer) => serverRequest(server, address + ref, headers);
    const listing = JSON.parse((await history("list")).body);
    expect(listing).toMatchObject({ state: "list", entries: [{ commit: gitIn(w.repo, "rev-parse", "HEAD") }] });
    expect(listing).not.toHaveProperty("page");
    const ref = listing.entries[0].ref;
    expect(JSON.parse((await history(ref)).body)).toMatchObject({ state: "version", title: "layout", body: made.page.body });
    expect(JSON.parse((await history(ref, alex)).body)).toEqual({ state: "expired" });
    for (const bad of ["HEAD", "list&base=head", "list&history=list", "list&path=README", "list&repo=x"]) {
      expect((await history(bad)).status).toBe(400);
    }
    const revoked = history(ref);
    db.prepare("UPDATE approver SET projects_json=? WHERE name='guest'").run(JSON.stringify([other]));
    expect((await revoked).status).toBe(404);
    expect((await serverRequest(server, live + "0", viewer)).body).toBe(absent.body);
    db.prepare("UPDATE approver SET projects_json=? WHERE name='guest'").run(JSON.stringify([w.repo]));
    const changes = await serverRequest(server, root + "/layout?task=plan&base=head", alex);
    expect(JSON.parse(changes.body).base).toMatchObject({ state: "ok", body: made.page.body });
    const write = (headers: typeof alex, fields: object, path = "") => serverRequest(server, root + path, headers, {
      method: "POST", body: JSON.stringify({ project, title: "Notes", body: "First", rationale: "Write in Canvas", ...fields }),
    });
    const draftScope = JSON.parse(changes.body).draftScope;
    expect(draftScope).toMatch(/^[a-f0-9]{64}$/);
    const directory = JSON.parse((await serverRequest(server, "/library?format=workspace", alex)).body).view;
    expect(directory.draftScope).toBe(draftScope);
    const open = "/library?format=workspace&page=layout&project=" + project;
    expect(JSON.parse((await serverRequest(server, open, alex)).body).view.detail.draftScope).toBe(draftScope);
    expect(JSON.parse((await serverRequest(server, open, viewer)).body).view.detail).not.toHaveProperty("draftScope");
    expect((await write(viewer, { slug: "notes", draftScope })).status).toBe(403);
    expect((await write(alex, { slug: "notes", project: "0".repeat(64) })).status).toBe(404);
    const create = { slug: "receipt", draftScope, idempotencyKey: crypto.randomUUID() };
    const receipt = await write(alex, create);
    expect(receipt.status).toBe(201);
    const first = JSON.parse(receipt.body).page.digest;
    const retry = await write(alex, create);
    expect(retry.status).toBe(201);
    expect(JSON.parse(retry.body).page.digest).toBe(first);
    const update = { expectedDigest: first, draftScope, body: "Update", idempotencyKey: crypto.randomUUID() };
    const change = await write(alex, update, "/receipt");
    expect(change.status).toBe(200);
    const again = await write(alex, update, "/receipt");
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).page.digest).toBe(JSON.parse(change.body).page.digest);
    expect((await write(alex, create)).status).toBe(409);
    expect((await write(alex, { ...update, body: "Different" }, "/receipt")).status).toBe(409);
    expect((await write(viewer, update, "/receipt")).status).toBe(403);
    expect((await write(alex, { ...update, draftScope: "0".repeat(64) }, "/receipt")).status).toBe(403);
    expect(readPage(w.repo, "receipt")).toMatchObject({ page: { body: "Update" } });
    const created = await write(alex, { slug: "notes", draftScope });
    expect(created.status).toBe(201);
    const expectedDigest = JSON.parse(created.body).page.digest;
    const edit = (fields: object) => write(alex, { expectedDigest, draftScope, ...fields }, "/notes");
    expect((await edit({ expectedDigest: undefined })).status).toBe(400);
    expect((await edit({ draftScope: "0".repeat(64) })).status).toBe(403);
    expect((await edit({ project: libraryIdentity(other) })).status).toBe(404);
    expect((await write(viewer, { expectedDigest }, "/notes")).status).toBe(403);
    expect((await edit({ body: null })).status).toBe(400);
    expect((await edit({ project: undefined, task: "plan" })).status).toBe(400);
    const edited = await edit({ body: "Second", actor: "guest" });
    expect(edited.status).toBe(200);
    expect((await edit({ body: "Lost race" })).status).toBe(409);
    expect(readPage(w.repo, "notes")).toMatchObject({ page: { body: "Second", frontmatter: {
      updated_by: made.page.frontmatter.updated_by, chosen_option: null,
    } } });
    const choose = (headers: typeof alex, fields: object) => serverRequest(server, root + "/layout", headers, {
      method: "POST", body: JSON.stringify({ status: "decided", rationale: "Prefer more room", chosenOption: "B",
        expectedDigest: made.page.digest, ...fields }),
    });
    expect((await choose(viewer, { project })).status).toBe(403);
    expect((await choose(alex, { thread: hidden })).status).toBe(404);
    const unknown = await choose(alex, { project, chosenOption: "Z" });
    expect([unknown.status, JSON.parse(unknown.body).error]).toEqual([400, "unknown-option"]);
    const saved = await choose(alex, { thread });
    expect(saved.status, saved.body).toBe(200);
    expect(JSON.parse(saved.body)).toMatchObject({ project: { id: project }, page: { frontmatter: { chosen_option: "B", status: "decided" } } });
    const stale = await choose(alex, { task: "plan", chosenOption: "A" });
    expect([stale.status, JSON.parse(stale.body).error]).toEqual([409, "stale"]);
    const actor = made.page.frontmatter.updated_by!;
    const pickHistory = () => listDecisions(store, w.repo, actor, { status: "all" });
    const picked = JSON.parse(saved.body).page.digest;
    expect(pickHistory()).toMatchObject([{ decidedBy: actor, sourceRef: "/canvas/layout?project=" + project,
      claim: expect.stringContaining("B"), why: expect.stringContaining(picked) }]);
    const firstPick = pickHistory()[0]!;
    expect(firstPick.claim).toContain("Sheet");
    expect(firstPick.claim + firstPick.why).toContain(made.page.frontmatter.title);
    const refused = await choose(alex, { project, expectedDigest: picked, chosenOption: "A", rationale: "bad\u0001text" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(readPage(w.repo, "layout")).toMatchObject({ page: { digest: picked } });
    const changed = await choose(alex, { project, expectedDigest: picked, chosenOption: "A", actor: "guest" });
    expect(changed.status, changed.body).toBe(200);
    expect(pickHistory()).toMatchObject([{ decidedBy: actor, supersedes: firstPick.id, status: "active", claim: expect.stringContaining("Split") },
      { id: firstPick.id, status: "superseded" }]);
    const { editedReply } = await import("../../test/page-reply.js");
    const receiptEdit = editedReply(store, w.repo, made.page.frontmatter.updated_by!, now, "policy");
    const listCards = async () => JSON.parse((await serverRequest(server, root + "?replies=" + receiptEdit.reply, alex)).body).cards;
    const [{ undo }] = await listCards();
    expect(undo).toBeTruthy();
    const reverse = (headers: typeof alex) => serverRequest(server, root + "/" + receiptEdit.slug, headers, {
      method: "POST", body: JSON.stringify({ project, reply: receiptEdit.reply, undo }),
    });
    expect((await reverse(viewer)).status).toBe(403);
    expect((await reverse(alex)).status).toBe(200);
    expect((await reverse(alex)).status).toBe(200);
    expect(await listCards()).toMatchObject([{ undone: true }]);
    expect(readPage(w.repo, receiptEdit.slug)).toMatchObject({ page: { body: receiptEdit.body } });
    store.recordInstallationFact("demo", "yes", now);
    expect(JSON.parse((await serverRequest(server, root + "?project=" + project, alex)).body).canEdit).toBe(false);
    expect((await choose(alex, { project, expectedDigest: JSON.parse(changed.body).page.digest, chosenOption: "B" })).status).toBe(403);
    expect(readPage(w.repo, "layout")).toMatchObject({ page: { digest: JSON.parse(changed.body).page.digest } });
    const current = JSON.parse(changed.body).page.digest;
    const list = () => serverRequest(server, address.replace(made.page.digest, current) + "list", alex);
    // Revoke after authentication, exactly when the live task read starts.
    const prepare = db.prepare.bind(db);
    const revoke = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("task_ref_repo")) prepare("DELETE FROM web_session WHERE account='guest'").run();
      return prepare(sql);
    });
    try {
      const denied = await serverRequest(server, live + "0", viewer);
      expect([denied.status, denied.body]).toEqual([absent.status, absent.body]);
      expect(store.webSessions("guest")).toEqual([]);
    } finally { revoke.mockRestore(); }
    const pending = list();
    renameSync(join(w.repo, ".git"), join(w.base, "previous.git"));
    gitIn(w.repo, "init", "-q");
    expect((await pending).status).toBe(404);
    expect((await list()).status).toBe(404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    dropCanvasWorld(w);
  }
});
