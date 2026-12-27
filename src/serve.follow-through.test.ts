/** Follow-through through the console: the task page shows it, an approver's forms act on it, and a form can't reach
 * another task's finding. Starting a repair lands on its draft, whose plan still needs approving. */
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Server } from "node:http";
import type { BrowserTaskView } from "./browser-workspace.js";
import { TaskView } from "./browser/views/task-view.js";
import { findingsOfTask, sendFinding } from "./findings.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { T0, workspaceOf } from "../test/serve-kit.js";

let store: Store, server: Server, base: string, evidenceRoot: string, repo: string, token: string, cookie: string;

async function login(): Promise<string> {
  const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token }), redirect: "manual" });
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}
const page = async (path: string) => workspaceOf(await (await fetch(`${base}${path}`, { headers: { cookie } })).text());
const post = async (path: string, fields: Record<string, string>) => {
  const { csrf } = await page("/t/t-1");
  return fetch(`${base}${path}`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...fields }).toString(), redirect: "manual" });
};
const task = (id: string) => { store.createTask({ id, title: `Work ${id}` }, T0); store.placeTask(store.refFor("built-in", id, "ours").id, repo); };

beforeEach(async () => {
  store = openStore(":memory:");
  evidenceRoot = mkdtempSync(join(tmpdir(), "so-ft-ev-"));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "so-ft-repo-")));
  execFileSync("git", ["init", "-q", repo]);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap failed");
  token = alex.token;
  server = createDecisionServer({ store, evidenceRoot, repos: [repo], clock: () => new Date() });
  base = await listenLocal(server);
  cookie = await login();
  task("t-1");
  task("t-2");
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const dir of [evidenceRoot, repo]) rmSync(dir, { recursive: true, force: true });
});

test("a person sends a finding from the task page, it shows there as text, and they close it", async () => {
  const sent = await post("/t/t-1/follow-through", { act: "send", note: "<img src=x> the cache never clears", file: "src/a.ts", line: "3" });
  expect(sent.status).toBe(303);
  const [finding] = findingsOfTask(store, "t-1");
  expect(finding).toMatchObject({ source: "person", sentBy: "alex", file: "src/a.ts", line: 3, state: "open" });
  const view = (await page("/t/t-1")).view as BrowserTaskView;
  const section = view.sections.find(one => one.id === "findings")!;
  expect(section.open).toBe(true);
  expect(section.content.kind).toBe("findings");
  if (section.content.kind === "findings") {
    expect(section.content.items[0]?.line).toContain("<img src=x>");
  }
  expect((await post("/t/t-1/follow-through", { act: "close", finding: String(finding!.id), round: "99", note: "stale" })).status).toBe(409);
  expect((await post("/t/t-1/follow-through", { act: "close", finding: String(finding!.id), round: "1", note: "fixed elsewhere" })).status).toBe(303);
  expect(findingsOfTask(store, "t-1")[0]?.state).toBe("closed");
});

test("a form can't reach another task's finding or a result it doesn't own", async () => {
  const other = sendFinding(store, { taskId: "t-2", source: "person", by: "alex", summary: "not yours" }, T0);
  if (!other.ok) throw new Error(other.message);
  expect((await post("/t/t-1/follow-through", { act: "close", finding: String(other.id), round: "1", note: "x" })).status).toBe(409);
  expect(findingsOfTask(store, "t-2")[0]?.state).toBe("open");
  expect((await post("/t/t-1/follow-through", { act: "repair", run: "4242" })).status).toBe(409);
  expect((await post("/t/t-1/follow-through", { act: "nonsense" })).status).toBe(409);
});

test("a project-limited person can't pull another project's review or failed check into their own task", async () => {
  const hidden = realpathSync(mkdtempSync(join(tmpdir(), "so-ft-hidden-")));
  try {
    const lim = addApprover(store, "lim", T0, { name: "alex", token });
    if (!lim.ok) throw new Error("lim");
    store.createTask({ id: "t-hidden", title: "Hidden" }, T0);
    const ref = store.refFor("built-in", "t-hidden", "ours");
    store.placeTask(ref.id, hidden);
    const run = store.startRun({ taskRef: ref.id, leaseId: "h", runner: "r", branch: "x", worktree: "/w", now: T0, route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at) VALUES (?, 't-hidden', ?, 'reviewed', ?, ?)").run(run, hidden, JSON.stringify({ version: 1, findings: [{ severity: "LOW", file: "secret.ts", line: 1, scenario: "the hidden project's words" }] }), T0.toISOString());
    expect(store.setAccountProjects("lim", [repo], "alex", T0)).toEqual({ ok: true });
    const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "lim", token: lim.token }), redirect: "manual" });
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const refused = await post("/t/t-1/follow-through", { act: "send", pointer: `${run}:1` });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("on this task");
    expect(findingsOfTask(store, "t-1")).toEqual([]);
  } finally { rmSync(hidden, { recursive: true, force: true }); }
});

test("a finished task in a project the person can't reach isn't on their task's page: not as a wait, not by name", async () => {
  const hidden = realpathSync(mkdtempSync(join(tmpdir(), "so-ft-wait-")));
  try {
    const lim = addApprover(store, "lim", T0, { name: "alex", token });
    if (!lim.ok) throw new Error("lim");
    for (const [id, title, where] of [["t-gone", "Quiet merger", hidden], ["t-first", "Listing page", repo], ["t-both", "Checkout", repo]] as const) {
      store.createTask({ id, title }, T0);
      store.placeTask(store.refFor("built-in", id, "ours").id, where);
    }
    for (const on of ["t-gone", "t-first"]) expect(store.addEdge("t-both", on)).toEqual({ ok: true });
    store.handle.prepare("UPDATE task SET state = 'done' WHERE id = 't-gone'").run();
    expect(store.setAccountProjects("lim", [repo], "alex", T0)).toEqual({ ok: true });
    const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "lim", token: lim.token }), redirect: "manual" });
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const both = await page("/t/t-both");
    expect(both.view).toMatchObject({ waitsFor: [{ text: "Waits for ", href: null }, { text: "Listing page", href: "/t/t-first" }] });
    for (const secret of ["t-gone", "Quiet merger", "another project", "restricted task", hidden]) expect(JSON.stringify(both)).not.toContain(secret);
  } finally { rmSync(hidden, { recursive: true, force: true }); }
});

test("a family that spans a project the person can't reach: no follow-through section, and every act is refused", async () => {
  const hidden = realpathSync(mkdtempSync(join(tmpdir(), "so-ft-family-")));
  try {
    const lim = addApprover(store, "lim", T0, { name: "alex", token });
    if (!lim.ok) throw new Error("lim");
    // The family reader keeps a family in one project today (store.ts taskFamilyOf), so a family spanning two is
    // modelled here: t-1 (in the person's project) with a version in a project they can't reach. The gate must not
    // lean on that invariant.
    store.createTask({ id: "t-root", title: "Root" }, T0);
    store.placeTask(store.refFor("built-in", "t-root", "ours").id, hidden);
    const real = store.taskFamilyOf.bind(store);
    vi.spyOn(store, "taskFamilyOf").mockImplementation((id, admitted, unplaced) => {
      const family = real(id, admitted, unplaced);
      if (family === null || id !== "t-1") return family;
      return { ...family, versions: [...family.versions, { ...family.versions[0]!, id: "t-root" }] };
    });
    expect(store.taskFamilyOf("t-1", null, true)?.versions.map(one => one.id).sort()).toEqual(["t-1", "t-root"]);
    const finding = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "the cache never clears" }, T0);
    if (!finding.ok) throw new Error(finding.message);
    expect(store.setAccountProjects("lim", [repo], "alex", T0)).toEqual({ ok: true });
    const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "lim", token: lim.token }), redirect: "manual" });
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const view = (await page("/t/t-1")).view as BrowserTaskView;
    expect(view.sections.find(one => one.id === "findings")).toBeUndefined();
    const acts: Record<string, string>[] = [
      { act: "send", note: "x" }, { act: "resend", finding: String(finding.id) }, { act: "close", finding: String(finding.id), note: "x" },
      { act: "repair", run: "1" }, { act: "save-evidence", run: "1" }, { act: "rerun-evidence" },
      { act: "failing-first-on" }, { act: "failing-first-off" }, { act: "mark", capture: "1", label: "exhausted" },
    ];
    for (const fields of acts) expect((await post("/t/t-1/follow-through", fields)).status, fields.act).toBe(403);
    expect(findingsOfTask(store, "t-1")).toMatchObject([{ state: "open" }]);
    expect(findingsOfTask(store, "t-1")).toHaveLength(1);
  } finally { rmSync(hidden, { recursive: true, force: true }); }
});

test("the handover note reads on the task page", async () => {
  sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "the cache never clears" }, T0);
  const view = (await page("/t/t-1")).view as BrowserTaskView;
  expect(view.sections.find(one => one.id === "handover-note")?.content).toMatchObject({
    kind: "handover-note",
    text: expect.stringContaining("Next action: Answer 1 open finding."),
  });
});

test("finding actions expose close+note and resend contracts by state (including answered findings) and never post prose as act", async () => {
  const fOpen = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "open issue" }, T0);
  const fAccepted = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "accepted issue" }, T0);
  const fRejected = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "rejected issue" }, T0);
  const fHeld = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "held issue" }, T0);
  const fClosed = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "closed issue" }, T0);
  if (!fOpen.ok || !fAccepted.ok || !fRejected.ok || !fHeld.ok || !fClosed.ok) throw new Error("send failed");
  store.handle.prepare("UPDATE finding SET state = 'accepted' WHERE id = ?").run(fAccepted.id);
  store.handle.prepare("UPDATE finding SET state = 'rejected' WHERE id = ?").run(fRejected.id);
  store.handle.prepare("UPDATE finding SET state = 'with-person' WHERE id = ?").run(fHeld.id);
  store.handle.prepare("UPDATE finding SET state = 'closed', closed_by = 'alex', closed_note = 'done', closed_at = ? WHERE id = ?").run(T0.toISOString(), fClosed.id);

  const view = (await page("/t/t-1")).view as BrowserTaskView;
  const html = renderToStaticMarkup(createElement(TaskView, { view, details: false }));
  const formsFor = (id: number) => [...html.matchAll(/<form\b[\s\S]*?<\/form>/g)]
    .map(m => m[0])
    .filter(form => form.includes(`name="finding" value="${id}"`));
  const actsOf = (id: number) => formsFor(id).map(form => /name="act" value="([^"]*)"/.exec(form)?.[1] ?? "");

  // Every form's act must be a valid route verb, never prose.
  for (const id of [fOpen.id, fAccepted.id, fRejected.id, fHeld.id, fClosed.id]) {
    for (const act of actsOf(id)) expect(["close", "resend"]).toContain(act);
  }
  expect(actsOf(fOpen.id)).toEqual(["close"]);
  expect(actsOf(fAccepted.id)).toEqual(["close", "resend"]);
  expect(actsOf(fRejected.id)).toEqual(["close", "resend"]);
  expect(actsOf(fHeld.id)).toEqual(["close"]);
  expect(actsOf(fClosed.id)).toEqual([]);
  // Close forms require a note field.
  for (const id of [fOpen.id, fAccepted.id, fRejected.id, fHeld.id]) {
    const closeForm = formsFor(id).find(form => form.includes('name="act" value="close"'))!;
    const noteInput = [...closeForm.matchAll(/<input\b[^>]*>/g)].map(m => m[0]).find(tag => tag.includes('name="note"')) ?? "";
    expect(noteInput).toContain("required");
  }

  // Submitting resend and close against the real server works; empty close note is refused.
  expect((await post("/t/t-1/follow-through", { act: "resend", finding: String(fAccepted.id) })).status).toBe(303);
  expect(findingsOfTask(store, "t-1").find(one => one.id === fAccepted.id)).toMatchObject({ state: "open", rounds: 2 });
  expect((await post("/t/t-1/follow-through", { act: "close", finding: String(fRejected.id), round: "1", note: "   " })).status).toBe(409);
  expect((await post("/t/t-1/follow-through", { act: "close", finding: String(fRejected.id), round: "1", note: "verified against code" })).status).toBe(303);
  expect(findingsOfTask(store, "t-1").find(one => one.id === fRejected.id)?.state).toBe("closed");

  // When only an answered finding remains non-closed, the findings section stays open for decision.
  for (const id of [fOpen.id, fAccepted.id, fHeld.id]) {
    store.handle.prepare("UPDATE finding SET state = 'closed', closed_by = 'alex', closed_note = 'done', closed_at = ? WHERE id = ?").run(T0.toISOString(), id);
  }
  const fOnlyAnswered = sendFinding(store, { taskId: "t-1", source: "person", by: "alex", summary: "only answered" }, T0);
  if (!fOnlyAnswered.ok) throw new Error("send failed");
  store.handle.prepare("UPDATE finding SET state = 'accepted' WHERE id = ?").run(fOnlyAnswered.id);
  const answeredView = (await page("/t/t-1")).view as BrowserTaskView;
  expect(answeredView.sections.find(one => one.id === "findings")?.open).toBe(true);
});
