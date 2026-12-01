/**
 * The console server: the workspace — one navigation shell, Work views and
 * one truthful status projection.
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Server } from "node:http";
import { openStore, type Store } from "./store.js";
import { acquire, release } from "./claim.js";
import { register } from "./runner.js";
import { addApprover, approve, hashPassword, propose } from "./scope.js";
import { storeEvidence } from "./evidence.js";
import { createDecisionServer, earlierVersionsWords } from "./serve.js";
import { assignmentOf } from "./assignment.js";
import { Window } from "happy-dom";
import { presented, workListOf, workspaceOf, sealScopeFixture } from "../test/serve-kit.js";
import { handoffBytes } from "../test/handoff-fixture.js";
import type { BrowserWorkspace } from "./browser-workspace.js";
import { workIndexPage } from "./work-index.js";
import { drawnPage } from "../test/native-page.js";

describe("workspace package 1: one navigation shell, Work views, and one truthful status projection", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let root: string;
  let alpha: string;
  let beta: string;
  let approverToken: string;
  const now = new Date("2026-09-13T12:00:00.000Z");
  const memberPassword = "member-password-1234";
  const url = (path: string): string => `${base}${path}`;
  const login = async (name = "alex", token = approverToken): Promise<string> => {
    const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };
  // The page as a browser with script first paints it: the server's drawing of the workspace (the React view every
  // signed-in browser renders), beside its data. (M3 made the no-script copy the bare view, without the shell.)
  const page = async (cookie: string, path: string): Promise<string> => drawnPage(await (await fetch(url(path), { headers: { cookie } })).text());
  const csrfOf = (html: string): string => /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] ?? "";
  const openProject = async (cookie: string, path: string): Promise<void> => {
    const csrf = csrfOf(await page(cookie, "/projects"));
    const response = await fetch(url("/projects/open"), { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, path, return: "/tasks" }), redirect: "manual" });
    expect(response.status).toBe(303);
  };
  /** The switcher's session-only pick — the one project verb a
   * project-scoped account may use. */
  const selectProject = async (cookie: string, path: string): Promise<void> => {
    const csrf = csrfOf(await page(cookie, "/projects"));
    const response = await fetch(url("/projects/select"), { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, path, return: "/tasks" }), redirect: "manual" });
    expect(response.status).toBe(303);
  };
  const seedTask = (id: string, title: string, repo: string): number => {
    store.createTask({ id, title }, new Date(now.getTime() - 3_600_000));
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    return ref;
  };
  /** A finished built run with the verdict the plane would have stored. */
  const finished = (id: string, title: string, repo: string, verdict: { verdict: "verified" | "attested" | "short" | "refuted"; reasons: string[] } | null, extra: { accept?: string; publication?: { pr: number; remote?: string } } = {}): { ref: number; run: number } => {
    const ref = seedTask(id, title, repo);
    sealScopeFixture(store, id, approverToken, `do ${title}`);
    const run = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "night-shift-1", provider: "claude", branch: `standing-orders/${id}`, worktree: `/pool/${id}`, now: new Date(now.getTime() - 1_800_000), ...presented(store, ref, "builder") });
    storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n", "utf8"), "git diff --no-ext-diff 0000..HEAD (exit 0)", now, { captureStatus: "ok" });
    storeEvidence(store, root, run, "handoff", "handoff.json", handoffBytes(run, { conclusion: `Finished ${title}.`, changes: [], verification: [], followUps: [] }), "composed at completion", now);
    store.finishRun(run, { outcome: "built", committed: true, now: new Date(now.getTime() - 1_200_000) });
    if (verdict !== null) store.saveProofVerdict(run, verdict.verdict, verdict.reasons, now);
    store.setTaskState(id, "done", new Date(now.getTime() - 1_200_000));
    if (extra.accept !== undefined) store.acceptProof(run, "alex", extra.accept, now);
    if (extra.publication !== undefined) {
      const publication = store.createPublicationIntent({ run, taskRef: ref, githubRepo: "owner/repo", remote: "origin", base: "main", head: `standing-orders/${id}`, headSha: "a".repeat(40), bodyHash: "b".repeat(64), draft: false }, now);
      store.markPublicationPushed(publication, now);
      store.markPublicationOpened(publication, extra.publication.pr, `https://github.com/owner/repo/pull/${extra.publication.pr}`, now);
      if (extra.publication.remote !== undefined) store.recordPublicationRemoteState(publication, extra.publication.remote, now);
    }
    return { ref, run };
  };
  // A status line, or a result's shared headline (task-status.ts), which replaces its status line.
  const statusOf = (html: string): { token: string; label: string }[] =>
    [...html.matchAll(/<span class="status-line" data-work-status="([^"]+)" data-tone="[a-z]+"><i class="status-dot" aria-hidden="true"><\/i><span class="status-label">([^<]+)<\/span>|<h2 class="status-headline" data-work-status="([^"]+)"><i aria-hidden="true"><\/i>([^<]+)<\/h2>/g)]
      .map(m => ({ token: (m[1] ?? m[3]) as string, label: (m[2] ?? m[4]) as string }));
  // Work's rows as drawn (work-view.tsx): each task's row and the word its chip says (the ask, under Needs you); its
  // shared status token and headline (task-status.ts) are the page's own data for that row, the one projection both read.
  const rowsOf = (html: string): { id: string; token: string; label: string; chip: string }[] => {
    const data = new Map(workListOf(workspaceOf(html)).rows.map(row => [row.id, row]));
    // (A first-run step left, `setup:…`, rides the list too: it is no task.)
    return [...html.matchAll(/<div data-row="([^"]+)"[^>]*class="so-work-row[^"]*">[\s\S]*?<span class="k-chip[^"]*">([^<]+)<\/span>/g)]
      .filter(m => !(m[1] as string).startsWith("setup:")).map(m => ({ id: m[1] as string, token: data.get(m[1] as string)?.status.token ?? "", label: data.get(m[1] as string)?.status.label ?? "", chip: m[2] as string }));
  };
  // Work's views as drawn (work-view.tsx: Needs you, All, Running, Queued, Done = the Complete view), with Ready (an
  // address, its count the list's own) and, on the Complete view, Archived.
  const countsOf = (html: string): Record<string, number> => {
    const shown = Object.fromEntries([...(/<nav class="k-seg" aria-label="Show">(.*?)<\/nav>/s.exec(html)?.[1] ?? "").matchAll(/>([A-Za-z ]+)<span class="k-count[^"]*">(\d+)<\/span>/g)]
      .map(m => [m[1] === "Done" ? "Complete" : m[1] as string, Number(m[2])]));
    if (Object.keys(shown).length === 0) return shown;
    const ready = workListOf(workspaceOf(html)).tabs.find(tab => tab.key === "ready");
    const archived = /<a href="\/\?view=archived[^"]*">Archived tasks · (?:<!-- -->)?(\d+)<\/a>/.exec(html)?.[1];
    return { ...shown, ...(ready === undefined ? {} : { Ready: ready.count }), ...(archived === undefined ? {} : { Archived: Number(archived) }) };
  };
  /** A result's status card as drawn (result-view.tsx): the task's status marker and its headline. */
  const resultMarksOf = (html: string): { token: string | undefined; label: string | undefined }[] =>
    [...html.matchAll(/<[a-z]+ [^>]*aria-label="Result status"[^>]*>/g)].map(m => ({ token: /data-work-status="([^"]+)"/.exec(m[0])?.[1], label: /data-headline="([^"]+)"/.exec(m[0])?.[1] }));
  /** A project's own page's live and queued counts (its peek, projectFamilyPeek), as words. */
  const peekOf = async (cookie: string, project: string): Promise<string> =>
    (/<h3 id="p-now">Now<\/h3>([\s\S]*?)<\/section>/.exec(await page(cookie, `/projects/${basename(project)}`))?.[1] ?? "").replace(/<[^>]*>/g, "");
  /** The Needs-you count the shell's rail wears on Work (shell.tsx), or null when it wears none. */
  const railNeedsOf = (html: string): string | null =>
    /<a class="so-nav" href="\/"[^>]*>(?:(?!<\/a>)[\s\S])*?<span class="so-nav-l">Work<\/span><span class="k-count[^"]*"[^>]*data-needs-count="true">(\d+)<\/span>/.exec(html)?.[1] ?? null;
  /** Which views list each task (the old row's data-work-views): the Work views' own pages, read whole. */
  const viewsOf = async (cookie: string, query = ""): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {};
    for (const view of ["all", "needs-you", "ready", "running", "queued", "completed"]) {
      for (const row of rowsOf(await page(cookie, `/?view=${view}${query}`))) (out[row.id] ??= []).push(view);
    }
    return out;
  };

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "so-workspace-1-")));
    alpha = join(root, "alpha");
    beta = join(root, "beta");
    mkdirSync(alpha);
    mkdirSync(beta);
    // Opening a project requires a repository, not merely a configured path.
    const { execSync } = await import("node:child_process");
    execSync("git init -q", { cwd: alpha });
    execSync("git init -q", { cwd: beta });
    store = openStore(":memory:");
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now);
    const added = addApprover(store, "alex", now);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
    server = createDecisionServer({ store, evidenceRoot: root, repos: [alpha, beta], clock: () => now });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("Start a builder speaks for the task it came from, and the first-run step for the first task's project", async () => {
    // Builder only in alpha; the only task in beta; All projects: the step is not done (alpha is not that task's project).
    const ref = seedTask("t-beta", "Beta work", beta);
    sealScopeFixture(store, "t-beta", approverToken, "Beta work");
    void ref;
    register(store, { name: "alpha-worker", host: "here", capacity: 1, repos: [alpha], now, newToken: () => "alpha-token" });
    const cookie = await login();
    const chat = workspaceOf(await page(cookie, "/chat"));
    expect(chat.firstRun?.steps.find(one => one.key === "builder")).toMatchObject({ done: false });
    // Home links the first-run steps until the first result; the welcome's Project step reads the same builder fact.
    expect((workspaceOf(await page(cookie, "/")).view as { setup?: string | null }).setup).toBe("/welcome");
    const welcome = await page(cookie, "/welcome");
    expect(welcome).toContain('data-step="project" data-done="0"');
    expect(welcome).toContain("2 projects added. Tasks can&#x27;t start yet: this computer isn&#x27;t taking work for them.");
    // The task's link names it; the page reports beta whatever is open, and the selection stays alpha.
    await openProject(cookie, alpha);
    const task = await page(cookie, "/t/t-beta");
    // Settings → Computers' Connect a builder (settings plan F2); the old /start-builder?task= redirects there, task kept.
    expect(task).toMatch(/<a [^>]*href="\/settings\/computers\?task=t-beta&amp;section=start"[^>]*><span class="k-face">Connect a builder/);
    expect(await page(cookie, "/start-builder?task=t-beta")).toContain(`<strong>No builder is connected</strong> to <strong>${basename(beta)}</strong>`);
    expect(await page(cookie, "/start-builder")).toContain(`A builder is connected to <strong>${basename(alpha)}</strong>`);
    // Unknown, or outside what this person may see: 404.
    expect((await fetch(url("/start-builder?task=no-such-task"), { headers: { cookie } })).status).toBe(404);
    const minted = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    expect((await fetch(url("/start-builder?task=t-beta"), { headers: { cookie: member } })).status).toBe(404);
  });

  test("an unanswered question stays primary in Work and the task page when the builder disconnects", async () => {
    const ref = seedTask("t-question", "Choose a retry policy", alpha);
    sealScopeFixture(store, "t-question", approverToken, "Choose a retry policy");
    const earlier = new Date(now.getTime() - 3_600_000);
    register(store, { name: "worker", host: "test", repos: [alpha], capacity: 1, now: earlier });
    const run = store.startRun({ taskRef: ref, leaseId: "question-lease", runner: "worker", branch: "task/question", worktree: "/pool/question", now: earlier, ...presented(store, ref, "builder") });
    const decision = store.saveDecision({ run, urgency: "blocking", recap: "Set a limit for failed webhook deliveries.", question: "Should failed webhooks retry three times?", options: [{ id: "three", label: "Three retries", consequence: "Keeps the existing idempotency key.", reversible: true }], recommendation: "three", deadline: null }, earlier);
    store.finishRun(run, { outcome: "parked", now: earlier });
    const cookie = await login();
    const asked = workListOf(workspaceOf(await page(cookie, "/"))).rows.find(row => row.id === "t-question");
    expect(asked?.action).toEqual({ label: "Answer the question", href: `/d/${decision}` });
    expect(asked?.status.token).toBe("assignment-needs-decision");
    const task = await page(cookie, "/t/t-question");
    expect(task).toContain("Builder disconnected · The builder for this project has stopped checking in."); // no-worker-online's words (dispatch.ts)
    expect(task).toContain(`href="/d/${decision}" data-primary-action=""><span class="k-face">Answer the question</span></a>`);
    expect(task).toContain('id="task-questions"');
  });

  test("a requirement only a person can confirm reads as plain words with one Accept that returns to Chat", async () => {
    const reasons = ['criterion "c1" requires manual-review evidence — an operator must accept it before this can verify'];
    const { run } = finished("t-copy", "Confirm empty-state copy", alpha, { verdict: "short", reasons });
    store.saveProofVerdict(run, "short", reasons, now, [{ id: "c1", statement: "Empty state is clear", requiredEvidence: ["manual-review"], state: "manual-review", detail: [], answered: [], review: null }]);
    const cookie = await login();
    const chat = await page(cookie, `/chat?task=t-copy&result=${run}`);
    const youCheck = /<div class="result-you-check" data-result-you-check="1">[\s\S]*?<\/div>/.exec(chat)?.[0] ?? "";
    expect(youCheck).toContain("<li>You check this one: Empty state is clear</li>");
    // The one Accept leads, as the Needs you action: the task page's action sends the person here, never back.
    const need = /<div class="result-action" data-result-action="need">[\s\S]*?<\/div>/.exec(chat)?.[0] ?? "";
    expect(need).toContain('action="/t/t-copy/accept-proof"');
    // Said once, in a person's words: never the record's criterion vocabulary.
    expect(chat.match(/<li>You check this one/g)).toHaveLength(1);
    for (const html of [chat, await page(cookie, "/t/t-copy")]) {
      expect(html).not.toContain("requires manual-review evidence");
      expect(html).not.toContain("an operator must accept");
    }
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(need)?.[1] ?? "";
    const back = /name="return" value="([^"]+)"/.exec(need)?.[1]?.replaceAll("&amp;", "&") ?? "";
    expect(back).toBe(`/chat?task=t-copy&result=${run}`);
    const accepted = await fetch(url("/t/t-copy/accept-proof"), { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, run: String(run), return: back }), redirect: "manual" });
    expect(accepted.status).toBe(303);
    expect(accepted.headers.get("location")).toBe(back);
    expect(await page(cookie, back)).not.toContain('class="result-you-check"');
  });

  test("All projects opens the exact review result without changing the selected project", async () => {
    const reasons = ['criterion "c1" requires manual-review evidence — an operator must accept it before this can verify'];
    const { run } = finished("t-navigation", "Confirm empty-state copy", beta, { verdict: "short", reasons });
    store.saveProofVerdict(run, "short", reasons, now, [{ id: "c1", statement: "Empty state is clear", requiredEvidence: ["manual-review"], state: "manual-review", detail: [], answered: [], review: null }]);
    const cookie = await login();
    const link = workListOf(workspaceOf(await page(cookie, "/"))).rows.find(row => row.id === "t-navigation")?.action?.href ?? "";
    // The one result view's address (task-link.ts) names the task and its run, never a project path.
    expect(link).toBe(`/t/t-navigation?tab=result&run=${run}`);
    const signedOut = await fetch(url(link), { redirect: "manual" });
    expect(signedOut.headers.get("location")).toBe(`/login?return=${encodeURIComponent(link)}`);
    const signIn = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken, return: link }), redirect: "manual" });
    expect(signIn.headers.get("location")).toBe(link);
    const response = await fetch(url(link), { headers: { cookie }, redirect: "manual" });
    expect(response.status).toBe(200);
    const review = drawnPage(await response.text());
    expect(review).toContain(`data-result-run="${run}"`);
    // The project switch keeps the person's own choice (All projects), not the result's project: the shell's Needs-you
    // dock names the session's scope (shell.tsx), and the page's own open project stays none.
    expect(review).toContain('<span class="k-dock-needs-s">All projects</span>');
    expect(workspaceOf(review).openProject).toBeNull();
    expect(review).toContain('Empty state is clear');
    expect(await page(cookie, "/")).toContain('<span class="k-dock-needs-s">All projects</span>');
    // Old task-only links lead to the same view, and resolve their authorized project without a switch.
    const old = await fetch(url("/review?result=t-navigation"), { headers: { cookie }, redirect: "manual" });
    expect(old.status).toBe(303);
    expect(old.headers.get("location")).toBe("/t/t-navigation?tab=result");
    expect(await page(cookie, "/t/t-navigation?tab=result")).toContain(`data-result-run="${run}"`);
    await openProject(cookie, alpha);
    const elsewhere = await fetch(url(link), { headers: { cookie }, redirect: "manual" });
    expect(elsewhere.status).toBe(200);
    const there = drawnPage(await elsewhere.text());
    // The selection stays alpha: the shell's scope (its dock shows it once something there needs you) and the open project.
    expect(workspaceOf(there)).toMatchObject({ openProject: alpha, needsYou: { scope: alpha, label: "0 need you in alpha" } });
    // (Work names its own scope: every project unless its address names one. The session's choice shows on the task page.)
    // A run that is no result of this task, or a mismatched project, must never silently select another result.
    expect((await fetch(url(link.replace(`run=${run}`, `run=${run + 1}`)), { headers: { cookie } })).status).toBe(404);
    expect((await fetch(url(`/review?result=t-navigation&run=${run + 1}`), { headers: { cookie } })).status).toBe(409);
    const named = await fetch(url(`${link}&project=${encodeURIComponent(alpha)}`), { headers: { cookie } });
    if (named.status === 200) expect(await named.text()).toContain(`data-result-run="${run}"`);
    else expect(named.status).toBe(404);
    expect((await fetch(url(`/review?result=t-navigation&run=${run}&project=${encodeURIComponent(alpha)}`), { headers: { cookie }, redirect: "manual" })).status).toBe(404);
    const invite = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: invite.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    const denied = await fetch(url(link), { headers: { cookie: member } });
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain("Confirm empty-state copy");
  });

  test("project selection preserves the requested destination and rejects unsafe return paths", async () => {
    const cookie = await login();
    // Tasks and its views read every project; a project-bound page still asks for one, and its address comes back.
    const destination = "/caps?from=menu";
    const pending = await fetch(url(destination), { headers: { cookie }, redirect: "manual" });
    expect(pending.status).toBe(303);
    expect(pending.headers.get("location")).toBe(`/projects?return=${encodeURIComponent(destination)}`);
    const picker = await page(cookie, pending.headers.get("location")!);
    const window = new Window();
    try {
      window.document.body.innerHTML = picker;
      // The list's one action per row (kit rows): beta's Open form, which carries the destination.
      const form = [...window.document.querySelectorAll<HTMLFormElement>('form[action="/projects/open"]')].find(one => one.querySelector('input[name="path"]')?.getAttribute("value") === beta && one.textContent === "Open")!;
      expect(form.querySelector('input[name="return"]')?.getAttribute("value")).toBe(destination);
      const csrf = csrfOf(picker);
      const invalid = await fetch(url("/projects/open"), { method: "POST", headers: { cookie }, body: new URLSearchParams({ csrf, path: "/no/such/project", return: destination }) });
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).toContain(`name="return" value="${destination.replace("&", "&amp;")}"`);
      const selected = await fetch(url(form.getAttribute("action")!), { method: "POST", headers: { cookie }, body: new URLSearchParams({ csrf, path: beta, return: destination }), redirect: "manual" });
      expect(selected.headers.get("location")).toBe(destination);
      for (const bad of ["https://evil.example/", "//evil.example/", "/\\evil.example/", "/%2f%2fevil.example/"]) {
        const unsafe = await page(cookie, `/projects?return=${encodeURIComponent(bad)}`);
        window.document.body.innerHTML = unsafe;
        const open = [...window.document.querySelectorAll<HTMLFormElement>('form[action="/projects/open"]')].find(one => one.textContent === "Open");
        expect(open?.querySelector('input[name="return"]')?.getAttribute("value")).toBe("/");
      }
    } finally { await window.happyDOM.close(); }
  });

  test("every old page still answers; tools and settings stay reachable and role-bounded", async () => {
    seedTask("t-a", "alpha work", alpha);
    seedTask("t-b", "beta secret", beta);
    const cookie = await login();
    await openProject(cookie, alpha);
    // Old routes, query parameters, and deep links all still answer.
    for (const path of [
      "/", "/inbox", "/tasks", "/tasks?view=needs-you", "/tasks", "/tasks?state=queued", "/board", "/board?view=order",
      "/runs", "/done", "/review", "/activity", "/t/t-a", "/recipes", "/ledger", "/workbench",
      "/projects", "/code", "/chat", "/chat?task=t-a", "/fleet", "/system", "/caps", "/people", "/menu",
    ]) {
      expect((await fetch(url(path), { headers: { cookie } })).status, path).toBe(200);
    }
    // The queue's old address lands on Work's order view, for good.
    const queue = await fetch(url("/queue"), { headers: { cookie }, redirect: "manual" });
    expect(queue.status).toBe(301);
    expect(queue.headers.get("location")).toBe("/?view=order");
    // The old task lists redirect to Work for good, keeping their state filter; a template link opens the add page; an
    // unknown state is still refused.
    for (const [from, status, to] of [["/work", 301, "/"], ["/work?state=queued", 301, "/?state=queued"], ["/tasks?state=queued", 301, "/?state=queued"], ["/tasks?template=lint-sweep", 301, "/tasks/new?template=lint-sweep"]] as const) {
      const moved = await fetch(url(from), { headers: { cookie }, redirect: "manual" });
      expect([moved.status, moved.headers.get("location")], from).toEqual([status, to]);
    }
    expect((await fetch(url("/?state=bogus"), { headers: { cookie }, redirect: "manual" })).status).toBe(400);

    // A project-scoped login sees the SAME reduced tools it saw before —
    // no fleet/requirements/mode/system or chat, and every project means only its own; project Learning is available.
    const minted = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    // Work is a project-scoped login's page too (S2a): no redirect.
    const memberHome = await fetch(url("/"), { headers: { cookie: member }, redirect: "manual" });
    expect(memberHome.status).toBe(200);
    expect((await fetch(url("/settings"), { headers: { cookie: member } })).status).toBe(200);
    for (const path of ["/code", "/fleet", "/system", "/caps", "/chat"]) expect((await fetch(url(path), { headers: { cookie: member } })).status, path).toBe(403);
    // The portfolio is retired to Work across every project: for this login, that is only the projects it may see.
    const portfolio = await fetch(url("/workbench"), { headers: { cookie: member }, redirect: "manual" });
    expect([portfolio.status, portfolio.headers.get("location")]).toEqual([301, "/"]);
    const everyProject = await page(member, "/");
    expect(everyProject).toContain("alpha work");
    expect(everyProject).not.toContain("beta secret");
    expect(everyProject).not.toContain('href="/t/t-b"');
  });

  test("the mobile menu reaches settings from All projects without changing the selected project or bypassing project and login guards", async () => {
    const cookie = await login();
    const get = (path: string) => fetch(url(path), { headers: { cookie }, redirect: "manual" });

    const menu = await get("/menu");
    expect(menu.status).toBe(200);
    expect(menu.headers.get("location")).toBeNull();
    expect((await get("/settings")).status).toBe(200);
    // Opening the menu must not silently select a project. Project-bound
    // pages still require a selection, including after returning from Settings.
    const bound = await get("/caps");
    expect(bound.status).toBe(303);
    expect(bound.headers.get("location")).toBe("/projects?return=%2Fcaps");
    await selectProject(cookie, alpha);
    expect((await get("/menu")).status).toBe(200);
    expect((await get("/caps")).status).toBe(200);
    await selectProject(cookie, "");
    expect((await get("/menu")).status).toBe(200);

    const anonymous = await fetch(url("/menu"), { redirect: "manual" });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toContain("/login");
  });

  test("same task counts: an older live sibling counts once; released, expired and superseded claims do not look live", async () => {
    const original = finished("family-root", "One family", alpha, null);
    const older = seedTask("older-sibling", "Older", alpha);
    sealScopeFixture(store, "older-sibling", approverToken, "Earlier revision");
    const newest = finished("newest-sibling", "Newest", alpha, null);
    const brief = store.saveArtifact({ run: original.run, kind: "revision-brief", key: "fixture.json", bytesOriginal: 2, bytesStored: 2, truncated: false, sha256: "a".repeat(64), capture: "synthetic lineage fixture" }, now);
    store.markRevision(older, "family-root", brief);
    store.markRevision(newest.ref, "family-root", brief);
    register(store, { name: "family-worker", host: "here", capacity: 1, repos: [alpha], now, newToken: () => "family-token" });
    const claim = acquire(store, older, "family-worker", { token: "family-token", now });
    if (!claim.ok) throw new Error(claim.reason);
    const run = store.startRun({ taskRef: older, leaseId: claim.claim.leaseId, runner: "family-worker", branch: "fixture", worktree: join(root, "fixture"), now, ...presented(store, older) });
    store.setRunPhase(run, "verifying-proof");
    const cookie = await login(); await openProject(cookie, alpha);
    // The open project's live and queued counts (its peek: projectFamilyPeek), as its own page says them.
    const peek = async (): Promise<string> => (/<h3 id="p-now">Now<\/h3>([\s\S]*?)<\/section>/.exec(await page(cookie, `/projects/${basename(alpha)}`))?.[1] ?? "").replace(/<[^>]*>/g, "");
    expect(await peek()).toContain("1 running · 0 queued");
    const live = await page(cookie, "/t/family-root");
    expect(live).toContain('data-history-version="newest-sibling"');
    expect(live).toContain("1 earlier task version is still active");
    // The list says it in words; the project's own page links the counts (wave C: the list rows link to it).
    expect(await page(cookie, "/projects")).toContain("1 running");
    expect(await page(cookie, `/projects/${basename(alpha)}`)).toMatch(/<a [^>]*>1(?:<!-- -->)? (?:<!-- -->)?running<\/a>/);
    expect(countsOf(await page(cookie, "/"))["Running"]).toBe(1);
    // A released or exactly expired lease cannot keep an orphaned run live.
    release(store, claim.claim.leaseId, now);
    expect(await peek()).toContain("0 running · 0 queued");
    store.raw().prepare("UPDATE claim SET released_at = NULL, expires_at = ? WHERE lease_id = ?").run(now.toISOString(), claim.claim.leaseId);
    expect(await peek()).toContain("0 running · 0 queued");
    // A live newest claim counts once even while an older open run survives.
    store.raw().prepare("UPDATE claim SET released_at = ? WHERE lease_id = ?").run(now.toISOString(), claim.claim.leaseId);
    const next = acquire(store, older, "family-worker", { token: "family-token", now });
    if (!next.ok) throw new Error(next.reason);
    expect(await peek()).toContain("1 running · 0 queued");
    release(store, next.claim.leaseId, now);
    // Resurrecting a stale lower-generation row cannot override the newest one.
    store.raw().prepare("UPDATE claim SET released_at = NULL, expires_at = ? WHERE lease_id = ?").run(new Date(now.getTime() + 60000).toISOString(), claim.claim.leaseId);
    expect(await peek()).toContain("0 running · 0 queued");
    expect(store.getTask("older-sibling")!.state).toBe("queued");
  });

  test("approving a newer version says an earlier one is still queued while it only waits, and running once it runs", () => {
    const original = finished("queue-root", "One family", alpha, null);
    const older = seedTask("queue-older", "Older", alpha);
    sealScopeFixture(store, "queue-older", approverToken, "Earlier revision");
    const newest = seedTask("queue-newest", "Newest", alpha);
    const brief = store.saveArtifact({ run: original.run, kind: "revision-brief", key: "fixture.json", bytesOriginal: 2, bytesStored: 2, truncated: false, sha256: "a".repeat(64), capture: "synthetic lineage fixture" }, now);
    store.markRevision(older, "queue-root", brief);
    store.markRevision(newest, "queue-root", brief);
    store.setTaskState("queue-older", "queued", now);
    const earlier = () => {
      const assignment = assignmentOf(store, "queue-root", now, { principal: "operator", repos: [alpha] }, root)!;
      expect(assignment.activeTaskId).toBe("queue-newest");
      return earlierVersionsWords(assignment.earlierActive ?? 0, assignment.earlierRunning ?? 0);
    };
    expect(earlier()).toBe("an earlier version is still queued");
    register(store, { name: "queue-worker", host: "here", capacity: 1, repos: [alpha], now, newToken: () => "queue-token" });
    const claim = acquire(store, older, "queue-worker", { token: "queue-token", now });
    if (!claim.ok) throw new Error(claim.reason);
    store.startRun({ taskRef: older, leaseId: claim.claim.leaseId, runner: "queue-worker", branch: "fixture", worktree: join(root, "fixture"), now, ...presented(store, older) });
    expect(earlier()).toBe("an earlier version is still running");
    expect(earlierVersionsWords(2, 1)).toBe("2 earlier versions are still queued or running");
    expect(earlierVersionsWords(0, 0)).toBeNull();
  });

  test("pilot 2: approval, queued, build/checks, stop, hold, rescope and failures share one status and primary action", async () => {
    const id = "t-status";
    const ref = seedTask(id, "Keep the full allowed path visible", alpha);
    const allowed = "docs/assessments/WORKSPACE_5_LONG_REQUEST_RESULT_2026-09-14.md";
    sealScopeFixture(store, id, approverToken, "Read the entire request.");
    const scope = store.getScope(id)!;
    propose(store, { taskId: id, goal: scope.goal, touches: [allowed], acceptance: scope.acceptance, now });
    const cookie = await login();
    await openProject(cookie, alpha);
    // One standing as a page draws it: its status box (the shared token, and the list's own headline beside its own
    // words), else, on a task page that draws no box (the plan waits for approval, or stopped at it), its current step,
    // which says the headline; and at most one visible primary act, said once.
    const readStanding = async (html: string): Promise<{ label: string; token: string | null; action: string | null; href: string | null }> => {
      const window = new Window();
      try {
        window.document.body.innerHTML = html;
        const region = window.document.querySelector('#task-chat-live') ?? window.document.querySelector('[data-task-page]')!;
        const hidden = (el: Element): boolean => {
          let node = el;
          while (node.parentElement !== null) {
            if (node.hasAttribute('hidden')) return true;
            if (node.parentElement.tagName === "DETAILS" && !node.parentElement.hasAttribute('open') && node.tagName !== "SUMMARY") return true;
            node = node.parentElement;
          }
          return false;
        };
        const actions = [...region.querySelectorAll('[data-primary-action], form[data-task-approval] [data-ink-approve].k-docked')].filter(el => !hidden(el));
        expect(actions.length).toBeLessThanOrEqual(1);
        const status = region.querySelector('[data-task-status]');
        const step = status === null ? region.querySelector('li.k-steprow[aria-current="step"]') : null;
        expect(status ?? step).not.toBeNull();
        const label = status !== null ? status.getAttribute('data-headline') ?? status.querySelector('h2')!.textContent! : step!.querySelector('.k-steprow-say')!.textContent!;
        // The headline is said at most once as a heading (a box's own heading may be its more exact words).
        expect([...region.querySelectorAll('h2')].filter(el => !hidden(el) && el.textContent === label).length).toBeLessThanOrEqual(1);
        const act = actions[0] ?? null;
        return { token: status?.getAttribute('data-work-status') ?? null, label, action: act === null ? null : act.textContent!.replace(/ →$/, ''), href: act?.getAttribute('href') ?? null };
      } finally { await window.happyDOM.close(); }
    };
    // `act`: where the page itself resolves the wait (the approval sheet's
    // Approve & start), the opened task and chat show that act; the safe
    // status fragment keeps the navigation label. While the work only waits or
    // runs, the task page, where it is shown, offers no act.
    // `here`: what the task page itself offers where the others link to it: a failed task's Retry (behind Review and
    // retry), or nothing where the link opens what the page already shows (a result's failed check, under its status).
    const agree = async (taskId: string, token: string, action: string, act?: string, here?: string | null): Promise<void> => {
      // Work's row (its list, as the page's own snapshot carries it): the status, and the one act a row that waits on
      // the person offers (other rows open the task, beside the list).
      const listed = workListOf(workspaceOf(await page(cookie, "/"))).rows.find(row => row.id === taskId)!;
      const work = { token: listed.status.token, label: listed.status.label };
      const assignmentState = ["ready", "waiting-dependency", "running", "stopping"].includes(token) ? "working" : "needs-decision";
      expect(work.token).toBe(`assignment-${assignmentState}`);
      // List metadata links to the exact result; opening it reads saved
      // checks and may name the particular failure or missing evidence.
      const recordedResult = ["checks-failed", "verification-needed"].includes(token);
      if (listed.action !== null) expect(listed.action.label).toBe(recordedResult ? "Open result" : action);
      const fragment = await readStanding(await page(cookie, `/chat/task-status?task=${taskId}`));
      expect([fragment.token, fragment.label, fragment.action], "fragment").toEqual([`assignment-${assignmentState}`, work.label, action]);
      const chat = await readStanding(await page(cookie, `/chat?task=${taskId}`));
      expect([chat.token, chat.label, chat.action], "chat").toEqual([`assignment-${assignmentState}`, work.label, act ?? action]);
      const task = await readStanding(await page(cookie, `/t/${taskId}`));
      if (task.token === null) expect(task.label, "task: its current step").toBe(work.label);
      else expect({ token: task.token, label: task.label }, "task").toEqual(work);
      expect(task.action, "task").toBe(["ready", "waiting-dependency", "running"].includes(token) ? null : here !== undefined ? here : act ?? action);
    };
    await agree(id, "needs-approval", "Review plan", "Approve");
    approve(store, id, "alex", now, store.getScope(id)!.digest, approverToken);
    await agree(id, "no-worker-registered", "Connect a builder");
    // Connect a builder leads to Settings → Computers' Connect a builder and its command, never back to the task's own page.
    expect(workListOf(workspaceOf(await page(cookie, "/"))).rows.find(row => row.id === id)?.action).toEqual({ label: "Connect a builder", href: `/settings/computers?task=${id}&section=start` });
    for (const path of [`/t/${id}`]) {
      const shown = await page(cookie, path);
      expect(shown, path).toMatch(new RegExp(`<a [^>]*href="/settings/computers\\?task=${id}&amp;section=start"[^>]*><span class="k-face">Connect a builder`));
      expect(shown, path).not.toMatch(/<a [^>]*href="[^"]*#run-status"[^>]*>Connect a builder/);
    }
    // System is part of Agents now (a 302 to its models); Start a builder keeps the command.
    expect((await fetch(url("/system"), { headers: { cookie }, redirect: "manual" })).headers.get("location")).toBe("/agents#models");
    expect(await page(cookie, "/start-builder")).toMatch(/<section class="k-ssec" id="start"[^>]*>[\s\S]*Connect a builder[\s\S]*>toolroll up<\/code>/);
    // A live builder bound to another project doesn't connect this one: not on Start a builder, not in the first-run
    // steps (dispatch's own answer, buildersFor).
    register(store, { name: "beta-worker", host: "here", capacity: 1, repos: [beta], now, newToken: () => "beta-token" });
    await openProject(cookie, alpha);
    const builderStep = workspaceOf(await page(cookie, "/chat")).firstRun?.steps.find(one => one.key === "builder");
    expect(builderStep).toMatchObject({ done: false, action: { href: "/settings/computers?section=start" } });
    expect(await page(cookie, "/start-builder")).toContain(`<strong>No builder is connected</strong> to <strong>${basename(alpha)}</strong>`);
    await agree(id, "no-worker-registered", "Connect a builder");
    // A project-limited person reaches the same instructions (System stays instance-only), told who can start one.
    const limitedInvite = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: limitedInvite.token, name: "limited", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const limited = await login("limited", memberPassword);
    expect(await page(limited, `/t/${id}`)).toMatch(new RegExp(`<a [^>]*href="/settings/computers\\?task=${id}&amp;section=start"[^>]*><span class="k-face">Connect a builder`));
    const limitedStart = await fetch(url("/start-builder"), { headers: { cookie: limited } });
    expect(limitedStart.status).toBe(200);
    const limitedPage = await limitedStart.text();
    expect(limitedPage).toContain(">toolroll up</code>");
    expect(limitedPage).toContain("takes someone who manages this Toolroll");
    expect(limitedPage).not.toContain(basename(beta));
    expect((await fetch(url("/system"), { headers: { cookie: limited } })).status).toBe(403);
    const blocker = seedTask('t-before-status', 'First task', alpha);
    store.addEdge(id, 't-before-status');
    await agree(id, 'waiting-dependency', 'View task details');
    store.removeEdge(id, 't-before-status');
    void blocker;
    register(store, { name: "status-worker", host: "here", capacity: 1, repos: [alpha], now, newToken: () => "status-token" });
    await agree(id, "ready", "View task details");
    const claim = acquire(store, ref, "status-worker", { token: "status-token", now });
    if (!claim.ok) throw new Error(claim.reason);
    const run = store.startRun({ taskRef: ref, leaseId: claim.claim.leaseId, runner: "status-worker", provider: "claude", branch: "standing-orders/t-status", worktree: join(root, "status-worktree"), now, ...presented(store, ref) });
    // Deliberately leave raw state queued, as in the live pilot.
    for (const phase of ["agent-running", "verifying-proof"] as const) {
      store.setRunPhase(run, phase);
      await agree(id, "running", "Watch the build");
      // Build #1586: a native claim leaves the row queued, including final checks.
      expect(store.getTask(id)!.state).toBe("queued");
      expect(await page(cookie, "/projects")).toContain("1 running");
      // The open project's own page: its live and queued counts (projectFamilyPeek), each a link.
      const projects = await page(cookie, `/projects/${basename(alpha)}`);
      expect((/<h3 id="p-now">Now<\/h3>([\s\S]*?)<\/section>/.exec(projects)?.[1] ?? "").replace(/<[^>]*>/g, "")).toContain("1 running · 1 queued");
      expect(projects).toMatch(/<a [^>]*>1(?:<!-- -->)? (?:<!-- -->)?running<\/a>/);
      expect(projects).toMatch(/<a [^>]*>1(?:<!-- -->)? (?:<!-- -->)?queued<\/a>/);
    }
    expect(store.requestRunStop({ runId: run, taskRef: ref, by: "alex", via: "web" }, now).ok).toBe(true);
    await agree(id, "stopping", "View stop details");
    store.finishRun(run, { outcome: "interrupted", reason: "stopped", now, stopSettlement: "interrupted" });
    release(store, claim.claim.leaseId, now);
    await agree(id, "stopped", "Review pause");
    // A separate held scope exercises approve -> change -> unhold, with
    // the original signature left intact and no copied approval state.
    const heldRef = seedTask('t-scope-status', 'Changed scope', alpha);
    sealScopeFixture(store, 't-scope-status', approverToken, 'Original request');
    store.hold(heldRef, 'Wait for names', null, now);
    await agree('t-scope-status', 'held', 'Review hold');
    const signed = store.getScope('t-scope-status')!;
    propose(store, { taskId: 't-scope-status', goal: 'Changed request', touches: signed.touches, acceptance: signed.acceptance, now });
    store.unhold(heldRef);
    await agree('t-scope-status', 'needs-approval', 'Review plan', 'Approve');
    expect(store.getScope('t-scope-status')!.approvedDigest).toBe(signed.approvedDigest);
    store.setTaskState('t-scope-status', 'failed', now);
    // Failed leads over the changed plan's approval (the shared status: a failure never yields to an approval).
    await agree('t-scope-status', 'failed', 'Review and retry', undefined, 'Retry');
    finished('t-status-check', 'Failed check', alpha, { verdict: 'refuted', reasons: ["the repository's approved verification command exited 1"] });
    await agree('t-status-check', 'checks-failed', 'Open the failed check', undefined, null);
    expect(await page(cookie, '/t/t-status-check')).toMatch(/data-status-detail="checks"[^>]*>(?:<[^>]+>)*Failed/);
    finished('t-status-missing', 'Missing proof', alpha, null);
    await agree('t-status-missing', 'verification-needed', 'Run checks', undefined, null);
    expect(await page(cookie, '/t/t-status-missing')).toMatch(/data-status-detail="checks"[^>]*>(?:<[^>]+>)*Didn&#x27;t run/);
    const oldResultScope = store.getScope('t-status-check')!;
    propose(store, { taskId: 't-status-check', goal: 'A new scope after the failed check', touches: oldResultScope.touches, acceptance: oldResultScope.acceptance, now });
    store.setTaskState('t-status-check', 'queued', now);
    await agree('t-status-check', 'needs-approval', 'Review plan', 'Approve');
  });

  test("pilot 2: a pending status refresh preserves focused controls, open details and dirty inputs; the composer keeps its draft and selection", async () => {
    seedTask('t-refresh-status', 'Refresh safely', alpha);
    sealScopeFixture(store, 't-refresh-status', approverToken, 'Keep the draft');
    const cookie = await login();
    await openProject(cookie, alpha);
    const html = await page(cookie, '/chat?task=t-refresh-status');
    const fragment = await page(cookie, '/chat/task-status?task=t-refresh-status');
    const window = new Window();
    try {
      window.document.body.innerHTML = html;
      const source = [...window.document.querySelectorAll('script[nonce]:not([type])')].map(one => one.textContent ?? "").find(text => text.includes('var taskLive=')) ?? "";
      const start = source.indexOf('var taskLive=');
      const end = source.indexOf('var box=', start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const cycles: (() => void)[] = [];
      window.setTimeout = ((callback: () => void) => { cycles.push(callback); return 1; }) as typeof window.setTimeout;
      let requests = 0;
      let deliver!: (response: Response) => void;
      window.fetch = (() => { requests++; return new Promise<Response>(resolve => { deliver = resolve; }); }) as typeof window.fetch;
      const region = window.document.querySelector('#task-chat-live')!;
      const composer = window.document.createElement('textarea');
      window.document.body.append(composer);
      composer.value = 'An unsent chat draft';
      window.eval(source.slice(start, end));
      cycles.shift()!();
      expect(requests).toBe(1);
      const control = region.querySelector<HTMLAnchorElement>('[data-primary-action]')!;
      control.focus();
      deliver(new Response(fragment));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(window.document.querySelector('#task-chat-live')).toBe(region);
      expect(window.document.activeElement).toBe(control);
      control.blur();
      const details = region.querySelector('details')!;
      details.open = true;
      cycles.shift()!();
      expect(requests).toBe(1);
      details.open = false;
      const note = window.document.createElement('input');
      region.append(note); note.value = 'Unsubmitted decision note';
      cycles.shift()!();
      expect(requests).toBe(1);
      expect(note.value).toBe('Unsubmitted decision note');
      note.value = '';
      composer.focus(); composer.setSelectionRange(3, 8);
      cycles.shift()!();
      expect(requests).toBe(2);
      deliver(new Response(fragment));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(window.document.querySelector('#task-chat-live')).not.toBe(region);
      expect(window.document.activeElement).toBe(composer);
      expect(composer.value).toBe('An unsent chat draft');
      expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 8]);
      // A status refresh only GETs its fragment. No submit or model send.
      expect(source.slice(start, end)).not.toContain('requestSubmit');
    } finally { await window.happyDOM.close(); }
  });

  test("a held task shows its reason on Work, chat, and task details; viewing keeps the hold and only Remove hold releases it", async () => {
    const ref = seedTask("t-held", "Document the columns", alpha);
    sealScopeFixture(store, "t-held", approverToken, "document");
    store.hold(ref, "wait for the names to settle", null, now);
    const cookie = await login();
    await openProject(cookie, alpha);
    const work = await page(cookie, "/");
    const chat = await page(cookie, "/chat?task=t-held");
    const task = await page(cookie, "/t/t-held");
    for (const html of [work, chat, task]) {
      expect(html).toContain("wait for the names to settle");
      expect(html).not.toContain("Open the next step");
    }
    // Viewing all three surfaces leaves the operator's hold intact.
    expect(rowsOf(await page(cookie, "/"))[0]?.token).toBe("assignment-needs-decision");
    const response = await fetch(url("/t/t-held/unhold"), {
      method: "POST", headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf: csrfOf(task) }), redirect: "manual",
    });
    expect(response.status).toBe(303);
    expect(rowsOf(await page(cookie, "/"))[0]?.token).not.toBe("held");
  });

  test("Work's All, Needs you, Running, and Complete views count and list queued, waiting, held, failed, cancelled, running, and every finished-evidence state truthfully, with meaningful empty states", async () => {
    // Nothing yet: All says so and offers the two ways in.
    const cookie = await login();
    await openProject(cookie, alpha);
    // (A bare / before anything is filed is the first-run checklist in Chat; the view by name is the list.)
    const empty = await page(cookie, "/?view=all");
    // The view's empty state is its own (the list's data); drawn, the list holds no task, only the first-run steps
    // that are left (no builder yet), which take the empty line's place.
    expect(workListOf(workspaceOf(empty)).empty?.text).toContain("Nothing is in progress.");
    expect(rowsOf(empty)).toEqual([]);
    expect(countsOf(empty)).toEqual({ All: 0, "Needs you": 0, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    // Archived is counted where it is drawn, under the Complete view.
    expect(countsOf(await page(cookie, "/?view=completed"))).toEqual({ All: 0, "Needs you": 0, Ready: 0, Running: 0, Queued: 0, Complete: 0, Archived: 0 });

    // Approved and waiting for a builder; chained behind it; on hold;
    // failed; cancelled; running under a live claim; and finished builds.
    const builder = seedTask("t-builder", "Stream the CSV writer", alpha);
    sealScopeFixture(store, "t-builder", approverToken, "stream it");
    const chained = seedTask("t-chained", "Show export progress", alpha);
    sealScopeFixture(store, "t-chained", approverToken, "show progress");
    store.addEdge("t-chained", "t-builder");
    const held = seedTask("t-held", "Document the columns", alpha);
    sealScopeFixture(store, "t-held", approverToken, "document");
    store.hold(held, "wait for the names to settle", null, now);
    seedTask("t-failed", "Benchmark the export", alpha);
    store.setTaskState("t-failed", "failed", now);
    seedTask("t-cancelled", "Remove the old exporter", alpha);
    store.cancelTask("t-cancelled", now, "superseded");
    const live = seedTask("t-live", "Prove the DST boundary", alpha);
    sealScopeFixture(store, "t-live", approverToken, "prove it");
    register(store, { name: "night-shift-1", host: "here", capacity: 2, repos: [alpha], now, newToken: () => "tok-night-1" });
    const taken = acquire(store, live, "night-shift-1", { token: "tok-night-1", now, ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error("claim refused");
    store.startRun({ taskRef: live, leaseId: taken.claim.leaseId, runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-live", worktree: "/pool/t-live", now, ...presented(store, live, "builder") });
    store.setTaskState("t-live", "running", now);
    finished("t-checks", "Escape quotes", alpha, { verdict: "refuted", reasons: ["the repository's approved verification command exited 1"] });
    finished("t-mismatch", "Make the range inclusive", alpha, { verdict: "refuted", reasons: ["claimed changed path not in the sealed diff: src/ledger.ts"] });
    finished("t-missing", "Add subtotal rows", alpha, { verdict: "short", reasons: ["no proof was written"] });
    finished("t-attested", "Emit a BOM", alpha, { verdict: "attested", reasons: ["the proof agrees with the sealed diff; no verification command is configured to re-run"] });
    finished("t-accepted", "Keep the button reachable", alpha, { verdict: "short", reasons: ["no proof was written"] }, { accept: "checked by hand" });
    finished("t-verified", "Round at cent precision", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] });
    finished("t-pr", "Handle DST", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] }, { publication: { pr: 482 } });
    finished("t-merged", "Fix the timezone", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] }, { publication: { pr: 479, remote: "MERGED" } });
    void builder; void chained;

    const all = await page(cookie, "/");
    const rows = rowsOf(all);
    const views = await viewsOf(cookie);
    const byId = Object.fromEntries(rows.map(row => [row.id, { ...row, views: views[row.id] }]));
    expect(byId).toMatchObject({
      // Each row's one shared headline (task-status.ts); views and tokens are unchanged.
      "t-builder": { token: "assignment-working", views: ["all", "queued"], label: "Queued" },
      "t-chained": { token: "assignment-working", views: ["all", "queued"], label: "Waiting" },
      "t-held": { token: "assignment-needs-decision", views: ["all", "needs-you"], label: "Stopped" },
      "t-failed": { token: "assignment-needs-decision", views: ["all", "needs-you"], label: "Failed" },
      "t-cancelled": { token: "assignment-cancelled", views: ["all"], label: "Cancelled" },
      "t-live": { token: "assignment-working", views: ["all", "running"], label: "Building" },
      ...Object.fromEntries(["t-checks", "t-mismatch", "t-missing", "t-attested", "t-accepted", "t-verified", "t-pr", "t-merged"].map(id => [id, { token: "assignment-needs-decision", views: ["all", "needs-you", "ready"], label: "Needs you" }])),
    });
    expect(rows.length).toBe(14);
    // All lists what needs a person first, grouped by its ask (Decide, Review,
    // Unblock), then live work, then the rest by recency — and lists every one.
    const order = rows.map(row => row.token);
    expect(order.indexOf("assignment-working")).toBeGreaterThan(order.lastIndexOf("assignment-needs-decision"));
    const tasks = workListOf(workspaceOf(all));
    expect(tasks.groups).toEqual([{ key: "review", label: "Review", count: 8 }, { key: "unblock", label: "Unblock", count: 2 }, { key: "building", label: "Building", count: 1 }, { key: "rest", label: "Recent", count: 3 }]);
    expect(tasks.rows.map(row => row.group)).toEqual([...Array(8).fill("review"), "unblock", "unblock", "building", "rest", "rest", "rest"]);
    expect(Object.fromEntries(tasks.rows.map(row => [row.id, row.ask]))).toMatchObject({ "t-checks": "review", "t-held": "unblock", "t-failed": "unblock", "t-live": null, "t-cancelled": null, "t-builder": null });
    expect(tasks.needsYou).toBe(10);
    // Paging keeps that order across pages.
    const access = { principal: "operator" as const, repos: [alpha, beta] };
    const paged: string[] = [];
    for (let cursor: string | null = null, guard = 0; guard < 10; guard++) {
      const one = workIndexPage(store, now, access, { limit: 3, cursor });
      paged.push(...one.items.map(item => item.rootId));
      if ((cursor = one.nextCursor) === null) break;
    }
    expect(paged).toEqual(tasks.rows.map(row => row.id));
    // Finished results are not Complete until the lead or user marks the exact result complete.
    expect(countsOf(all)).toEqual({ All: 14, "Needs you": 10, Ready: 8, Running: 1, Queued: 2, Complete: 0 });
    expect(countsOf(await page(cookie, "/?view=completed"))).toMatchObject({ Complete: 0, Archived: 0 });
    // Each view lists exactly its members, and marks itself active.
    for (const [view, expected] of [
      ["needs-you", ["t-held", "t-failed", "t-checks", "t-mismatch", "t-missing", "t-attested", "t-accepted", "t-verified", "t-pr", "t-merged"]],
      ["ready", ["t-checks", "t-mismatch", "t-missing", "t-attested", "t-accepted", "t-verified", "t-pr", "t-merged"]],
      ["running", ["t-live"]],
      ["completed", []],
    ] as const) {
      const html = await page(cookie, `/?view=${view}`);
      expect(rowsOf(html).map(row => row.id).sort(), view).toEqual([...expected].sort());
    }
    // Needs you groups by the ask alone; Building and Complete are one plain list.
    const needing = workListOf(workspaceOf(await page(cookie, "/?view=needs-you")));
    expect(needing.groups?.map(one => one.key)).toEqual(["review", "unblock"]);
    expect(workListOf(workspaceOf(await page(cookie, "/?view=running"))).groups).toBeNull();
    // Summary rows keep exact task links; saved evidence and all attempts
    // are read on the task page, without asserting fresh checks here.
    expect(all).toContain('data-row="t-checks"');
    expect(all).not.toContain('<details class="assignment-attempts">');
    expect(all).not.toContain('badge-done">done');
    expect(all).not.toMatch(/\bshipped\b/i);
    expect(all).not.toContain("Deployed");
    expect(all).not.toContain("Checks passed");
    // Recorded result links preserve the exact task/run/project. Detailed
    // check and exception labels are resolved after opening the result.
    const listed = workListOf(workspaceOf(all)).rows;
    expect(listed.find(row => row.id === "t-checks")?.action).toEqual({ label: "Open result", href: `/t/t-checks?tab=result&run=${store.runsFor(store.lookupRef("t-checks")!.id)[0]!.id}` });
    expect(listed.find(row => row.id === "t-accepted")?.action).toEqual({ label: "Open result", href: `/t/t-accepted?tab=result&run=${store.runsFor(store.lookupRef("t-accepted")!.id)[0]!.id}` });
    expect(await page(cookie, "/t/t-pr")).toContain('href="https://github.com/owner/repo/pull/482"');
    // Bad view values fall back to All; an unknown view is never an error.
    expect(await page(cookie, "/?view=bogus")).toMatch(/<nav class="k-seg" aria-label="Show">.*?<a href="\/" aria-current="page">All</);
    // The old task list's stored-state filter lives here now: only that state, every view link keeps it, an unknown
    // state is refused as it was there.
    const cancelledOnly = workListOf(workspaceOf(await page(cookie, "/?state=cancelled")));
    expect(cancelledOnly.rows.map(row => row.id)).toEqual(["t-cancelled"]);
    // The Board keeps the same stored-state filter in every column.
    const cancelledBoard = workListOf(workspaceOf(await page(cookie, "/?view=board&state=failed")));
    expect(cancelledBoard.board?.flatMap(column => column.rows.map(row => row.id))).toEqual(["t-failed"]);
    expect(cancelledBoard.board?.every(column => column.href.includes("state=failed"))).toBe(true);
    expect(cancelledOnly.states?.find(one => one.active)?.label).toBe("Cancelled");
    expect(cancelledOnly.tabs.every(tab => tab.href.includes("state=cancelled"))).toBe(true);
    expect(cancelledOnly.states?.[0]).toMatchObject({ label: "Any state", href: "/" });
    expect((await fetch(url("/?state=nope"), { headers: { cookie } })).status).toBe(400);
    // A filter that leaves nothing says so and offers every state again, keeping the view; the page without the
    // React view lists the states as links too, and every row shows its id.
    const none = workListOf(workspaceOf(await page(cookie, "/?view=running&state=cancelled")));
    expect(none.empty).toEqual({ text: "No tasks are cancelled in this view.", action: { label: "Show every state", href: "/?view=running" } });
    // Drawn, the filtered view lists its one task.
    const filteredHtml = await page(cookie, "/?state=cancelled");
    expect(rowsOf(filteredHtml).map(row => row.id)).toEqual(["t-cancelled"]);
    // Every shortcut view has its own honest empty state.
    store.cancelTask("t-live", now); // a live claim refuses; the row stays — so check the empty copy on a fresh project instead
    const B = `project=${encodeURIComponent(beta)}`;
    for (const view of ["needs-you", "running", "completed"] as const) {
      const html = await page(cookie, `/?${B}&view=${view}`);
      expect([html.includes('<div class="k-empty">'), rowsOf(html)], view).toEqual([true, []]);
    }
    expect(await page(cookie, `/?${B}&view=running`)).toContain("Nothing is running right now.");
    expect(await page(cookie, `/?${B}&view=needs-you`)).toContain("Nothing needs you right now.");
    expect(await page(cookie, `/?${B}&view=completed`)).toContain("Nothing has finished in this view yet.");
  });

  test("the same run's status agrees across Work, the task page, the focused chat, and the review cockpit — and never calls failed, missing, or agent-attested evidence verified, or local changes shipped", async () => {
    finished("t-checks", "Escape quotes", alpha, { verdict: "refuted", reasons: ["the repository's approved verification command exited 1"] });
    finished("t-mismatch", "Make the range inclusive", alpha, { verdict: "refuted", reasons: ["claimed changed path not in the sealed diff: src/ledger.ts"] });
    finished("t-missing", "Add subtotal rows", alpha, null);
    finished("t-attested", "Emit a BOM", alpha, { verdict: "attested", reasons: ["the proof agrees with the sealed diff; no verification command is configured to re-run"] });
    finished("t-accepted", "Keep the button reachable", alpha, { verdict: "refuted", reasons: ["the repository's approved verification command exited 2"] }, { accept: "checked by hand" });
    finished("t-verified", "Round at cent precision", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] });
    finished("t-pr", "Handle DST", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] }, { publication: { pr: 482 } });
    const cookie = await login();
    await openProject(cookie, alpha);
    const work = await page(cookie, "/");
    const expected: Record<string, [string, string]> = {
      "t-checks": ["checks-failed", "Changes saved, but checks failed"],
      "t-mismatch": ["evidence-mismatch", "Result saved, but its record does not match"],
      "t-missing": ["verification-needed", "Result saved — verification needed"],
      "t-attested": ["agent-attested", "Ready · no project check set up"],
      "t-accepted": ["accepted-exception", "Accepted with an exception"],
      "t-verified": ["ready-to-review", "Ready"],
      "t-pr": ["pr-opened", "PR opened"],
    };
    for (const [id, [token, label]] of Object.entries(expected)) {
      const row = rowsOf(work).find(one => one.id === id);
      expect(row, id).toMatchObject({ token: "assignment-needs-decision", label: "Needs you" });
      const task = await page(cookie, `/t/${id}`);
      const chat = await page(cookie, `/chat?task=${id}`);
      // The one result view (task-link.ts): the task page's Result section.
      const review = await page(cookie, `/t/${id}?tab=result`);
      // The task page: the status box leads and the receipt agrees; the
      // title carries the words ONCE — no status line rides the h1 while
      // the box beneath says the same thing (concise revision).
      expect(task, id).toContain(`data-work-status="assignment-needs-decision"`);
      expect(statusOf(task).map(one => one.label), id).not.toContain(label);
      expect(task, id).not.toContain('class="badge badge-done">done');
      // The focused chat: the journey headline and the receipt.
      expect(chat, id).toContain('data-work-status="assignment-needs-decision"');
      expect(statusOf(chat).map(one => one.label), id).not.toContain(label);
      // The result's own status, as the old result page's headline chip said it.
      const shownResult = (workspaceOf(review).view as import("./browser-workspace.js").BrowserTaskView).result?.selected;
      expect(shownResult?.status.label, id).toBe("Needs you");
      // No surface calls anything shipped or deployed; the receipt names
      // what the record supports.
      for (const [name, html] of [["task", task], ["chat", chat], ["review", review]] as const) {
        expect(html, `${id} ${name}`).not.toContain("What shipped");
        expect(html, `${id} ${name}`).not.toContain("deployed</");
        expect(html, `${id} ${name}`).not.toMatch(/\bshipped\b/i);
      }
    }
    // A failed check, missing proof, and agent-attested evidence are never
    // "Verified"/"Ready to review"; acceptance is never "Checks passed".
    for (const id of ["t-checks", "t-mismatch", "t-missing", "t-attested", "t-accepted"]) {
      const task = await page(cookie, `/t/${id}`);
      expect(task, id).not.toContain("Ready to review");
      expect(task, id).not.toContain('data-work-status="ready-to-review"');
      expect(task, id).not.toContain("Checks passed");
    }
    // A failed check versus mismatched evidence: only the former says a
    // check failed, and it names the exit code.
    expect(await page(cookie, "/t/t-checks")).toContain("check failed against this build (exit 1)");
    expect(await page(cookie, "/t/t-mismatch")).not.toContain("checks failed");
    expect(await page(cookie, "/t/t-mismatch")).toContain("src/ledger.ts");
    // The receipt heading and publication line: local changes are saved;
    // a PR is "PR opened", and neither claims a merge or a deployment.
    const local = await page(cookie, "/t/t-verified");
    expect(local).toContain("<h2>Changes saved</h2>");
    expect(local).toContain("Saved on the build branch. No publication, merge, or deployment is recorded here.");
    const pr = await page(cookie, "/t/t-pr");
    expect(pr).toContain("<h2>PR opened</h2>");
    expect(pr).toContain('data-receipt-publication="opened">PR #482 was last seen open on GitHub. No merge or deployment is recorded here.');
    expect(pr).not.toContain("Merge observed");
    // No surface denies a merge or deployment it cannot see, and none calls
    // merging a person's act alone (an authorized mode may merge on green).
    for (const html of [local, pr, await page(cookie, "/t/t-pr?tab=result"), await page(cookie, "/chat?task=t-pr")]) {
      expect(html).not.toMatch(/nothing (is|was) merged|not published, merged, or deployed|stays a person|person's act/i);
    }
    // The accepted exception keeps its original failed check visible and
    // never turns the acceptance into a claim about the checks.
    const accepted = await page(cookie, "/t/t-accepted");
    expect(accepted).toContain("The project check exited 2.");
    // The result's Checks keep the failed check beside the acceptance (who, and their note), never in its place.
    expect(accepted).toMatch(/At completion: The project check failed \(exit 2\)\.<\/span><\/p><p class="meta">Accepted with an exception(?:<!-- -->)? by <span class="mono">alex<\/span>[^<]*<time[^>]*>[^<]*<\/time> — checked by hand<\/p>/);
    expect(work).not.toContain("Checks passed");
    expect(accepted).not.toContain("not passed by the machine");
    expect(work).not.toContain("not passed by the machine");
  });

  test("an admitted run's deep link opens from All projects without weakening visibility: a run outside the ceiling or the account still 404s, and the project gate stays for project-bound pages", async () => {
    const { run: alphaRun } = finished("t-alpha", "alpha result", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] });
    const { run: betaRun } = finished("t-beta", "beta result", beta, { verdict: "verified", reasons: ["the approved verification command passed"] });
    const outsideRef = seedTask("t-outside", "outside the ceiling", join(root, "forbidden"));
    const outsideRun = store.startRun({ taskRef: outsideRef, leaseId: "lease-outside", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-outside", worktree: "/pool/t-outside", now, ...presented(store, outsideRef, "builder") });
    store.finishRun(outsideRun, { outcome: "built", committed: true, now });
    const cookie = await login();
    // A fresh session with two served projects has none open.
    expect(workspaceOf(await page(cookie, "/")).openProject).toBeNull();
    // A builder's result opens on the one result view, its task page at this run; its run record stays at ?record=1.
    for (const [path, status, location] of [[`/r/${alphaRun}`, 303, `/t/t-alpha?tab=result&run=${alphaRun}`], [`/r/${betaRun}`, 303, `/t/t-beta?tab=result&run=${betaRun}`],
      [`/r/${alphaRun}?record=1`, 200, null], [`/r/${outsideRun}`, 404, null], [`/r/${outsideRun}?record=1`, 404, null], ["/r/999999", 404, null]] as const) {
      const response = await fetch(url(path), { headers: { cookie }, redirect: "manual" });
      expect(response.status, path).toBe(status);
      expect(response.headers.get("location"), path).toBe(location);
    }
    const resultPage = await page(cookie, `/r/${alphaRun}`);
    expect(resultPage).toContain("alpha result");
    const runPage = await page(cookie, `/r/${alphaRun}?record=1`);
    expect(runPage).toContain(`Build #${alphaRun}`);
    expect(runPage).toContain("t-alpha");
    // Selected-result links keep working through the same door, and the
    // Work roll-up lists both projects with their labels.
    const work = await page(cookie, "/");
    expect(rowsOf(work).map(row => row.id).sort()).toEqual(["t-alpha", "t-beta"]);
    expect(work).not.toContain("t-outside");
    // Project-bound pages still defer to the opener exactly as before.
    const bound = await fetch(url("/caps"), { headers: { cookie }, redirect: "manual" });
    expect(bound.status).toBe(303);
    expect(bound.headers.get("location")).toBe("/projects?return=%2Fcaps");
    // A project-scoped account gets 404 for the other project's run — the
    // same answer as before, whatever project its session holds.
    const minted = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    expect((await fetch(url(`/r/${alphaRun}`), { headers: { cookie: member } })).status).toBe(200);
    expect((await fetch(url(`/r/${betaRun}`), { headers: { cookie: member } })).status).toBe(404);
    expect(rowsOf(await page(member, "/")).map(row => row.id)).toEqual(["t-alpha"]);
  });

  test("Work admits before it pages: exact counts, 40-row cursors reach older needs-you tasks, and excluded projects never consume a page", async () => {
    // Older needs-you tasks remain reachable, even beyond the old 200-row cap.
    // The same cursors must remain bound to the admitted project and view.
    const nextOf = (html: string): string | null => /<a href="([^"]+)" rel="next">/.exec(html)?.[1]?.replaceAll("&amp;", "&") ?? null;
    const at = (minutes: number): Date => new Date(now.getTime() - 24 * 3_600_000 + minutes * 60_000);
    // Each batch is fixture setup; no request reads its intermediate rows.
    // One commit preserves the same records without hundreds of fsyncs.
    store.transact(() => {
      for (let i = 0; i < 201; i++) {
        const id = `alpha-${String(i).padStart(3, "0")}`;
        store.createTask({ id, title: `alpha task ${i}` }, at(i));
        store.placeTask(store.refFor("built-in", id).id, alpha);
      }
    });
    store.createTask({ id: "beta-newest", title: "beta newest" }, at(300));
    store.placeTask(store.refFor("built-in", "beta-newest").id, beta);
    const cookie = await login();
    // Work names its project in its address (S2a): one project's Work, then its pages.
    const A = `project=${encodeURIComponent(alpha)}`, B = `project=${encodeURIComponent(beta)}`;
    const scoped = await page(cookie, `/?${A}`);
    const scopedRows = rowsOf(scoped).map(row => row.id);
    expect(scopedRows).toHaveLength(40);
    expect(scopedRows).not.toContain("alpha-000");
    expect(scopedRows).toContain("alpha-200");
    expect(scopedRows).not.toContain("beta-newest");
    expect(countsOf(scoped)).toEqual({ All: 201, "Needs you": 201, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    expect(scoped).not.toContain("200+");
    expect(scoped).not.toContain("data-work-bound");
    expect(scoped).not.toContain('<div class="k-empty">');
    const firstNext = nextOf(scoped)!;
    expect(firstNext).toContain("cursor=");
    const seen = [...scopedRows];
    let next: string | null = firstNext;
    while (next !== null) {
      const html = await page(cookie, next);
      const rows = rowsOf(html).map(row => row.id);
      expect(rows.length).toBeLessThanOrEqual(40);
      expect(countsOf(html)).toEqual({ All: 201, "Needs you": 201, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
      seen.push(...rows);
      expect(seen.length).toBeLessThanOrEqual(201);
      next = nextOf(html);
    }
    expect(seen).toHaveLength(201);
    expect(new Set(seen).size).toBe(201);
    expect(seen.at(-1)).toBe("alpha-000");
    const needs = await page(cookie, `/?${A}&view=needs-you`);
    const olderNeeds = await page(cookie, nextOf(needs)!);
    expect(rowsOf(olderNeeds)).toHaveLength(40);
    expect(rowsOf(olderNeeds).some(row => scopedRows.includes(row.id))).toBe(false);
    const wrongView = new URL(firstNext, base);
    wrongView.searchParams.set("view", "needs-you");
    expect((await fetch(wrongView, { headers: { cookie } })).status).toBe(400);
    // Shortcut views query their complete admitted set, independent of All's page.
    const running = await page(cookie, `/?${A}&view=running`);
    expect([running.includes('<div class="k-empty">'), rowsOf(running)]).toEqual([true, []]);
    expect(running).toContain("Nothing is running right now.");
    expect(nextOf(running)).toBeNull();
    const completed = await page(cookie, `/?${A}&view=completed`);
    expect(completed).toContain("Nothing has finished in this view yet.");
    expect(nextOf(completed)).toBeNull();
    store.cancelTask("alpha-000", now);
    // A cursor is bound to its project: the same page of another project is refused.
    const otherProject = new URL(firstNext, base);
    otherProject.searchParams.set("project", beta);
    expect((await fetch(otherProject, { headers: { cookie } })).status).toBe(400);
    const small = await page(cookie, `/?${B}`);
    expect(rowsOf(small).map(row => row.id)).toEqual(["beta-newest"]);
    expect(nextOf(small)).toBeNull();
    expect(countsOf(small)).toEqual({ All: 1, "Needs you": 1, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    expect(await page(cookie, `/?${B}&view=completed`)).toContain("Nothing has finished in this view yet.");

    // 501 newer tasks in a repository outside the ceiling: the roll-up's
    // window belongs to admitted tasks, so the page is full and honest —
    // never the false empty claim the old post-filter produced.
    const forbidden = join(root, "forbidden");
    store.transact(() => {
      for (let i = 0; i < 501; i++) {
        const id = `foreign-${String(i).padStart(3, "0")}`;
        store.createTask({ id, title: `foreign task ${i}` }, at(1_000 + i));
        store.placeTask(store.refFor("built-in", id).id, forbidden);
      }
    });
    const all = await login();
    expect(workspaceOf(await page(all, "/")).openProject).toBeNull();
    const rollup = await page(all, "/");
    const rollupRows = rowsOf(rollup).map(row => row.id);
    expect(rollupRows).toHaveLength(40);
    expect(rollupRows.filter(id => id.startsWith("foreign-"))).toEqual([]);
    expect(rollupRows).toContain("beta-newest");
    expect(rollupRows).toContain("alpha-200");
    expect(rollupRows).not.toContain("alpha-001");
    expect(rollup).not.toContain('<div class="k-empty">');
    expect(countsOf(rollup)).toEqual({ All: 202, "Needs you": 201, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    expect(nextOf(rollup)).not.toBeNull();
    // The chrome badge uses the same exact admitted count, not only this page.
    const waitingBadge = railNeedsOf(rollup);
    expect(waitingBadge).not.toBeNull();
    expect(Number(waitingBadge)).toBe(countsOf(rollup)['Needs you']);
    expect(workspaceOf(rollup).crew.every(one => !one.id.startsWith('foreign-'))).toBe(true);

    // A project-scoped account admitted to alpha alone sees alpha's newest
    // 40-row page, nothing foreign, nothing from beta — with no project selected.
    const minted = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    const memberRows = rowsOf(await page(member, "/")).map(row => row.id);
    expect(memberRows).toHaveLength(40);
    expect(memberRows.every(id => id.startsWith("alpha-"))).toBe(true);
    expect(memberRows).not.toContain("beta-newest");
    // A member of two projects opens Work and an admitted run without
    // selecting a project (the review's third check, kept permanent): the
    // session lands on its first admitted project, bounded and honest.
    const { run } = finished("t-visible", "visible result", beta, { verdict: "verified", reasons: ["the approved verification command passed"] });
    const minted2 = store.mintInvite("approver", "alex", now, undefined, [alpha, beta]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted2.token, name: "member2", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member2 = await login("member2", memberPassword);
    const memberWork = await fetch(url(`/?${A}`), { headers: { cookie: member2 }, redirect: "manual" });
    expect(memberWork.status).toBe(200);
    const memberHtml = drawnPage(await memberWork.text());
    const memberWorkRows = rowsOf(memberHtml).map(row => row.id);
    expect(memberWorkRows).toHaveLength(40);
    expect(memberWorkRows.every(id => id.startsWith("alpha-"))).toBe(true);
    expect(countsOf(memberHtml)).toEqual({ All: 201, "Needs you": 200, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    expect(nextOf(memberHtml)).not.toBeNull();
    expect((await fetch(url(`/r/${run}?record=1`), { headers: { cookie: member2 }, redirect: "manual" })).status).toBe(200);
    expect(rowsOf(await page(member2, `/?${B}`)).map(row => row.id).sort()).toEqual(["beta-newest", "t-visible"]);

    // Unplaced rows ride every project-bound read the store makes, and a
    // project-scoped account may not see them: 201 newer unplaced tasks
    // must neither appear for the member nor spend its page.
    store.transact(() => {
      for (let i = 0; i < 201; i++) store.createTask({ id: `unplaced-${String(i).padStart(3, "0")}`, title: `unplaced task ${i}` }, at(2_000 + i));
    });
    const memberAfter = await page(member2, `/?${B}`);
    expect(rowsOf(memberAfter).map(row => row.id).sort()).toEqual(["beta-newest", "t-visible"]);
    expect(memberAfter).not.toContain("data-work-bound");
    const memberAlpha = await page(member2, `/?${A}`);
    expect(rowsOf(memberAlpha).map(row => row.id)).toHaveLength(40);
    expect(rowsOf(memberAlpha).some(row => row.id.startsWith("unplaced-"))).toBe(false);
    expect(countsOf(memberAlpha)).toEqual({ All: 201, "Needs you": 200, Ready: 0, Running: 0, Queued: 0, Complete: 0 });
    expect(nextOf(memberAlpha)).not.toBeNull();
    // The unrestricted viewer still sees unplaced rows, newest first among
    // the admitted projects, with the honest bound.
    const withUnplaced = rowsOf(await page(all, "/")).map(row => row.id);
    expect(withUnplaced).toHaveLength(40);
    expect(withUnplaced.filter(id => id.startsWith("unplaced-"))).toHaveLength(40);
    // 700 newer unplaced tasks the member cannot see (past the legacy
    // read's 500-row ceiling): the store binds the member's admission and
    // the unplaced exclusion before the limit, so its permitted work is
    // listed in full, with no bound and no "read was cut short" notice —
    // never an empty page (the reviewer's fifth boundary case).
    store.transact(() => {
      for (let i = 201; i < 700; i++) store.createTask({ id: `unplaced-${String(i).padStart(3, "0")}`, title: `unplaced task ${i}` }, at(2_000 + i));
    });
    const hidden = await page(member2, `/?${B}`);
    expect(rowsOf(hidden).map(row => row.id).sort()).toEqual(["beta-newest", "t-visible"]);
    expect(hidden).not.toContain("data-work-bound");
    expect(hidden).not.toContain("unproven");
    expect(hidden).not.toContain("500-record");
    expect(hidden).not.toContain('<div class="k-empty">');
    expect(countsOf(hidden)).toMatchObject({ Running: 0, Complete: 0 });
    expect(countsOf(hidden).All).toBe(2);
    // Work across every admitted project (no project named): the member's two projects, exact counts and a cursor,
    // without admitting any unplaced rows.
    const memberFirst = await page(member2, "/");
    const memberFirstRows = rowsOf(memberFirst).map(row => row.id);
    expect(memberFirstRows).toHaveLength(40);
    expect(memberFirstRows.every(id => id.startsWith("alpha-") || id === "beta-newest" || id === "t-visible")).toBe(true);
    expect(countsOf(memberFirst)).toMatchObject({ All: 203, Running: 0, Complete: 0 });
    expect(nextOf(memberFirst)).not.toBeNull();
    // The unrestricted viewer still sees the unplaced rows, newest first.
    const unrestricted = rowsOf(await page(all, "/")).map(row => row.id);
    expect(unrestricted).toHaveLength(40);
    expect(unrestricted[0]).toBe("unplaced-699");
    expect(unrestricted.every(id => id.startsWith("unplaced-"))).toBe(true);
  });

  test("a build's own record page links its result views to itself: See what failed opens that page's Checks", async () => {
    const { run } = finished("t-record-checks", "Escape quotes", alpha, { verdict: "refuted", reasons: ["the repository's approved verification command exited 1"] });
    const cookie = await login();
    const record = await page(cookie, `/r/${run}?record=1`);
    const hrefs = [...record.matchAll(/<a href="([^"]+)"[^>]*>See what failed<\/a>/g)].map(m => (m[1] as string).replaceAll("&amp;", "&"));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href).toBe(`/r/${run}?record=1&tab=checks`);
      const opened = await fetch(url(href), { headers: { cookie }, redirect: "manual" });
      expect(opened.status, href).toBe(200);
      expect(drawnPage(await opened.text())).toMatch(/data-result-view="checks"(?![^>]*hidden)/);
    }
  });

  test("retired review records do not replace saved check results; older runs and acceptance retain exact history", async () => {
    // Two finished builds on one task: the older one (A) verified, and the
    // newer result (B) verified too — B is what every surface projects,
    // and A's own run page must keep A's verdict whatever B's review does.
    const { ref, run: older } = finished("t-rev", "Review me", alpha, { verdict: "verified", reasons: ["the approved verification command passed"] });
    const latest = store.startRun({ taskRef: ref, leaseId: "lease-t-rev-2", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-rev", worktree: "/pool/t-rev-2", now: new Date(now.getTime() - 900_000), ...presented(store, ref, "builder") });
    storeEvidence(store, root, latest, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n", "utf8"), "git diff --no-ext-diff 0000..HEAD (exit 0)", now, { captureStatus: "ok" });
    storeEvidence(store, root, latest, "handoff", "handoff.json", handoffBytes(latest, { conclusion: "Finished again.", changes: [], verification: [], followUps: [] }), "composed at completion", now);
    store.finishRun(latest, { outcome: "built", committed: true, now: new Date(now.getTime() - 600_000) });
    store.saveProofVerdict(latest, "refuted", ["the repository's approved verification command exited 1"], now);
    store.setTaskState("t-rev", "done", new Date(now.getTime() - 600_000));
    register(store, { name: "night-shift-1", host: "here", capacity: 2, repos: [alpha], now, newToken: () => "tok-night-1" });
    const cookie = await login();
    await openProject(cookie, alpha);
    const surfaces = async (): Promise<Record<string, { token: string | undefined; label: string | undefined }>> => {
      const work = rowsOf(await page(cookie, "/")).find(row => row.id === "t-rev");
      const task = await page(cookie, "/t/t-rev");
      const chat = await page(cookie, "/chat?task=t-rev");
      // The one result view (task-link.ts): the task page's Result section.
      const review = await page(cookie, "/t/t-rev?tab=result");
      const reviewed = (workspaceOf(review).view as import("./browser-workspace.js").BrowserTaskView).result?.selected;
      const run = await page(cookie, `/r/${latest}?record=1`);
      expect(resultMarksOf(run)).toHaveLength(1); // The header says it once; Checks keeps the recorded verdict.
      // The title never repeats the box (concise revision): the h1 is the
      // bare title, and the status box is the page's only status line.
      expect(task).toContain('<h1>Review me</h1>');
      const current = /<div class="k-sec" data-task-status="true" data-work-status="([^"]+)" data-headline="([^"]+)"/.exec(task);
      expect(current).not.toBeNull();
      return {
        work: { token: work?.token, label: work?.label },
        receipt: { token: current?.[1], label: current?.[2] },
        chat: {
          token: /data-assignment="t-rev" data-work-status="([^"]+)"/.exec(chat)?.[1],
          label: /<h2 class="assignment-state status-headline"><i aria-hidden="true"><\/i>([^<]+)<\/h2>/.exec(chat)?.[1],
        },
        cockpit: { token: reviewed?.status.token, label: reviewed?.status.label },
        run: resultMarksOf(run)[0] ?? { token: undefined, label: undefined },
      };
    };
    const agree = (seen: Record<string, { token: string | undefined; label: string | undefined }>, token: string, label: string): void => {
      for (const [name, one] of Object.entries(seen)) {
        expect(one, name).toEqual({ token, label });
      }
    };
    // This historical fixture lacks current candidate/scope bindings. Every
    // current surface says Needs you; saved failed checks stay history.
    agree(await surfaces(), "assignment-needs-decision", "Needs you");

    // Queued: one primary status on every surface; the receipt and the
    // status box carry the earlier verdict as history, in the same words.
    const first = store.requestReview(latest, "alex", now);
    if (!first.ok) throw new Error(first.reason);
    agree(await surfaces(), "assignment-needs-decision", "Needs you");
    const queuedTask = await page(cookie, "/t/t-rev");
    // The receipt's history sentence sits behind a native disclosure (concise pass, 2026-09-13) — the same words, secondary.
    expect(queuedTask).toContain('check failed against this build (exit 1)');
    expect(await page(cookie, "/t/t-rev?tab=result")).toContain('data-review-state="queued"');
    // The receipt's criteria label still reads from the stored verdict.
    expect(queuedTask).toContain("the agent&#x27;s own word — not checked");
    expect((await viewsOf(cookie))["t-rev"]).toEqual(["all", "needs-you", "ready"]);
    // The older run keeps its own record: nothing masks a selected result. Its verdict recorded a pass, but it saved
    // no check this page can read, so it is never called passed (task-status.ts approvedCheckOf).
    const olderPage = await page(cookie, `/r/${older}?record=1`);
    expect(resultMarksOf(olderPage).map(one => one.token)).toEqual(["check-unreadable"]);
    expect(olderPage).not.toContain("Waiting for review");

    // A live historical reviewer does not turn current work into Reviewing.
    const admitted = store.admitReview(first.id, { runner: "night-shift-1", token: "tok-night-1", provider: "claude", model: "sonnet" }, now);
    if (!admitted.ok) throw new Error(admitted.reason);
    agree(await surfaces(), "assignment-needs-decision", "Needs you");
    expect((await viewsOf(cookie))["t-rev"]).toEqual(["all", "needs-you", "ready"]);
    expect(rowsOf(await page(cookie, "/?view=running")).map(row => row.id)).not.toContain("t-rev");
    const liveTask = await page(cookie, "/t/t-rev");
    expect(await peekOf(cookie, alpha)).toContain("0 running");
    expect(await page(cookie, "/projects")).not.toContain("1 running");
    const historyWindow = new Window();
    try {
      historyWindow.document.body.innerHTML = liveTask;
      const attempts = historyWindow.document.querySelector('#attempts')!;
      expect(attempts.textContent).not.toContain("never finished");
      expect(attempts.querySelector('.badge-running')?.textContent).toBe("Running");
      // The reviewer's run is named as the review it is, and is the one running.
      expect(liveTask).toMatch(new RegExp(`<a href="/r/${admitted.reviewerRunId}" class="mono">Review #${admitted.reviewerRunId}</a> <span class="[^"]*badge-running">Running</span>`));
    } finally { await historyWindow.happyDOM.close(); }
    expect(await page(cookie, "/chat?task=t-rev")).not.toContain('class="card task-journey"');
    // A lost reviewer stays unfinished; a null outcome alone is no proof
    // that it is still working. Restore the heartbeat for the next case.
    store.touchRunner('night-shift-1', new Date(now.getTime() - 3_600_000));
    const orphan = await page(cookie, '/t/t-rev');
    expect(orphan).toMatch(new RegExp(`<a href="/r/${admitted.reviewerRunId}" class="mono">Review #${admitted.reviewerRunId}</a> <span class="[^"]*">Never finished</span>`));
    expect(await peekOf(cookie, alpha)).toContain("0 running");
    expect(orphan).toContain('data-task-status="true" data-work-status="assignment-needs-decision" data-headline="Needs you"');
    store.touchRunner('night-shift-1', now);

    // A failed historical reviewer does not offer another review attempt.
    store.finishRun(admitted.reviewerRunId, { outcome: "failed", reason: "reviewer-agent", now });
    store.stampReviewRequestOutcome(first.id, "reviewer-agent");
    agree(await surfaces(), "assignment-needs-decision", "Needs you");
    const failedTask = await page(cookie, "/t/t-rev");
    expect(await page(cookie, "/t/t-rev?tab=result")).toContain("<summary>Previous assessments</summary>");
    expect(failedTask).not.toContain("/retry-review");
    expect((await viewsOf(cookie))["t-rev"]).toEqual(["all", "needs-you", "ready"]);

    // Historical exception acceptance never invents missing current candidate
    // bindings or marks the assignment Complete. Its exact record stays readable.
    store.acceptProof(latest, "alex", "checked by hand", now);
    agree(await surfaces(), "assignment-needs-decision", "Needs you");
    expect(await page(cookie, "/t/t-rev?tab=result")).toContain('data-review-state="retryable"');
    expect(store.proofAcceptance(latest)?.note).toBe("checked by hand");
    expect(store.proofVerdictFor(latest)?.verdict).toBe("refuted");
    expect(await page(cookie, "/t/t-rev")).not.toContain("data-receipt-review=");
  });

  test("a project-scoped account gets its own project's live flow stream with presence, never another project's", async () => {
    const { flowFromSteps } = await import("./flows.js");
    const definitionJson = JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null));
    const own = store.createFlow({ repo: alpha, name: "Support", by: "alex", definitionJson }, now);
    const other = store.createFlow({ repo: beta, name: "Billing", by: "alex", definitionJson }, now);
    const minted = store.mintInvite("approver", "alex", now, undefined, [alpha]);
    expect(store.consumeInviteAndCreateAccount({ tokenValue: minted.token, name: "member", credentialHash: hashPassword(memberPassword) }, now).ok).toBe(true);
    const member = await login("member", memberPassword);
    const abort = new AbortController();
    const live = await fetch(url(`/live?room=${encodeURIComponent(`flow:${own}`)}`), { headers: { cookie: member }, redirect: "manual", signal: abort.signal });
    expect(live.status).toBe(200);
    expect(live.headers.get("content-type")).toBe("text/event-stream");
    const reader = live.body!.getReader();
    let text = "";
    while (!text.includes("event: here")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    expect(text).toContain("event: change");
    expect(text).toContain(`event: here\ndata: {"room":"flow:${own}","people":[]}`);
    abort.abort();
    await reader.cancel().catch(() => undefined);
    const foreign = await fetch(url(`/live?room=${encodeURIComponent(`flow:${other}`)}`), { headers: { cookie: member }, redirect: "manual" });
    expect(foreign.status).toBe(404);
    expect(foreign.headers.get("content-type")).not.toBe("text/event-stream");
    await foreign.text();
    // With All projects open, the stream names its own flow's project too: no project chooser redirect.
    const everything = new AbortController();
    const operator = await fetch(url(`/live?room=${encodeURIComponent(`flow:${other}`)}`), { headers: { cookie: await login() }, redirect: "manual", signal: everything.signal });
    expect(operator.status).toBe(200);
    expect(operator.headers.get("content-type")).toBe("text/event-stream");
    everything.abort();
  });

  test("the Needs-you count is one number per session: a flow page and a task page in different projects agree with Needs you", async () => {
    const { flowFromSteps } = await import("./flows.js");
    finished("t-a1", "Alpha result", alpha, { verdict: "verified", reasons: [] });
    finished("t-b1", "Beta result", beta, { verdict: "verified", reasons: [] });
    finished("t-b2", "Second beta result", beta, { verdict: "verified", reasons: [] });
    const flow = store.createFlow({ repo: alpha, name: "Support", by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null)) }, now);
    const cookie = await login();
    const badgeOf = async (path: string): Promise<{ sidebar: number; navigation: number | undefined; href: string | undefined }> => {
      const html = await page(cookie, path);
      // The rail's Work wears the one Needs-you count (S2a), and the count opens Work's Needs you for the project in view.
      const workspace = workspaceOf(html);
      const work = workspace.navigation.find(one => one.label === "Work");
      expect(workspace.needsYou?.count ?? 0, path).toBe(work?.count ?? 0);
      return { sidebar: Number(railNeedsOf(html)), navigation: work?.count, href: workspace.needsYou?.href };
    };
    const surfaces = ["/flows/" + flow, "/t/t-b1", "/chat"];
    // All projects open: every surface counts Needs you across both projects; so does Work, which always shows all.
    const everything = countsOf(await page(cookie, "/?view=needs-you"))["Needs you"];
    expect(everything).toBe(3);
    for (const path of [...surfaces, "/"]) expect(await badgeOf(path), path).toEqual({ sidebar: 3, navigation: 3, href: "/?view=needs-you" });
    // One project open: the flow (alpha) and the task (beta) both count alpha's Needs you, and link there.
    await selectProject(cookie, alpha);
    const alphaOnly = countsOf(await page(cookie, `/?project=${encodeURIComponent(alpha)}&view=needs-you`))["Needs you"];
    expect(alphaOnly).toBe(1);
    for (const path of surfaces) expect(await badgeOf(path), path).toEqual({ sidebar: 1, navigation: 1, href: `/?project=${encodeURIComponent(alpha)}&view=needs-you` });
    // Work names its own scope: every project unless its address names one.
    expect(await badgeOf("/")).toEqual({ sidebar: 3, navigation: 3, href: "/?view=needs-you" });
    expect(await badgeOf(`/?project=${encodeURIComponent(beta)}`)).toEqual({ sidebar: 2, navigation: 2, href: `/?project=${encodeURIComponent(beta)}&view=needs-you` });
    // A change from outside this console (a worker, the CLI) shows on the very next page, as on the Needs you tab.
    finished("t-a2", "Another alpha result", alpha, { verdict: "verified", reasons: [] });
    expect(countsOf(await page(cookie, `/?project=${encodeURIComponent(alpha)}&view=needs-you`))["Needs you"]).toBe(2);
    expect(await badgeOf("/flows/" + flow)).toEqual({ sidebar: 2, navigation: 2, href: `/?project=${encodeURIComponent(alpha)}&view=needs-you` });
  });
});
