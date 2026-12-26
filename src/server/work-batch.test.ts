import { expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverRequest } from "../../test/server-request.js";
import { createDecisionServer } from "../serve.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore } from "../store.js";
import type { BrowserWorkView } from "../browser-workspace.js";

test("archiving a selection uses each task's own permission and unchanged plan", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "triage-")));
  const now = new Date(), store = openStore(":memory:");
  const login = addApprover(store, "operator", now);
  if (!login.ok) throw Error("bootstrap failed");
  const host = "127.0.0.1:49211";
  const server = createDecisionServer({ store, repos: [repo], admittedRepos: () => [repo], configDir: repo, evidenceRoot: join(repo, "evidence"), allowedHosts: [host] });
  const post = (path: string, fields: Record<string, string>, cookie = "") => serverRequest(server, path, {
    host, cookie, origin: `http://${host}`, "content-type": "application/x-www-form-urlencoded", "x-toolroll-act": "in-place", accept: "application/json",
  }, { method: "POST", body: new URLSearchParams(fields).toString() });
  try {
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now);
    for (const id of ["first", "second"]) {
      store.createTask({ id, title: id }, now);
      store.placeTask(store.refFor("built-in", id).id, repo);
      propose(store, { taskId: id, goal: "Prepare a report", now });
    }
    const response = await post("/login", { name: "operator", token: login.token });
    const cookie = response.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const list = await serverRequest(server, "/?view=needs-you&format=workspace", { host, cookie });
    const { csrf, view } = JSON.parse(list.body) as { csrf: string; view: BrowserWorkView };
    expect(view.list.rows.map(row => row.id)).toEqual(expect.arrayContaining(["first", "second"]));
    expect(view.list.rows.find(row => row.id === "second")?.need?.ask).toBe("approve");
    const versions = new Map<string, string>();
    for (const row of view.list.rows) {
      expect(row.tidy).not.toHaveProperty("version");
      const preview = await serverRequest(server, row.href + "?format=workspace", { host, cookie, "x-toolroll-read": "prefetch" });
      const task = JSON.parse(preview.body).view;
      expect(task).toMatchObject({ kind: "task", title: row.title, archiveVersion: expect.stringMatching(/^[a-f0-9]{16}$/) });
      versions.set(row.id, task.archiveVersion);
    }
    const refused = (reply: Awaited<ReturnType<typeof post>>, words: string) => {
      expect(reply.status).toBe(409);
      expect(reply.headers.get("content-type")).toContain("application/json");
      expect(JSON.parse(reply.body)).toMatchObject({ outcome: "refused", words });
    };
    const archive = (id: string, token = csrf) => post(`/t/${id}/archive`, {
      csrf: token, version: versions.get(id)!,
    }, cookie);
    expect((await archive("first", "bad")).status).toBe(403);
    propose(store, { taskId: "second", goal: "A different report", now });
    refused(await archive("second"), "This task changed. Review it again.");
    expect(store.handle.prepare("SELECT * FROM task_archive").all()).toHaveLength(0);
    const accepted = await archive("first");
    expect(JSON.parse(accepted.body), accepted.body).toMatchObject({ outcome: "done" });
    expect(store.handle.prepare("SELECT * FROM task_archive").all()).toHaveLength(1);

    refused(await archive("first"), "first is already put away.");

    const taskRef = store.lookupRef("second")!.id, digest = store.getScope("second")!.digest;
    expect(approve(store, "second", "operator", now, digest, login.token).ok).toBe(true);
    const route = store.routeAuthorityFor(taskRef, "builder");
    if (!route?.ok) throw Error("fixture route");
    const run = store.startRun({ taskRef, leaseId: "retry", runner: "worker", branch: "test", worktree: repo, route: route.stamp, now });
    store.finishRun(run, { outcome: "failed", now });
    store.handle.prepare("UPDATE task SET state='failed' WHERE id='second'").run();
    const task = await serverRequest(server, "/t/second?format=workspace", { host, cookie, "x-toolroll-read": "prefetch" });
    expect(JSON.parse(task.body).view).toMatchObject({ status: { status: { headline: "Failed" } }, retry: { pins: { run, digest } } });
    const retry = (digest: string) => post("/t/second/requeue", { csrf, run: String(run), digest }, cookie);
    refused(await retry("0".repeat(32)), "This task changed since you looked. Review it again.");
    expect(store.getTask("second")?.state).toBe("failed");
    expect(JSON.parse((await retry(digest)).body)).toMatchObject({ outcome: "done" });
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    store.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
