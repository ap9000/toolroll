/** Console v2 (the task page as one thread with Details, the live home, the
 * Inbox tabs): the layout moved, and every action kept its route, its
 * fields and its step-up. These tests read the page the browser gets and
 * hold the rebuilt view to the server's own forms, then prove the composer's
 * mode grants nothing and the home shows only admitted work. */
import { createTestWorld } from "../test/test-world.js";
import { describe, test, expect, beforeEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Store } from "./store.js";
import { acquire } from "./claim.js";
import { register } from "./runner.js";
import { addApprover, approve, hashPassword, propose } from "./scope.js";
import { TASK_COMPOSER_MODES } from "./serve.js";
import type { BrowserTaskView, BrowserWorkspace } from "./browser-workspace.js";
import type { LeadProviderAnswer } from "./converse.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FormToken } from "./browser/ui/post-form.js";
import { TaskView } from "./browser/views/task-view.js";
import { TaskLeadCard } from "./browser/views/task-view-parts.js";
import { SelectedResult } from "./browser/views/result-view.js";
import { nativePage } from "../test/native-page.js";
import { applyLiveDelta } from "./browser/live-delta.js";

const T0 = new Date("2026-10-01T12:00:00.000Z");

describe("console v2: the thread, Details, the home and the Inbox tabs keep every action as it was", () => {
  const w = createTestWorld({ phases: false, approver: false, serve: false });
  const { url } = w;
  let store: Store;
  let base: string;
  let token: string;
  let evidenceRoot: string;
  let repo: string;
  let other: string;
  let requests: { history: { role: string; text?: string }[] }[];
  let answers: LeadProviderAnswer[];

  const login = async (name = "alex", password = token): Promise<string> => {
    const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };
  const workspace = async (cookie: string, path: string): Promise<BrowserWorkspace> => {
    // A browser's first load, then its JSON read (quiet page visits: neither starts a conversation).
    await (await fetch(url(path), { headers: { cookie } })).text();
    const response = await fetch(url(`${path}${path.includes("?") ? "&" : "?"}format=workspace`), { headers: { cookie } });
    if (response.status !== 200) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response.json() as Promise<BrowserWorkspace>;
  };
  const filed = (id: string, title: string, at: Date, approved = true, where = repo): number => {
    store.createTask({ id, title }, at);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, where, {}, at);
    const proposed = propose(store, { taskId: id, goal: `${title}.`, touches: ["src/"], acceptance: [{ id: "c1", statement: `${title}.`, how: null, evidence: ["check"] }], now: at });
    if (approved) {
      const ok = approve(store, id, "alex", at, proposed.digest, token);
      if (!ok.ok) throw new Error(ok.reason);
    }
    return ref;
  };
  const building = (id: string, title: string, runner: string, where = repo): number => {
    const ref = filed(id, title, T0, true, where);
    const claim = acquire(store, ref, runner, { now: T0, token: `tok-${runner}`, ttlMs: 4 * 3_600_000 });
    if (!claim.ok) throw new Error(claim.reason);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: claim.claim.leaseId, runner, branch: `b/${id}`, worktree: `/w/${id}`, route: authority.stamp, now: T0 });
    store.setRunPhase(run, "agent-running", T0);
    return run;
  };

  beforeEach(async () => {
    ({ store, evidenceRoot } = w);
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    repo = w.dir("console-v2-repo-", true);
    other = w.dir("console-v2-other-", true);
    requests = [];
    answers = [];
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap");
    token = added.token;
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    for (const name of ["builder-1", "builder-2"]) register(store, { name, host: "test", capacity: 2, repos: [repo, other], now: T0, newToken: () => `tok-${name}` });
    await w.boot({
repos: [repo, other], clock: () => T0, chatEnv: {},
      subscriptionChatRunner: async request => {
        requests.push(request as unknown as { history: { role: string; text?: string }[] });
        return { ok: true, answer: answers.shift() ?? { text: "Here.", calls: [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
      },
    });
    base = w.base;

  });

  /** Every form in the rebuilt view body (excluding KDocHeader's overflow menu & WorkPanel sidebar; including interactive Pause-and-steer when live), rendered natively by TaskView. */
  const viewForms = (view: BrowserTaskView): string => {
    const markup = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskView, {
      view,
      csrf: "csrf",
      result: (selected, token, current) => createElement(SelectedResult, { selected, csrf: token, inTask: { current } }),
    })));
    const body = markup
      .replace(/<nav class="k-acts so-task-tools"[\s\S]*?<\/nav>/, "")
      .replace(/<aside[^>]*id="task-activity"[\s\S]*<\/aside>/, "");
    return view.pause == null ? body : `${body}\n<form method="post" action="${view.pause.action}">`;
  };
  const formsOf = (html: string): string[] => [...html.matchAll(/<form\b[^>]*\baction="([^"]+)"/g)].map(match => match[1]!).sort();
  const stepUps = (html: string): number => (html.match(/type="password"/g) ?? []).length;

  test("c3: the rebuilt task page carries exactly the server page's forms and password step-ups, in every state", async () => {
    filed("unscoped", "Plan the export", T0, false);
    const liveRun = building("live", "Export orders", "builder-1");
    // A Claude build that takes live input: Pause and Pause and steer join Stop on both renderings.
    store.markSteerFolderOpened(liveRun, T0);
    store.markLiveInputOpened(liveRun, T0);
    const askRef = filed("asking", "Pick a cache", T0);
    const authority = store.routeAuthorityFor(askRef, "builder");
    if (!authority?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: askRef, leaseId: "l-ask", runner: "builder-2", branch: "b/ask", worktree: "/w/ask", route: authority.stamp, now: T0 });
    store.saveDecision({ run, urgency: "blocking", recap: "Two ways to cache.", question: "Per-user or global?", recommendation: "user",
      options: [{ id: "user", label: "Per-user", consequence: "More state.", reversible: true }, { id: "global", label: "Global", consequence: "Coarser.", reversible: true }] }, T0);
    const doneRef = filed("finished", "Serve smaller images", T0);
    const doneAuthority = store.routeAuthorityFor(doneRef, "builder");
    if (!doneAuthority?.ok) throw new Error("route");
    const doneRun = store.startRun({ taskRef: doneRef, leaseId: "l-done", runner: "builder-1", branch: "b/done", worktree: "/w/done", route: doneAuthority.stamp, now: T0 });
    store.stampRun(doneRun, { scopeDigest: store.getScope("finished")!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(doneRun, { headRevision: "2".repeat(40), handoff: "Images now use responsive sizes." });
    store.finishRun(doneRun, { outcome: "built", committed: true, now: T0 });
    store.setTaskState("finished", "done", T0);
    const cookie = await login();
    for (const id of ["unscoped", "live", "asking", "finished"]) {
      const ssr = nativePage(await (await fetch(url(`/t/${id}`), { headers: { cookie } })).text())
        .replace(/<nav class="k-acts so-task-tools"[\s\S]*?<\/nav>/, "")
        .replace(/<aside[^>]*id="task-activity"[\s\S]*<\/aside>/, "");
      const data = await workspace(cookie, `/t/${id}`);
      const view = data.view as BrowserTaskView;
      expect(view.kind).toBe("task");
      // A live build's Pause sits on the Building card beside milestones, else in the control card (one per page).
      if (id === "live") {
        const control = view.lead.find(block => block.key === "control");
        expect(view.pause ?? (control && "control" in control ? control.control.livePause : null)).toMatchObject({ run: liveRun, state: null });
      }
      if (id === "finished") expect(view.result).toMatchObject({ current: true, selected: { taskId: "finished", build: doneRun } });
      const ssrWithPause = view.pause == null ? ssr : `${ssr}\n<form method="post" action="${view.pause.action}">`;
      const serverForms = formsOf(ssrWithPause);
      expect(serverForms.length).toBeGreaterThan(0);
      const rendered = viewForms(view);
      expect(formsOf(rendered)).toEqual(serverForms);
      const approveAsksPassword = view.approve != null && !view.approve.facts.passwordless && !view.approve.facts.automatic ? 1 : 0;
      if (approveAsksPassword === 1) expect(rendered).toMatch(/Asks for your password\.|remembered/);
      expect(stepUps(rendered)).toBe(stepUps(ssrWithPause));
      expect(approveAsksPassword).toBe(id === "unscoped" ? 1 : 0);
      // The thread starts with the filing.
      expect(view.thread?.[0]?.kind).toBe("filed");
      // The conversation is the thread's: no Ask tab, and the composer posts to /chat for this task.
      expect(view.tabs).toEqual([]);
      expect(data.conversation?.taskId).toBe(id);
    }
    // The open question is answered on the page (a lead block with its form and anchor); the thread, which the work
    // panel shows, says what was asked and links there. No thread entry of any task carries a form.
    const asking = (await workspace(cookie, "/t/asking")).view as BrowserTaskView;
    const question = asking.thread!.find(one => one.key === "questions")!;
    expect(question).toMatchObject({ more: null, link: { href: "#task-questions" } });
    expect(question.text).not.toBe("");
    const answerCard = asking.lead.find(one => one.key === "questions")!;
    const answerHtml = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskLeadCard, { block: answerCard })));
    expect(answerHtml).toContain('id="task-questions"');
    expect(formsOf(answerHtml).length).toBeGreaterThan(0);
    for (const id of ["unscoped", "live", "asking", "finished"]) {
      const one = (await workspace(cookie, `/t/${id}`)).view as BrowserTaskView;
      const renderedTask = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskView, { view: one, csrf: "csrf" })));
      const threadMarkup = /<section[^>]*data-task-thread[\s\S]*?<\/section>/.exec(renderedTask)?.[0] ?? "";
      expect(threadMarkup, `${id} thread`).not.toMatch(/<(?:form|input|button|select|textarea)\b/i);
    }
    // The result is a thread entry with the agent's handoff, and its receipt one tap away.
    const finished = (await workspace(cookie, "/t/finished")).view as BrowserTaskView;
    expect(finished.thread!.find(one => one.kind === "result")).toMatchObject({ title: "Result ready", text: "Images now use responsive sizes.", link: { href: `/t/finished?tab=result&run=${doneRun}` } });
    // A live build is a progress entry in the machine's words, never the model's.
    const live = (await workspace(cookie, "/t/live")).view as BrowserTaskView;
    expect(live.thread!.find(one => one.kind === "progress")).toMatchObject({ title: "Building", text: "Writing the change." });
    // One page per task: the first tab (Plan, or Result once there is one) unless the address names another; the Result
    // tab holds the result itself, its run exact.
    expect(finished.tab).toBe("plan");
    expect(((await workspace(cookie, "/t/finished?tab=activity")).view as BrowserTaskView).tab).toBe("activity");
    expect(((await workspace(cookie, "/t/finished?tab=attempts")).view as BrowserTaskView).tab).toBe("attempts");
    expect(finished.result).toMatchObject({ current: true, selected: { build: doneRun }, attempts: [{ href: `/t/finished?tab=result&run=${doneRun}`, current: true }] });
    expect(((await workspace(cookie, "/t/finished?tab=result")).view as BrowserTaskView).tab).toBe("result");
    expect(((await workspace(cookie, "/t/finished?tab=plan")).view as BrowserTaskView).tab).toBe("plan");
    // The latest result named by its run is still the current one (the header keeps its forms; never twice).
    expect(((await workspace(cookie, `/t/finished?tab=result&run=${doneRun}`)).view as BrowserTaskView).result).toMatchObject({ current: true, selected: { build: doneRun } });
    // A run that isn't this task's result, or isn't a run at all, is no result of it: never the latest instead.
    for (const bad of [`run=${liveRun}`, "run=999", "run=abc"]) expect((await fetch(url(`/t/finished?tab=result&${bad}`), { headers: { cookie }, redirect: "manual" })).status).toBe(404);
    // Its result's forms come back to this tab, never to the review page.
    expect(finished.result!.selected.panel?.attributes["data-result-param"]).toBe("section");
    // ⋯ More actions: each secondary act once, Danger last, nothing a ceremony.
    const groups = (finished.more ?? []).map(one => one.group);
    expect(groups).toEqual([...groups].sort((a, b) => ["work", "share", "danger"].indexOf(a) - ["work", "share", "danger"].indexOf(b)));
    expect(finished.more).toContainEqual({ group: "share", label: "Copy link", kind: "copy" });
    expect((finished.more ?? []).every(one => one.kind !== "post" || !/approve|confirm|cancel|complete/.test(one.action))).toBe(true);
    // Built again: only the newer build is the task's result, so the picker offers only it, and the older one's address
    // is no result of it (the picker and the page agree).
    const againAuthority = store.routeAuthorityFor(doneRef, "builder");
    if (!againAuthority?.ok) throw new Error("route");
    const again = store.startRun({ taskRef: doneRef, leaseId: "l-done-2", runner: "builder-1", branch: "b/done-2", worktree: "/w/done-2", route: againAuthority.stamp, now: T0 });
    store.stampRun(again, { scopeDigest: store.getScope("finished")!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(again, { headRevision: "3".repeat(40), handoff: "Images now use responsive sizes, again." });
    store.finishRun(again, { outcome: "built", committed: true, now: T0 });
    const twice = (await workspace(cookie, "/t/finished")).view as BrowserTaskView;
    expect(twice.result?.attempts.map(one => one.href)).toEqual([`/t/finished?tab=result&run=${again}`]);
    // The older result of this very task: the stale-result refusal the old result page said, now on the one view.
    const stale = await fetch(url(`/t/finished?tab=result&run=${doneRun}`), { headers: { cookie }, redirect: "manual" });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("Result changed");
  });

  test("a build whose repair turn is the live run is still running: the work panel names the build and reads it live", async () => {
    const build = building("mending", "Mend the export", "builder-1");
    const held = store.getRun(build)!;
    const authority = store.routeAuthorityFor(held.taskRef, "repair");
    if (!authority?.ok) throw new Error("route");
    const admitted = store.admitRepair({ taskRef: held.taskRef, leaseId: held.leaseId, runner: "builder-1", branch: "b/mending", worktree: "/w/mending",
      provider: authority.stamp.provider, parentRun: build, route: authority.stamp, now: T0 });
    if (!admitted.ok) throw new Error(admitted.problem);
    const cookie = await login();
    const mending = (await workspace(cookie, "/t/mending")).view as BrowserTaskView;
    // The repair turn is no build of its own: the panel stays on the build it mends, and that build is not finished.
    expect(mending.work).toMatchObject({ run: build, live: true });
    expect(mending.work!.transcript).toBe(`/r/${build}?fragment=transcript&shape=records`);
    // What the box offers follows the attempt's current turn (the repair), not the transcript's run.
    expect(mending.steering).toMatchObject({ steer: null, controls: { send: null, words: expect.stringContaining("reads no notes now") } });
    // Once both end, the same build reads as a record.
    store.finishRun(admitted.runId, { outcome: "built", committed: true, now: T0 });
    store.finishRun(build, { outcome: "failed", committed: false, now: T0 });
    const ended = (await workspace(cookie, "/t/mending")).view as BrowserTaskView;
    expect(ended.work).toMatchObject({ run: build, live: false });
  });

  test("c3: the composer's mode is fixed server words for one turn; it never stands in for a confirmation", async () => {
    filed("t1", "Fix the export", T0);
    const cookie = await login();
    const data = await workspace(cookie, "/t/t1");
    const chat = data.conversation!;
    const send = (fields: Record<string, string>) => w.postTo("/chat", { cookie, origin: base, accept: "application/json" }, { csrf: data.csrf, request: "a".repeat(32), "request-session": String(chat.sessionId), ...fields });
    // An unknown mode, a repeated mode, or a mode outside a task is refused before anything starts.
    expect((await send({ task: "t1", message: "hi", mode: "merge" })).status).toBe(400);
    const twice = new URLSearchParams({ csrf: data.csrf, task: "t1", message: "hi", request: "b".repeat(32), "request-session": String(chat.sessionId), mode: "plan" });
    twice.append("mode", "answer");
    expect((await fetch(url("/chat"), { method: "POST", headers: { cookie, origin: base, accept: "application/json" }, body: twice, redirect: "manual" })).status).toBe(400);
    expect((await send({ message: "hi", mode: "build" })).status).toBe(400);
    expect(store.recentLeadTurns("alex", 10)).toHaveLength(0);
    // A valid mode starts the same turn, with the mode's words in its hidden context only.
    const proposalsBefore = store.listCoordinatorProposals({ repos: [repo, other], states: ["pending", "confirmed", "refused"], limit: 50 }).length;
    expect((await send({ task: "t1", message: "Exact matches first, please.", mode: "build" })).status).toBe(202);
    for (let i = 0; i < 200 && store.liveLeadTurnFor("alex") !== null; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const said = JSON.stringify(requests.at(-1)!.history);
    expect(said).toContain(TASK_COMPOSER_MODES.build);
    const after = await workspace(cookie, "/t/t1");
    expect(after.conversation!.messages.map(one => one.text)).toEqual(["Exact matches first, please.", "Here."]);
    expect(after.conversation!.messages[0]!.text).not.toContain("operator chose");
    // Nothing was filed, revised or approved by sending.
    expect(store.listCoordinatorProposals({ repos: [repo, other], states: ["pending", "confirmed", "refused"], limit: 50 }).length).toBe(proposalsBefore);
    expect(store.taskFamilyOf("t1", [repo, other], false)?.versions).toHaveLength(1);
  });

  test("Work shows each admitted running and waiting task; work outside the admitted projects stays out, and a restricted member is refused /chat", async () => {
    building("mine", "Export orders", "builder-1");
    building("theirs", "Rotate keys", "builder-2", other);
    filed("waiting", "Show the balance", T0, false);
    const cookie = await login();
    const work = (await workspace(cookie, "/")).view as Extract<BrowserWorkspace["view"], { kind: "work" }>;
    expect(work.kind).toBe("work");
    expect(work.list.tabs.find(one => one.key === "running")!.count).toBe(2);
    expect(work.list.tabs.find(one => one.key === "needs-you")!.count).toBe(1);
    expect(work.list.rows.filter(one => one.status.label === "Building").map(one => one.id).sort()).toEqual(["mine", "theirs"]);
    expect(work.list.rows.find(one => one.id === "waiting")?.status.label).toBe("Needs you");
    expect(JSON.stringify(work)).not.toMatch(/\$\d/);
    // Work outside this installation's projects never appears, nor counts.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "console-v2-outside-")));
    try {
      register(store, { name: "builder-3", host: "test", capacity: 1, repos: [outside], now: T0, newToken: () => "tok-builder-3" });
      building("elsewhere", "Somebody else's work", "builder-3", outside);
      const again = (await workspace(cookie, "/")).view as Extract<BrowserWorkspace["view"], { kind: "work" }>;
      expect(again.list.rows.filter(one => one.status.label === "Building").map(one => one.id).sort()).toEqual(["mine", "theirs"]);
      expect(again.list.rows.some(one => one.id === "elsewhere")).toBe(false);
      expect(again.list.tabs.find(one => one.key === "running")!.count).toBe(2);
    } finally { rmSync(outside, { recursive: true, force: true }); }
    // A project-restricted member has no lead chat: the refusal is unchanged.
    const minted = store.mintInvite("approver", "alex", T0, undefined, [repo]);
    expect(store.admitInviteAttempt(minted.token, T0)).not.toBeNull();
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "sam", credentialHash: hashPassword("sam-member-password") }, T0).ok).toBe(true);
    const samCookie = await login("sam", "sam-member-password");
    const refused = await fetch(url("/chat?format=workspace"), { headers: { cookie: samCookie } });
    expect(refused.status).toBe(403);
    expect("home" in (await refused.json() as Record<string, unknown>)).toBe(false);
  });

  test("the retired Inbox lands on Home, which holds what needs you and what runs (docs/plans/plain-toolroll.md P1.4)", async () => {
    filed("waiting", "Show the balance", T0, false);
    building("mine", "Export orders", "builder-1");
    const cookie = await login();
    const moved = await fetch(url("/inbox?tab=running"), { headers: { cookie }, redirect: "manual" });
    expect([moved.status, moved.headers.get("location")]).toEqual([301, "/"]);
    const home = await (await fetch(url("/"), { headers: { cookie } })).text();
    expect(home).toContain("Show the balance");
    expect(home).toContain("Export orders");
  });

  test("a result page's workspace read carries its result panel once: in the view, never again in the page string", async () => {
    const ref = filed("shipped", "Serve smaller images", T0);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: "l-shipped", runner: "builder-1", branch: "b/shipped", worktree: "/w/shipped", route: authority.stamp, now: T0 });
    store.stampRun(run, { scopeDigest: store.getScope("shipped")!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "2".repeat(40), handoff: "Images now use responsive sizes." });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.setTaskState("shipped", "done", T0);
    const cookie = await login();
    const strings = (value: unknown): string[] => typeof value === "string" ? [value]
      : Array.isArray(value) ? value.flatMap(strings) : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
    const timesIn = (all: string[], part: string): number => all.reduce((sum, one) => sum + one.split(part).length - 1, 0);
    for (const path of ["/t/shipped?tab=result", `/t/shipped?tab=result&run=${run}`, "/t/shipped"]) {
      const data = await workspace(cookie, path);
      const view = data.view as BrowserTaskView;
      const panel = view.result!.selected.panel!;
      expect(panel.attributes["data-result-panel"]).toBe("");
      // Each tab's structured view, the feedback section and the history: present cleanly in structured workspace data.
      expect(panel.summary.details.runId).toBe(run);
      expect(panel.changes).toBeDefined();
      expect(panel.checks).toBeDefined();
      expect(panel.request?.runId).toBe(run);
      const all = strings(data);
      expect(timesIn(all, panel.outcome), path).toBeGreaterThanOrEqual(1);
    }
    // A browser without script still reads the whole result on the document, under the task's own page.
    const page = await (await fetch(url("/t/shipped?tab=result"), { headers: { cookie } })).text();
    const fallback = nativePage(page).replace(/<script type="application\/json" id="standing-orders-workspace-data"[^>]*>[\s\S]*?<\/script>/, "");
    expect(fallback.split('data-result-task="shipped"').length - 1).toBe(1);
    expect(fallback.split("data-result-panel").length - 1).toBe(1);
    // In the app's order (review finding 3): the outcome, the result under it, then the steps folded.
    const outcomeAt = fallback.indexOf("data-task-outcome"), resultAt = fallback.indexOf("data-result-panel"), stepsAt = fallback.indexOf("data-task-steps");
    expect(outcomeAt).toBeGreaterThan(-1);
    expect(outcomeAt).toBeLessThan(resultAt);
    expect(resultAt).toBeLessThan(stepsAt);
    expect(fallback).toMatch(/data-task-steps="folded"[\s\S]*<summary>Plan and steps<\/summary>/);
    expect(fallback.slice(stepsAt)).not.toContain("data-result-panel");
  });

  test("chat landing omits dead home, landing catchUp and RESULT_REVIEW_SCRIPT, keeps ?project= catchUp and ?result= review script, and stops resyncing on off-crew archived task-state", async () => {
    const ref = filed("shipped", "Serve smaller images", T0);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: "l-shipped", runner: "builder-1", branch: "b/shipped", worktree: "/w/shipped", route: authority.stamp, now: T0 });
    store.stampRun(run, { scopeDigest: store.getScope("shipped")!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "2".repeat(40), handoff: "Images now use responsive sizes." });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.setTaskState("shipped", "done", T0);
    building("live-a", "Export orders", "builder-1");
    const cookie = await login();

    // /chat landing: no dead home, no landing catchUp, no RESULT_REVIEW_SCRIPT, not scripted.
    const landingHtml = await (await fetch(url("/chat"), { headers: { cookie, accept: "text/html" } })).text();
    expect(landingHtml).not.toContain("standing-orders:review-draft:");
    const landingWs = await workspace(cookie, "/chat");
    expect("home" in landingWs).toBe(false);
    expect(landingWs.catchUp).toBeNull();
    expect(landingWs.scripted).toBeUndefined();
    expect(landingWs.refreshSeconds).toBe(10);

    // live-delta on the real /chat workspace no longer resyncs on an off-crew archived task-state (scoped needsYou).
    const scopedChatWs: BrowserWorkspace = {
      ...landingWs,
      needsYou: { count: 0, saturated: false, scope: repo, label: "0 need you", href: `/?project=${encodeURIComponent(repo)}&view=needs-you` },
    };
    const offCrew = applyLiveDelta(scopedChatWs, {
      kind: "task-state",
      tasks: [{ taskId: "t-unrelated", rootId: "t-unrelated", repo: other, project: "other", state: "cancelled", archived: true, updatedAt: T0.toISOString() }],
    }, { room: "workspace", at: "v1:99" });
    expect(offCrew.patched).toBe(true);
    if (offCrew.patched) {
      expect(offCrew.changed).toBe(false);
      expect(offCrew.workspace.liveRevision).toBe("v1:99");
    }

    // ?project= lens STILL keeps assignmentCatchUp brief.
    const projectWs = await workspace(cookie, `/chat?project=${encodeURIComponent(repo)}`);
    expect(projectWs.catchUp?.brief).not.toBeNull();

    // ?task=&result= STILL injects RESULT_REVIEW_SCRIPT when a result panel is open.
    const resultChatHtml = await (await fetch(url(`/chat?task=shipped&result=${run}`), { headers: { cookie, accept: "text/html" } })).text();
    expect(resultChatHtml).toContain("standing-orders:review-draft:");
  });
});
