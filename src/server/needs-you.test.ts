import { expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverRequest } from "../../test/server-request.js";
import { createDecisionServer } from "../serve.js";
import { addApprover, APPROVAL_PROOF, propose } from "../scope.js";
import { setOwnerMode } from "../owner-mode.js";
import { openStore } from "../store.js";
import type { BrowserTaskView, BrowserWorkspace } from "../browser-workspace.js";

test("two devices reviewing the same plan can keep only one approval", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "needs-")));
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
    setOwnerMode(store, "secure", "operator", now);
    store.createTask({ id: "report", title: "Prepare a report" }, now);
    store.placeTask(store.refFor("built-in", "report").id, repo);
    propose(store, { taskId: "report", goal: "Prepare a report", now });
    const device = async () => {
      const response = await post("/login", { name: "operator", token: login.token });
      const cookie = response.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const home = await serverRequest(server, "/?task=report&confirm=plan&format=workspace", { host, cookie });
      expect(JSON.parse(home.body)).toMatchObject({ sensitive: true, view: { kind: "work" } });
      const forgotten = await post("/session/forget-password", { csrf: JSON.parse(home.body).csrf }, cookie);
      expect(forgotten.status).toBe(303);
      const read = await serverRequest(server, "/t/report?format=workspace", { host, cookie });
      const { csrf, view } = JSON.parse(read.body) as BrowserWorkspace;
      const { action, fields, sheet } = (view as BrowserTaskView).approve!;
      expect(sheet?.digest).toBe(fields["digest"]);
      expect(JSON.parse(home.body).csrf).toBe(csrf);
      const waiting = async () => {
        const current = await serverRequest(server, "/?view=needs-you&format=workspace", { host, cookie });
        return JSON.parse(current.body).view.list.rows.find((row: { id: string }) => row.id === "report")?.need;
      };
      return { fields, waiting, answer: (id: number, choice: string, note: string, confirm = "") => post(`/d/${id}/answer`, { csrf, choice, note, confirm }, cookie),
        send: (token = login.token) => post(action, { csrf, ...fields, token }, cookie) };
    };
    const noProof = await device();
    expect((await noProof.send("")).status).toBe(400);
    expect(store.getScope("report")?.approvedAt).toBeNull();
    const first = await device(), second = await device();
    expect(first.fields["digest"]).toBe(second.fields["digest"]);
    expect(first.fields["nonce"]).not.toBe(second.fields["nonce"]);
    expect(JSON.parse((await first.send()).body)).toMatchObject({ outcome: "approved" });
    const duplicate = await second.send();
    expect(duplicate.status).toBe(409);
    expect(JSON.parse(duplicate.body)).toMatchObject({ outcome: "refused", words: expect.stringMatching(/already approved/i) });
    expect(store.handle.prepare("SELECT id FROM action_ledger WHERE task_id = ? AND action = ?").all("report", APPROVAL_PROOF)).toHaveLength(1);

    const taskRef = store.lookupRef("report")!.id;
    const route = store.routeAuthorityFor(taskRef, "builder");
    if (!route?.ok) throw Error("fixture route");
    const run = store.startRun({ taskRef, leaseId: "draft", runner: "worker", branch: "test", worktree: repo, route: route.stamp, now });
    const question = store.saveDecision({
      run, urgency: "blocking", recap: "There is an earlier draft.", question: "Which draft should I keep?",
      options: [
        { id: "both", label: "Both", consequence: "Keep both drafts.", reversible: true },
        { id: "latest", label: "Latest", consequence: "Delete the earlier draft.", reversible: false },
      ], recommendation: "both",
    }, now);
    store.finishRun(run, { outcome: "parked", reason: `decision:${question}`, now });
    store.holdOwned({ taskRef, ownerKind: "decision", ownerId: String(question), reason: "waiting for an answer", until: null }, now);
    expect(await first.waiting()).toMatchObject({ ask: "answer", question: null, confirmDecision: question });
    expect((await first.answer(question, "latest", "Keep this one.")).status).toBe(400);
    expect(store.getDecision(question)?.state).toBe("open");
    expect(JSON.parse((await first.answer(question, "latest", "Keep this one.", "yes")).body)).toMatchObject({ outcome: "done" });
    const late = await second.answer(question, "both", "Keep everything.");
    expect(late.status).toBe(409);
    expect(JSON.parse(late.body)).toMatchObject({ outcome: "refused", words: expect.stringMatching(/already answered/i) });
    expect(store.getDecision(question)).toMatchObject({ choice: "latest", note: "Keep this one." });
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    store.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
