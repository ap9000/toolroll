/**
 * The console server: task pages — the portfolio, queue, task detail,
 * live peek and phase route.
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openStore, typedNotesFor, type Store } from "./store.js";
import { acquire, release } from "./claim.js";
import { register, hashToken } from "./runner.js";
import { addApprover, approvalOf, approve, propose } from "./scope.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { createDecisionServer, SENSITIVE_INPUT } from "./serve.js";
import { routeOfTask } from "./agentconfig.js";
import { projectRoute } from "./phase-routing.js";
import { Window } from "happy-dom";
import { presented, renderedHtmlOf, sealScopeFixture, T0, workListOf, workNeedsRowsOf, workspaceOf } from "../test/serve-kit.js";
import type { BrowserTaskSection, BrowserTaskView, BrowserWorkView } from "./browser-workspace.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FormToken } from "./browser/ui/post-form.js";
import { TaskLeadCard, TaskPlanCard, TaskSectionBody } from "./browser/views/task-view-parts.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { PAGE_WORK_HEADER, PAGE_WORK_VERSION } from "./page-work-contract.js";
import { RESULT_REVIEW_SCRIPT } from "./result-review.js";
import { createDemoSandbox } from "./demo.js";
import { nativePage } from "../test/native-page.js";

describe("A2 — the live peek over real HTTP: guards, fence, and the names-only fragment", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let evidenceRoot: string;
  let poolRoot: string;
  let worktree: string;
  let approverToken: string;
  let runId: number;

  const url = (path: string) => `${base}${path}`;
  const login = async (): Promise<string> => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: approverToken }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  beforeEach(async () => {
    const { gitBlobSha1, encodeBaseTreeSnapshot } = await import("./peek.js");
    const { storeEvidence } = await import("./evidence.js");
    const { mkdirSync } = await import("node:fs");
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", new Date("2026-08-11T00:00:00.000Z")); // v24: approvals bind exact routing
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", new Date("2026-08-11T00:00:00.000Z")); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", new Date("2026-08-11T00:00:00.000Z"));
    evidenceRoot = realpathSync(mkdtempSync(join(tmpdir(), "peek-serve-ev-")));
    poolRoot = realpathSync(mkdtempSync(join(tmpdir(), "peek-serve-pool-")));
    worktree = join(poolRoot, "wt-1");
    mkdirSync(worktree);
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap");
    approverToken = added.token;

    // The claiming runner carries a real credential and the repo binding the
    // runner gate proves (MCP spec v6).
    store.saveRunner(
      { name: "night-shift-1", host: "here", capacity: 4, capacityMode: "tasks", repos: ["/repos/thing"], agents: [], registeredAt: T0.toISOString(), heartbeatAt: T0.toISOString(), retiredAt: null },
      hashToken("tok-night-shift-1"),
    );
    store.saveRunner(
      { name: "other-machine", host: "there", capacity: 4, capacityMode: "tasks", repos: [], agents: [], registeredAt: T0.toISOString(), heartbeatAt: T0.toISOString(), retiredAt: null },
      "hash2",
    );
    store.createTask({ id: "peek-1", title: "watched work" }, T0);
    const taskRef = store.refFor("built-in", "peek-1", "ours").id;
    store.placeTask(taskRef, "/repos/thing");
    const taken = acquire(store, taskRef, "night-shift-1", { token: "tok-night-shift-1", now: new Date(), ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error("claim");
    runId = store.startRun({
      taskRef,
      leaseId: taken.claim.leaseId,
      runner: "night-shift-1",
      branch: "standing-orders/peek-1",
      worktree,
      now: T0,
      ...presented(store, taskRef, "builder"),
    });
    const baseSha = "b".repeat(40);
    store.stampRun(runId, { baseRevision: baseSha });
    store.saveWorktree({
      path: worktree,
      repo: "/repos/thing",
      branch: "standing-orders/peek-1",
      runner: "night-shift-1",
      taskRef,
      createdAt: T0.toISOString(),
      leasedAt: T0.toISOString(),
      releasedAt: null,
      verified: true,
      leaseEpoch: "epoch-one",
    });

    // The frozen base: one tracked file. On disk: that file edited, plus a
    // brand-new one — the fragment must say so in names only.
    const original = Buffer.from("export const answer = 41\n");
    writeFileSync(join(worktree, "app.ts"), Buffer.from("export const answer = 42\n"));
    writeFileSync(join(worktree, "notes.md"), Buffer.from("scratch\n"));
    const snapshot = encodeBaseTreeSnapshot({
      repo: "/repos/thing",
      run: runId,
      base: baseSha,
      entries: [{ path: "app.ts", mode: "100644", sha: gitBlobSha1(original), size: original.length }],
    });
    storeEvidence(store, evidenceRoot, runId, "base-tree", "base-tree.json", Buffer.from(snapshot), "git ls-tree (exit 0)", T0, {
      captureStatus: "ok",
    });

    server = createDecisionServer({
      store,
      evidenceRoot,
      clock: () => new Date(),
      localRunner: "night-shift-1",
      poolRoot,
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
    rmSync(poolRoot, { recursive: true, force: true });
  });

  test("names and counts render; content never does; a session is required", async () => {
    const bare = await fetch(url(`/r/${runId}?fragment=peek`), { redirect: "manual" });
    expect([303, 403]).toContain(bare.status); // no session, no peek
    const cookie = await login();
    const peeked = await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } });
    expect(peeked.status).toBe(200);
    expect(peeked.headers.get("cache-control")).toBe("no-store");
    const body = await peeked.text();
    expect(body).toContain("Best-effort look");
    expect(body).toContain("app.ts");
    expect(body).toContain("notes.md");
    // Names only — never the bytes that changed.
    expect(body).not.toContain("answer = 42");
    // The run page itself carries the region and its poller.
    const page = await (await fetch(url(`/r/${runId}`), { headers: { cookie } })).text();
    expect(page).toContain("What the agent is saying");
    expect(page).toContain('id="live-transcript"');
  });

  test("the fence and the guards: epoch rotation invalidates the cached look; a finished run and a foreign machine refuse", async () => {
    const cookie = await login();
    const first = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(first).toContain("app.ts");
    // A successor occupant: file changes AND the epoch rotates. The cached
    // fragment is keyed to the dead epoch — the next look is fresh.
    writeFileSync(join(worktree, "second.ts"), "occupant two\n");
    const row = store.getWorktree(worktree);
    if (row === null) throw new Error("row");
    store.saveWorktree({ ...row, leaseEpoch: "epoch-two" });
    const second = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(second).toContain("second.ts");
    // A missing epoch (adoption path) refuses rather than guessing.
    store.saveWorktree({ ...row, leaseEpoch: null });
    const unfenced = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(unfenced).toContain("before live watching existed");
    store.saveWorktree({ ...row, leaseEpoch: "epoch-three" });
    // Another machine's build says where to look instead.
    store.saveWorktree({ ...row, leaseEpoch: "epoch-three", runner: "other-machine" });
    const foreign = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(foreign).toContain("another machine");
    store.saveWorktree({ ...row, leaseEpoch: "epoch-three", runner: "night-shift-1" });
    // A finished run points at the record, not the tree.
    store.finishRun(runId, { outcome: "built", committed: true, now: new Date() });
    const done = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(done).toContain("finished");
    expect(done).toContain("data-region-stop");
  });

  test("a released lease is superseded forever: the peek refuses finally, and the region poller stops", async () => {
    // liveClaimByLease alone would still admit a superseded lease
    // (round-4 finding 15) — the guard must prove the run's lease IS the
    // task's current live claim, and say so with the stop marker, because
    // superseded never heals.
    const cookie = await login();
    const running = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(running).toContain("app.ts");

    const leaseId = store.getRun(runId)?.leaseId;
    if (leaseId === undefined) throw new Error("run");
    release(store, leaseId, new Date());

    const gone = await (await fetch(url(`/r/${runId}?fragment=peek`), { headers: { cookie } })).text();
    expect(gone).toContain("not actively running");
    expect(gone).toContain("data-region-stop");
  });

  test("the transcript window: session-only JSON, byte offsets, replaced on shrink, final drain (arc 1)", async () => {
    const { openLiveLog } = await import("./live.js");
    const bare = await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { redirect: "manual" });
    expect([303, 403]).toContain(bare.status);
    const cookie = await login();

    // No file yet: an empty window, not an error — the view has not started.
    const empty = await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { headers: { cookie } });
    expect(empty.status).toBe(200);
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(await empty.json()).toMatchObject({ text: "", nextOffset: 0, final: false });
    // Nothing read, nothing forgotten: the key state the cursor carried comes straight back.
    expect(await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0&inkey=1`), { headers: { cookie } })).json()).toMatchObject({ records: [], inKey: true });
    // The cursor's tail is only ever marker characters this code produced: anything else sent in is never echoed.
    expect(await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0&ktail=TOPSECRET`), { headers: { cookie } })).json()).toMatchObject({ keyTail: "" });
    expect(await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0&ktail=${encodeURIComponent("-----BE|--|-|C")}`), { headers: { cookie } })).json()).toMatchObject({ keyTail: "-----BE|--|-|C" });

    const log = openLiveLog(evidenceRoot, runId);
    log?.observe({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "hello operator" }] } });
    log?.close();

    const first = await (await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { headers: { cookie } })).json() as { text: string; nextOffset: number; final: boolean };
    expect(first.text).toBe("hello operator\n");
    expect(first.final).toBe(false); // the run is still live
    const again = await (await fetch(url(`/r/${runId}?fragment=transcript&from=${first.nextOffset}`), { headers: { cookie } })).json();
    expect(again).toMatchObject({ text: "", nextOffset: first.nextOffset });

    // An offset past the file is `replaced` — the client restarts visibly.
    const shrunk = await fetch(url(`/r/${runId}?fragment=transcript&from=99999`), { headers: { cookie } });
    expect(shrunk.status).toBe(409);
    expect(await shrunk.json()).toMatchObject({ error: "replaced" });
    // A malformed offset refuses outright.
    expect((await fetch(url(`/r/${runId}?fragment=transcript&from=-1`), { headers: { cookie } })).status).toBe(400);

    // Finalize the run: the drain returns the tail and says final.
    store.finishRun(runId, { outcome: "built", reason: null, now: new Date() });
    const drained = await (await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { headers: { cookie } })).json() as { final: boolean; text: string };
    expect(drained.text).toBe("hello operator\n");
    expect(drained.final).toBe(true);

    // The records shape names its file: an offset sent with another file's generation starts over.
    const records = await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0`), { headers: { cookie } })).json() as { gen: string; records: unknown[]; notes: unknown[] };
    expect(records.records).toEqual(expect.arrayContaining([expect.objectContaining({ k: "say", t: ["hello operator"] })]));
    expect((await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0&gen=records:1:1`), { headers: { cookie } })).status).toBe(409);
    // Another machine's run is never read from this one's disk, in either shape; its notes still answer.
    store.handle.prepare("UPDATE run SET runner = 'other-machine' WHERE id = ?").run(runId);
    expect(await (await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { headers: { cookie } })).json()).toEqual({ error: "off" });
    expect(await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0`), { headers: { cookie } })).json()).toEqual({ error: "off", notes: [], older: 0 });
  });

  test("the transcript window withholds commands unless the run's own answer is on, whatever the file says (v136)", async () => {
    const { serializeLiveRecord } = await import("./live-records.js");
    const { liveLogPath } = await import("./live.js");
    const { captureRunLiveDetail } = await import("./store.js");
    const cookie = await login();
    const at = new Date().toISOString();
    mkdirSync(join(evidenceRoot, "live"), { recursive: true });
    writeFileSync(liveLogPath(evidenceRoot, runId), [
      { k: "open", at, detail: "commands" },
      { k: "step", at, id: "s1", kind: "command", target: "cat ~/.ssh/id_ed25519" },
      { k: "done", at, id: "s1", ok: true, out: ["ssh-ed25519 AAAA"] },
    ].map(record => `${serializeLiveRecord(record as never)}\n`).join(""));
    const read = async () => ({
      records: await (await fetch(url(`/r/${runId}?fragment=transcript&shape=records&from=0`), { headers: { cookie } })).text(),
      text: await (await fetch(url(`/r/${runId}?fragment=transcript&from=0`), { headers: { cookie } })).text(),
    });
    // No captured answer (a run from before v136): off, in both shapes.
    const off = await read();
    expect(off.records).not.toMatch(/id_ed25519|AAAA|"detail":"commands"/);
    expect(off.text).not.toMatch(/id_ed25519|AAAA/);
    // The run's own answer on: shown.
    captureRunLiveDetail(store, runId, true, new Date());
    const on = await read();
    expect(on.records).toContain("id_ed25519");
    expect(on.records).toContain("AAAA");
  });

  test("steering: a browser session files a note; the task page shows its state (arc 1)", async () => {
    const cookie = await login();
    const taskHtml = await (await fetch(url("/t/peek-1"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(taskHtml)?.[1] ?? "";
    expect(csrf).not.toBe("");

    const posted = await fetch(url("/t/peek-1/steer"), {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, note: "look at the retry path first" }).toString(),
    });
    expect(posted.status).toBe(303);
    const after = await (await fetch(url("/t/peek-1"), { headers: { cookie } })).text();
    expect(after).toContain("look at the retry path first");

    // Without a session cookie, steering does not exist as a surface.
    const bare = await fetch(url("/t/peek-1/steer"), {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ note: "no session" }).toString(),
    });
    expect([303, 401, 403]).toContain(bare.status);
    expect(store.listSteerNotes(store.refFor("built-in", "peek-1", "ours").id).length).toBe(1);
  });

  test("the install assets serve pre-auth with their disciplines; sw.js has no fetch handler (arc 3)", async () => {
    const manifest = await fetch(url("/manifest.webmanifest"));
    expect(manifest.status).toBe(200);
    const parsed = (await manifest.json()) as Record<string, unknown>;
    expect(parsed["display"]).toBe("standalone");
    expect(parsed["scope"]).toBe("/");
    const worker = await fetch(url("/sw.js"));
    expect(worker.status).toBe(200);
    expect(worker.headers.get("x-content-type-options")).toBe("nosniff");
    expect(worker.headers.get("cache-control")).toBe("no-store");
    expect(worker.headers.get("content-security-policy")).toBe("default-src 'none'");
    const body = await worker.text();
    expect(body).toContain("notificationclick");
    expect(body).not.toContain('addEventListener("fetch"');
    expect((await fetch(url("/icon-192.png"))).status).toBe(200);
    expect((await fetch(url("/apple-touch-icon.png"))).status).toBe(200);
  });

  test("the typefaces serve pre-auth as woff2, exact names only, and the page CSP admits them", async () => {
    const font = await fetch(url("/fonts/geist-sans-400.woff2"));
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("x-content-type-options")).toBe("nosniff");
    expect(font.headers.get("cache-control")).toBe("public, max-age=3600");
    const bytes = Buffer.from(await font.arrayBuffer());
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("wOF2");
    expect((await fetch(url("/fonts/geist-mono-600.woff2"))).status).toBe(200);
    // Unknown names fall through to the ordinary unauthenticated refusal —
    // a redirect to sign-in, never a read and never a server error.
    expect((await fetch(url("/fonts/other.woff2"), { redirect: "manual" })).status).toBe(303);
    const login = await fetch(url("/login"));
    expect(login.headers.get("content-security-policy")).toContain("font-src 'self'");
  });

  test("push enrollment is a password ceremony and validates the endpoint (arc 3)", async () => {
    const cookie = await login();
    // This suite's server has no telegram file, so /settings is off — any
    // authenticated page carries the same session csrf.
    const taskHtml = await (await fetch(url("/t/peek-1"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(taskHtml)?.[1] ?? "";
    const post = (body: Record<string, string>) =>
      fetch(url("/push/subscribe"), {
        method: "POST",
        redirect: "manual",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body).toString(),
      });
    // No password: refused with words, nothing enrolled.
    const bare = await post({ csrf, endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: "x", auth: "y" });
    expect(bare.status).toBe(303);
    expect(bare.headers.get("location")).toContain("password");
    // Password + a NON-allow-listed endpoint: refused.
    const evil = await post({ csrf, token: approverToken, endpoint: "https://evil.example.com/x", p256dh: "x", auth: "y" });
    expect(evil.headers.get("location")).toContain("push%20service");
    expect(store.listPushSubscriptions().length).toBe(0);
  });
});

describe("the portfolio and the scope bar (portfolio arc, slice 1a)", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let approverToken: string;
  let evidenceRoot: string;

  const T0 = new Date("2026-08-11T00:00:00.000Z");
  const url = (path: string) => `${base}${path}`;

  const login = async (): Promise<string> => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: approverToken }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  const boot = async (options: Record<string, unknown> = {}) => {
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), ...options });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  };

  const seedTaskIn = (id: string, title: string, repo: string): number => {
    store.createTask({ id, title }, T0);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    return ref;
  };

  /** A parked decision with one reversible and one irreversible option. */
  const seedDecisionIn = (id: string, repo: string, question: string): number => {
    const ref = seedTaskIn(id, `decide ${id}`, repo);
    sealScopeFixture(store, id, approverToken);
    const run = store.startRun({
      taskRef: ref, leaseId: `lease-${id}`, runner: "b1",
      branch: `standing-orders/${id}`, worktree: `/pool/${id}`, now: T0,
      ...presented(store, ref, "builder"),
    });
    store.finishRun(run, { outcome: "parked", reason: "decision:1", now: T0 });
    return store.saveDecision(
      {
        run,
        urgency: "blocking",
        recap: `why ${id} stopped`,
        question,
        options: [
          { id: "keep", label: "Keep and backfill", consequence: "reversible cleanup later", reversible: true },
          { id: "drop", label: "Drop it", consequence: "it does not come back", reversible: false },
        ],
        recommendation: "keep",
      },
      T0,
    );
  };

  /** A terminal run inside the 24h window; measured only when cost is given. */
  const seedRunIn = (
    id: string, title: string, repo: string, outcome: "built" | "failed",
    costUsd: number | null, tokens?: { tokensIn: number; tokensOut: number },
  ): number => {
    const ref = seedTaskIn(id, title, repo);
    const now = new Date();
    const run = store.startRun({
      taskRef: ref, leaseId: `lease-${id}`, runner: "b1", provider: "claude",
      branch: `standing-orders/${id}`, worktree: `/pool/${id}`, now,
      ...presented(store, ref, "builder"),
    });
    store.stampProviderStart(run, now);
    if (costUsd !== null || tokens !== undefined) {
      store.recordUsage(run, {
        tokensIn: tokens?.tokensIn ?? 100, tokensOut: tokens?.tokensOut ?? 50,
        ...(costUsd === null ? {} : { costUsd }),
      });
    }
    store.finishRun(run, { outcome, ...(outcome === "failed" ? { reason: "agent" } : {}), now: new Date() });
    return run;
  };

  beforeEach(() => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-portfolio-ev-"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  const scopeBarOf = (html: string): string => {
    const start = html.indexOf('<aside class="so-sidebar">');
    if (start < 0) throw new Error("no sidebar on the page");
    const end = html.indexOf("</aside>", start);
    if (end < 0) throw new Error("unclosed sidebar on the page");
    return html.slice(start, end);
  };

  test("portfolio hygiene: a hidden project leaks into no row, count, dollar, token, or claim; fictions stay out", async () => {
    seedDecisionIn("d-main", "/repo/main", "Answer the admitted question?");
    seedDecisionIn("d-secret", "/repo/secret", "SECRET-DECIDE never renders");
    const mainRun = seedRunIn("r-main", "admitted build", "/repo/main", "built", 1.23);
    // Token usage WITHOUT cost: the tokens row must still count it
    // (commit-1 review, finding 2 — spendLine's mixed branch omits tokens).
    seedRunIn("r-side", "side build", "/repo/side", "failed", null, { tokensIn: 7_000, tokensOut: 700 });
    seedRunIn("r-secret", "SECRET-RUN title", "/repo/secret", "built", 77.77, { tokensIn: 999_000, tokensOut: 999 });
    // A stored PR URL is a URL sink: only a verified github pull URL earns
    // an anchor (commit-1 review, finding 3).
    const mainRef = store.refFor("built-in", "r-main").id;
    const pub = store.createPublicationIntent({
      run: mainRun, taskRef: mainRef, githubRepo: "acme/payments", remote: "origin",
      base: "main", head: "standing-orders/r-main", headSha: "a".repeat(40), bodyHash: "b".repeat(64), draft: false,
    }, new Date());
    store.markPublicationPushed(pub, new Date());
    store.markPublicationOpened(pub, 13, "javascript:alert(1)", new Date());
    // A live claim in the hidden project: never a running row here.
    const secretLiveRef = seedTaskIn("t-sec-live", "SECRET-LIVE work", "/repo/secret");
    register(store, { name: "secret-runner", host: "h", capacity: 1, repos: ["/repo/secret"], now: T0, newToken: () => "tok-secret" });
    const taken = acquire(store, secretLiveRef, "secret-runner", { token: "tok-secret", now: new Date(), ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error("secret claim failed in setup");

    await boot({ repos: ["/repo/main", "/repo/side"] });
    const cookie = await login();
    // The portfolio is Tasks across every project now; what waits on a person is Home. Whole responses, so the
    // workspace snapshot is held to the same rule as the page.
    const retired = await fetch(url("/workbench"), { headers: { cookie }, redirect: "manual" });
    expect(retired.status).toBe(301);
    expect(retired.headers.get("location")).toBe("/");
    const home = await (await fetch(url("/"), { headers: { cookie } })).text();
    const tasks = await (await fetch(url("/?view=all"), { headers: { cookie } })).text();
    const board = await (await fetch(url("/?view=board"), { headers: { cookie } })).text();

    // Admitted rows render; the hidden project's rows and dollars do not.
    const homeView = workspaceOf(home).view as BrowserWorkView;
    const homeRows = workNeedsRowsOf(workspaceOf(home));
    expect(homeRows.find(row => row.id === "d-main")?.line).toBe("Answer the admitted question?");
    const tasksView = workListOf(workspaceOf(tasks));
    expect(tasksView.rows.map(row => row.id).sort()).toEqual(["d-main", "r-main", "r-side"]);
    expect(workListOf(workspaceOf(board)).rows.map(row => row.id).sort()).toEqual(["d-main", "r-main", "r-side"]);
    for (const page of [home, tasks, board]) {
      expect(page).not.toContain("SECRET-DECIDE");
      expect(page).not.toContain("SECRET-RUN");
      expect(page).not.toContain("77.77");
      // The hidden live claim never renders as a running row.
      expect(page).not.toContain("secret-runner");
      expect(page).not.toContain("SECRET-LIVE");
      expect(page).not.toContain("/repo/secret");
      // Deleted fictions never render.
      expect(page).not.toContain("Pause dispatch");
      expect(page).not.toContain("idle spend");
    }

    // Every count reads the admitted projects alone: one asks, nothing of the hidden project runs or waits.
    expect(homeView.needsCount).toBe(1);
    expect(Object.fromEntries(tasksView.tabs.map(tab => [tab.key, tab.count]))).toMatchObject({ all: 3, "needs-you": 1, running: 0 });
    expect(workspaceOf(home).needsYou?.count).toBe(1);

    // A hidden project's task is simply not there, by link as by list.
    expect((await fetch(url("/t/d-secret"), { headers: { cookie } })).status).toBe(404);

    // The corrupted PR URL renders as text — the number without navigation.
    const built = await (await fetch(url("/t/r-main"), { headers: { cookie } })).text();
    expect(built).toContain("PR #13");
    expect(built).not.toContain("javascript:alert");

    // The decision card answers reversibly inline — real words, no letters,
    // no confirm field anywhere near it; the irreversible option is a link.
    const card = await (await fetch(url("/t/d-main"), { headers: { cookie } })).text();
    expect(card).toContain("decide-inline");
    expect(card).not.toContain('name="confirm"');
    expect(card).not.toContain('value="drop"');
    expect(card).toContain("Can&#x27;t be undone");
  });

  test("Home's roll-up is links-only for a question with an irreversible option, in every scope", async () => {
    seedDecisionIn("d-one", "/repo/main", "Which way?");

    await boot({ repos: ["/repo/main", "/repo/side"] });
    const cookie = await login();

    // Projectless roll-up: the decision is a link, never a form. The old address lands here.
    const landed = await fetch(url("/inbox"), { headers: { cookie } });
    expect(new URL(landed.url).pathname).toBe("/");
    for (const rollup of [await landed.text(), await (await fetch(url(`/?project=${encodeURIComponent("/repo/main")}`), { headers: { cookie } })).text()]) {
      const row = workNeedsRowsOf(workspaceOf(rollup)).find(one => one.id === "d-one");
      expect(row).toMatchObject({ line: "Which way?", question: null });
      expect(row?.action?.href).toMatch(/^\/(?:t|d)\//);
      expect(rollup).not.toContain("decide-inline");
      expect(rollup).not.toMatch(/<form[^>]*\/answer/);
    }
  });

  test("an unplaced question on an unscoped Home is links-only too — no chosen project, no forms", async () => {
    // Unplaced work in an unscoped installation (no ceiling configured).
    store.createTask({ id: "d-free", title: "decide free" }, T0);
    const ref = store.refFor("built-in", "d-free").id;
    sealScopeFixture(store, "d-free", approverToken);
    const run = store.startRun({
      taskRef: ref, leaseId: "lease-free", runner: "b1",
      branch: "standing-orders/d-free", worktree: "/pool/d-free", now: T0,
      ...presented(store, ref, "builder"),
    });
    store.finishRun(run, { outcome: "parked", reason: "decision:1", now: T0 });
    store.saveDecision(
      {
        run, urgency: "blocking", recap: "why", question: "Free-floating question?",
        options: [{ id: "keep", label: "Keep it", consequence: "fine", reversible: true }],
        recommendation: "keep",
      },
      T0,
    );

    await boot({});
    const cookie = await login();
    const inbox = await (await fetch(url("/inbox"), { headers: { cookie } })).text();
    // Unplaced work asks for its project first: Home's row is a link to the task, whose own page keeps the question.
    const row = workNeedsRowsOf(workspaceOf(inbox)).find(one => one.id === "d-free");
    expect(row).toMatchObject({ project: "Unplaced", question: null, action: { label: "Choose a project", href: "/t/d-free?version=d-free" } });
    expect(inbox).not.toContain("decide-inline");
    expect(inbox).not.toMatch(/<form[^>]*\/answer/);
    expect(await (await fetch(url("/t/d-free"), { headers: { cookie } })).text()).toContain("Free-floating question?");
  });

  test("a ceremony-bearing selected task never ships the decision script, whatever else is open", async () => {
    seedDecisionIn("d-open", "/repo/main", "Open elsewhere?");
    // A task whose page carries the password approval ceremony.
    seedTaskIn("t-approve", "needs signing", "/repo/main");
    store.saveScope({
      taskId: "t-approve", goal: "sign me", outOfScope: null, touches: [], acceptance: [],
      proposedAt: T0.toISOString(), digest: "c".repeat(32),
      approvedAt: null, approvedBy: null, approvedDigest: null,
    });

    await boot({ repo: "/repo/main" });
    const cookie = await login();

    // The question's own page carries the enhancement…
    const overview = await (await fetch(url("/t/d-open"), { headers: { cookie } })).text();
    expect(overview).toContain("decide-inline");

    // …a selected ceremony page does not — sensitive pages gain no new
    // scripts (commit-1 review, finding 1); the scope bar stays inert.
    const selected = await (await fetch(url("/t/t-approve"), { headers: { cookie } })).text();
    expect(selected).toContain('data-approval-kind="standard"');
    expect(selected).toContain('name="nonce"');
    expect(selected).not.toContain("decide-inline");
    expect(selected).not.toContain("replaceChildren");
    expect(scopeBarOf(selected)).not.toMatch(/decide-inline|<script/);
  });

  test("a reversible option posts from the card exactly as the endpoint expects", async () => {
    const decisionId = seedDecisionIn("d-tap", "/repo/main", "Tap to keep?");

    await boot({ repo: "/repo/main" });
    const cookie = await login();
    const page = await (await fetch(url("/t/d-tap"), { headers: { cookie } })).text();
    // The task page renders the partial: inline reversible form without
    // confirm, irreversible as a link.
    expect(page).toContain("decide-inline");
    expect(page).toContain(`data-decision-id="${decisionId}"`);
    expect(page).not.toContain('name="confirm"');
    expect(page).not.toContain('value="drop"');

    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1];
    if (csrf === undefined) throw new Error("no csrf on the task page");
    const posted = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, choice: "keep" }).toString(),
      redirect: "manual",
    });
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe(`/d/${decisionId}`);
  });

  test("portfolioLedgerScoped: admission binds before the limit; unfinished runs never appear", async () => {
    // More hidden recent rows than the limit, plus one admitted row —
    // the admitted row must survive the page.
    for (let i = 0; i < 5; i++) seedRunIn(`r-h${i}`, `hidden ${i}`, "/repo/hidden", "built", null);
    seedRunIn("r-adm", "the admitted one", "/repo/main", "built", 0.5);
    // An unfinished run in the admitted repo: outcome IS NOT NULL excludes it.
    const openRef = seedTaskIn("r-open", "still going", "/repo/main");
    store.startRun({
      taskRef: openRef, leaseId: "lease-open", runner: "b1",
      branch: "standing-orders/r-open", worktree: "/pool/r-open", now: new Date(),
      ...presented(store, openRef, "builder"),
    });

    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const rows = store.portfolioLedgerScoped(null, since, 3, ["/repo/main"]);
    expect(rows.some(row => row.taskId === "r-adm")).toBe(true);
    expect(rows.every(row => row.repo !== "/repo/hidden")).toBe(true);
    expect(rows.some(row => row.taskId === "r-open")).toBe(false);

    // Without admission the recent hidden rows would crowd the page.
    const naive = store.portfolioLedgerScoped(null, since, 3, null);
    expect(naive.length).toBe(3);

    await boot({ repo: "/repo/main" }); // afterEach closes a server either way
  });
});

describe("the queue (portfolio arc, slice 1b): move-to-front resolved server-side, refusals inline", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let approverToken: string;
  let evidenceRoot: string;

  const T0 = new Date("2026-08-11T00:00:00.000Z");
  const url = (path: string) => `${base}${path}`;

  const login = async (): Promise<string> => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: approverToken }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  const boot = async (options: Record<string, unknown> = {}) => {
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), repo: "/repo/main", ...options });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  };

  /** A queued task; placed in a repo when one is named, else repo-less. */
  const seed = (id: string, title: string, repo: string | null, at: Date): number => {
    store.createTask({ id, title }, at);
    const ref = store.refFor("built-in", id).id;
    if (repo !== null) store.placeTask(ref, repo);
    store.saveScope({
      taskId: id, goal: "go", outOfScope: null, touches: [], acceptance: [],
      proposedAt: at.toISOString(), digest: `d-${id}`, approvedAt: at.toISOString(), approvedBy: "alex", approvedDigest: `d-${id}`,
    });
    // A person's seal (approval policy: an approval with no recorded authority stands on nothing).
    store.handle.prepare("UPDATE task_scope SET approval_basis = 'password' WHERE task_id = ?").run(id);
    return ref;
  };

  const worker = (name: string, capacity: number): void => {
    store.saveRunner(
      { name, host: "here", capacity, repos: ["/repo/main", "/repo/other"], agents: [], registeredAt: T0.toISOString(), heartbeatAt: new Date().toISOString(), retiredAt: null },
      hashToken(`tok-${name}`),
    );
  };

  const csrf = (html: string): string => {
    const match = /name="csrf" value="(m?[0-9a-f]+)"/.exec(html);
    if (match === null) throw new Error("no csrf token on the page");
    return match[1] as string;
  };

  /** The exact no-script form the ▲ button submits (no `respond` field). */
  const frontForm = (cookie: string, token: string, task: string, column: string, revision: number) =>
    fetch(url("/queue/move"), {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ csrf: token, projectRevision: "1", queueRevision: String(revision), task, column, before: "__TOP__" }),
      redirect: "manual",
    });

  /** The order of one partition — exact repo AND assignment — as the store keeps it. */
  const partition = (repo: string | null, runner: string | null): string[] =>
    store.queueScoped("/repo/main", new Date()).filter(one => one.repo === repo && one.assignedRunner === runner).map(one => one.id);

  /** The shared column, mixed: a repo-less task first, then two of the project's. */
  const mixedColumn = (): void => {
    seed("t-any", "anywhere", null, new Date(T0.getTime() + 1_000));
    seed("t-b", "second of the project", "/repo/main", new Date(T0.getTime() + 2_000));
    seed("t-c", "third of the project", "/repo/main", new Date(T0.getTime() + 3_000));
  };

  beforeEach(() => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-queue-1b-"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("the no-script ▲ moves a card to the front of ITS partition — not before a repo-less neighbour, never a 200 alone", async () => {
    await boot();
    worker("builder-1", 2);
    mixedColumn();
    expect(partition("/repo/main", null)).toEqual(["t-b", "t-c"]);
    expect(partition(null, null)).toEqual(["t-any"]);

    const cookie = await login();
    const page = await (await fetch(url("/queue"), { headers: { cookie } })).text();
    expect(page).toContain('name="before" value="__front__"');
    const before = store.queueRevision();

    const moved = await frontForm(cookie, csrf(page), "t-c", "anyone", before);
    expect(moved.status).toBe(303);
    expect(moved.headers.get("location")).toBe("/?view=order");
    // The asserted ORDER: t-c now leads its own partition; the repo-less
    // card's partition is untouched; the revision moved exactly once.
    expect(partition("/repo/main", null)).toEqual(["t-c", "t-b"]);
    expect(partition(null, null)).toEqual(["t-any"]);
    expect(store.queueRevision()).toBe(before + 1);

    // Inside a worker's column the same button works against that column.
    store.moveTask({ taskId: "t-b", toRunner: "builder-1", beforeTaskId: null }, new Date());
    store.moveTask({ taskId: "t-c", toRunner: "builder-1", beforeTaskId: null }, new Date());
    expect(partition("/repo/main", "builder-1")).toEqual(["t-b", "t-c"]);
    const again = await frontForm(cookie, csrf(page), "t-c", "builder-1", store.queueRevision());
    expect(again.status).toBe(303);
    expect(partition("/repo/main", "builder-1")).toEqual(["t-c", "t-b"]);
  });

  test("already at the front: a no-op that still checks the revision — fresh passes, stale is the typed 409", async () => {
    await boot();
    mixedColumn();
    const cookie = await login();
    const page = await (await fetch(url("/queue"), { headers: { cookie } })).text();
    const token = csrf(page);
    const revision = store.queueRevision();

    // t-b already leads its partition: nothing moves, nothing bumps.
    const noop = await frontForm(cookie, token, "t-b", "anyone", revision);
    expect(noop.status).toBe(303);
    expect(partition("/repo/main", null)).toEqual(["t-b", "t-c"]);
    expect(store.queueRevision()).toBe(revision);

    // The same no-op over the fragment transport says so in plain text.
    const inPlace = await fetch(url("/queue/move"), {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ respond: "fragment", csrf: token, projectRevision: "1", queueRevision: String(revision), task: "t-b", column: "anyone", before: "__TOP__" }),
      redirect: "manual",
    });
    expect(inPlace.status).toBe(200);
    expect(await inPlace.text()).toBe("already at the front");

    // A stale revision on the no-op branch is refused — the branch never
    // reaches moveTask()'s CAS, so the handler makes the check itself.
    const stale = await fetch(url("/queue/move"), {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ respond: "fragment", csrf: token, projectRevision: "1", queueRevision: String(revision + 9), task: "t-b", column: "anyone", before: "__TOP__" }),
      redirect: "manual",
    });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("moved underneath you");
    expect(partition("/repo/main", null)).toEqual(["t-b", "t-c"]);
  });

  test("the sentinel is honored only inside a task's own column; a cross-column front is refused, assignment untouched", async () => {
    await boot();
    worker("builder-1", 1);
    mixedColumn();
    const cookie = await login();
    const page = await (await fetch(url("/queue"), { headers: { cookie } })).text();
    const refused = await fetch(url("/queue/move"), {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ respond: "fragment", csrf: csrf(page), projectRevision: "1", queueRevision: String(store.queueRevision()), task: "t-c", column: "builder-1", before: "__TOP__" }),
      redirect: "manual",
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("own column");
    expect(store.assignedRunnerOf(store.refFor("built-in", "t-c").id)).toBeNull();
    expect(partition("/repo/main", null)).toEqual(["t-b", "t-c"]);
  });

  test("a claim that lands after the form rendered does not bump the revision — the snapshot refuses the move, order unchanged", async () => {
    await boot();
    worker("builder-1", 2);
    mixedColumn();
    const cookie = await login();
    const page = await (await fetch(url("/queue"), { headers: { cookie } })).text();
    const revision = store.queueRevision();

    // The scheduler takes t-c between render and submit.
    const taken = acquire(store, store.refFor("built-in", "t-c").id, "builder-1", { token: "tok-builder-1", now: new Date(), ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error(`claim refused: ${taken.message}`);
    expect(store.queueRevision()).toBe(revision); // a claim is not a queue edit

    // The revision still matches, so only the fresh snapshot can catch it.
    const refused = await fetch(url("/queue/move"), {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ respond: "fragment", csrf: csrf(page), projectRevision: "1", queueRevision: String(revision), task: "t-c", column: "anyone", before: "__TOP__" }),
      redirect: "manual",
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("being taken");
    expect(store.queueRevision()).toBe(revision);
    // The free partition is t-b alone now; t-c kept its claim and its rank.
    expect(partition("/repo/main", null)).toEqual(["t-b", "t-c"]);
    expect(store.queueScoped("/repo/main", new Date()).find(one => one.id === "t-c")?.taken).toBe(true);
  });
});

describe("the task detail (portfolio arc, slice 1c): the attempt panel, the rail, the honest verbs", () => {
  let store: Store;
  let server: Server | null = null;
  let base: string;
  let approverToken: string;
  let evidenceRoot: string;

  const T0 = new Date("2026-08-11T00:00:00.000Z");
  const url = (path: string) => `${base}${path}`;

  const login = async (): Promise<string> => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: approverToken }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  const boot = async (options: Record<string, unknown> = {}) => {
    if (server !== null) await new Promise<void>(resolve => (server as Server).close(() => resolve()));
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), repo: "/repo/main", ...options });
    await new Promise<void>(resolve => (server as Server).listen(0, "127.0.0.1", resolve));
    const address = (server as Server).address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  };

  /** A task in the project with a signed scope — the store recomputes
   * the digest at filing, so the yes goes through the real ceremony. */
  const sign = (id: string): void => {
    const agreed = approve(store, id, "alex", new Date(), store.getScope(id)?.digest as string, approverToken);
    if (!agreed.ok) throw new Error(`approval refused: ${agreed.reason}`);
  };
  const seed = (id: string, title: string, agent: { provider: string; model: string } | null = null): number => {
    store.createTask({ id, title }, T0);
    const ref = store.refFor("built-in", id, "ours").id;
    store.placeTask(ref, "/repo/main");
    // A task built by another agent pins it BEFORE the scope files, so the
    // sealed route names that exact pair (v48: a run spends only as the
    // sealed build leg).
    if (agent !== null) store.pinTaskAgent(ref, agent.provider, agent.model);
    store.saveScope({
      taskId: id, goal: `goal of ${id}`, outOfScope: null, touches: [], acceptance: [],
      proposedAt: T0.toISOString(), digest: "", approvedAt: null, approvedBy: null, approvedDigest: null,
    });
    sign(id);
    return ref;
  };

  /** A live attempt: a real claim under the runner's credential, and its run. */
  const live = (id: string, ref: number, provider = "claude", model?: string): number => {
    const taken = acquire(store, ref, "night-shift-1", { token: "tok-night-shift-1", now: new Date(), ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error(`claim refused: ${taken.message}`);
    const run = store.startRun({
      taskRef: ref, leaseId: taken.claim.leaseId, runner: "night-shift-1", provider, ...(model === undefined ? {} : { model }),
      branch: `standing-orders/${id}`, worktree: `/pool/${id}`, now: new Date(Date.now() - 7 * 60_000),
      ...presented(store, ref, "builder"),
    });
    store.setRunPhase(run, "agent-running");
    store.setTaskState(id, "running", T0);
    return run;
  };

  /** A finished attempt; measured only when cost is given. */
  const finished = (id: string, ref: number, outcome: "built" | "failed", costUsd: number | null, tokens = { tokensIn: 40_000, tokensOut: 4_000 }): number => {
    const run = store.startRun({
      taskRef: ref, leaseId: `lease-${id}-${outcome}-${costUsd ?? "u"}`, runner: "night-shift-1", provider: "claude",
      branch: `standing-orders/${id}`, worktree: `/pool/${id}`, now: T0,
      ...presented(store, ref, "builder"),
    });
    store.stampProviderStart(run, T0);
    store.recordUsage(run, { ...tokens, ...(costUsd === null ? {} : { costUsd }) });
    store.finishRun(run, { outcome, ...(outcome === "failed" ? { reason: "agent" } : {}), now: T0 });
    return run;
  };

  const detailFactsOf = (html: string, groupTitle: string): { label: string; text: string }[] => {
    const view = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
    const group = (view.details ?? []).find(one => one.title === groupTitle);
    if (group === undefined) throw new Error(`no ${groupTitle} details on the page`);
    return group.facts.map(fact => ({
      label: fact.label,
      text: fact.parts.map(part => typeof part === "string" ? part : "label" in part ? part.label : part.at).join(""),
    }));
  };
  const detailTextOf = (html: string, groupTitle: string, label: string): string => {
    const fact = detailFactsOf(html, groupTitle).find(one => one.label === label);
    if (fact === undefined) throw new Error(`no ${label} row in ${groupTitle}`);
    return fact.text;
  };
  const diagWorkTokenOf = (html: string): string | undefined => {
    const view = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
    const diag = [...view.sections, ...view.manage].find(s => s.id === "task-diagnostics")?.content;
    return diag?.kind === "task-diagnostics" && diag.dispatch?.kind === "box" ? diag.dispatch.workToken : undefined;
  };

  beforeEach(async () => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-task-1c-"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
    register(store, { name: "night-shift-1", host: "here", capacity: 4, repos: ["/repo/main"], now: T0, newToken: () => "tok-night-shift-1" });
  });

  afterEach(async () => {
    if (server !== null) await new Promise<void>(resolve => (server as Server).close(() => resolve()));
    server = null;
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("a queued task says whether it can actually dispatch, including the exact worker repair", async () => {
    seed("t-ready", "tell me if this will run");
    await boot();
    const cookie = await login();

    // The runner was registered at T0 and has gone quiet. The task must not
    // merely say queued: it names the blocking gate and the one-command road.
    const offline = await (await fetch(url("/t/t-ready"), { headers: { cookie } })).text();
    expect(diagWorkTokenOf(offline)).toBe("no-worker-online");
    expect(offline).toContain("toolroll up");
    expect(offline).not.toContain("toolroll daemon install");

    // A current heartbeat for a worker bound to this project changes the
    // same durable task to a positive, equally explicit readiness answer.
    store.touchRunner("night-shift-1", new Date());
    const ready = await (await fetch(url("/t/t-ready"), { headers: { cookie } })).text();
    expect(diagWorkTokenOf(ready)).toBe("ready");
  });

  test("a cancelled dependency is shown as repair on both the task and queue", async () => {
    seed("t-blocker", "obsolete prerequisite");
    seed("t-dependent", "must not wait forever");
    seed("t-replacement", "replacement prerequisite");
    expect(store.addEdge("t-dependent", "t-blocker")).toEqual({ ok: true });
    expect(store.cancelTask("t-blocker", T0, "replaced")).toMatchObject({ ok: true });
    // All-project session: replacement candidates still come from the
    // dependent task's own project, not the sidebar's current selection.
    await boot({ repo: undefined, repos: ["/repo/main"] });
    const cookie = await login();

    const task = await (await fetch(url("/t/t-dependent"), { headers: { cookie } })).text();
    expect(diagWorkTokenOf(task)).toBe("terminal-dependency");
    expect(task).toContain('name="operation" value="replace"');
    expect(task).toContain('name="operation" value="unlink"');
    expect(task).not.toContain('name="operation" value="retry"');

    const queue = await (await fetch(url("/board?view=order"), { headers: { cookie } })).text();
    expect(queue).toContain('data-task="t-dependent"');
    expect(queue).toContain("A required task did not finish");
    expect(JSON.stringify(workspaceOf(queue).view)).toContain('"code":"terminal-dependency"');

    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(task)?.[1];
    if (csrf === undefined) throw new Error("no csrf on task");
    const replaced = await fetch(url("/t/t-dependent/repair-dependency"), {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf, blocker: "t-blocker", operation: "replace", replacement: "t-replacement" }),
      redirect: "manual",
    });
    expect(replaced.status).toBe(303);
    expect(store.blockers("t-dependent")).toEqual(["t-replacement"]);

    const waiting = await (await fetch(url("/t/t-dependent"), { headers: { cookie } })).text();
    expect(diagWorkTokenOf(waiting)).toBe("waiting-dependency");

    expect(store.cancelTask("t-replacement", T0, "also obsolete")).toMatchObject({ ok: true });
    const afterReplace = await (await fetch(url("/t/t-dependent"), { headers: { cookie } })).text();
    const csrfAgain = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(afterReplace)?.[1];
    if (csrfAgain === undefined) throw new Error("no csrf after replacement");
    const unlinked = await fetch(url("/t/t-dependent/repair-dependency"), {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf: csrfAgain, blocker: "t-replacement", operation: "unlink" }),
      redirect: "manual",
    });
    expect(unlinked.status).toBe(303);
    expect(store.blockers("t-dependent")).toEqual([]);
  });

  test("a failed dependency can be retried in place without dropping the edge", async () => {
    seed("t-failed-blocker", "repair this first");
    seed("t-after", "still needs the prerequisite");
    store.addEdge("t-after", "t-failed-blocker");
    store.setTaskState("t-failed-blocker", "failed", T0);
    await boot();
    const cookie = await login();
    const task = await (await fetch(url("/t/t-after"), { headers: { cookie } })).text();
    expect(task).toContain('name="operation" value="retry"');
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(task)?.[1];
    if (csrf === undefined) throw new Error("no csrf on task");

    const retried = await fetch(url("/t/t-after/repair-dependency"), {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ csrf, blocker: "t-failed-blocker", operation: "retry" }),
      redirect: "manual",
    });
    expect(retried.status).toBe(303);
    expect(store.getTask("t-failed-blocker")?.state).toBe("queued");
    expect(store.blockers("t-after")).toEqual(["t-failed-blocker"]);
  });

  test("saved verdicts and recovery reasons remain exact history without replacing current task status", async () => {
    const ref = seed("t-proof", "show me the proof");
    const run = finished("t-proof", ref, "built", 0.25);
    // Its process exit is on record, so what reads here is the result's own state (not Toolroll still proving it stopped).
    store.raw().prepare("INSERT INTO run_process (run, host, process_group, observed_at, exited_at) VALUES (?, ?, 0, ?, ?)").run(run, hostname(), T0.toISOString(), T0.toISOString());
    store.setTaskState("t-proof", "done", T0);
    await boot();
    const cookie = await login();

    // This legacy fixture lacks an exact approved result. Saved verdicts
    // remain history; they cannot manufacture a current completion.
    const bare = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(bare).toContain('data-work-status="assignment-needs-decision"');
    expect(bare).not.toContain('data-dispatch-status="complete-with-evidence"');
    expect(bare).toContain('data-card-kind="result-receipt"');
    expect(bare).toContain('data-receipt-publication="none">Saved on the build branch. No publication, merge, or deployment is recorded here.</p>');
    expect(bare).toContain('data-work-status="assignment-needs-decision"');
    expect(bare).toContain("Needs you");

    const sha256 = createHash("sha256").update("").digest("hex");
    // The records exist on disk and verify (repair 2026-09-14): a record
    // whose bytes are missing is damaged evidence, and the status would
    // truthfully say so instead of speaking the verdict this test reads.
    mkdirSync(join(evidenceRoot, String(run)), { recursive: true });
    for (const kind of ["handoff", "terminal-diff"] as const) {
      writeFileSync(join(evidenceRoot, String(run), kind), "");
      store.saveArtifact({
        run,
        kind,
        key: `${run}/${kind}`,
        bytesOriginal: 0,
        bytesStored: 0,
        truncated: false,
        sha256,
        capture: `${kind} (exit 0)`,
      }, T0);
    }
    // Artifacts alone still do not say "done" — only the machine's own
    // saved verdict does (the presence-only check this strengthens).
    const stillBare = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(stillBare).toContain('data-work-status="assignment-needs-decision"');

    store.saveProofVerdict(run, "attested", ["the proof agrees with the sealed diff; no verification command is configured to re-run"], T0);
    const attested = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(attested).toContain('data-work-status="assignment-needs-decision"');
    expect(attested).toContain(`data-result-run="${run}"`);
    expect(attested).toContain("the proof agrees with the sealed diff; no verification command is configured to re-run");
    expect(attested).toContain("Needs you");
    expect(attested).not.toContain("Ready to review");

    store.saveProofVerdict(run, "verified", ["the approved verification command passed"], T0);
    const verified = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(verified).toContain('data-work-status="assignment-needs-decision"');
    expect(verified).toContain("Needs you");
    expect(store.proofVerdictFor(run)?.verdict).toBe("verified");


    store.saveProofVerdict(run, "short", ["automatic recovery stopped because the project setup or check changed"], T0);
    const recoveryStopped = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(recoveryStopped).toContain("automatic recovery stopped because the project setup or check changed");


    store.saveProofVerdict(run, "refuted", ["claimed changed path not in the sealed diff: src/other.ts"], T0);
    const refuted = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(refuted).toContain('data-work-status="assignment-needs-decision"');
    expect(refuted).toContain("src/other.ts");
    expect(refuted).toContain('name="csrf"');
    expect(refuted).not.toContain("Accept with exception</button>");
    // A mismatched changed-path claim is NOT a failed check: the words say
    // the evidence does not match, and never that checks failed.
    expect(refuted).toContain("claimed changed path not in the sealed diff: src/other.ts");
    expect(refuted).not.toContain("checks failed");

    // A recorded exception remains visible history. It does not complete
    // a legacy task whose exact approved result has not been established.
    store.acceptProof(run, "alex", "seen it, shipping anyway", T0);
    const accepted = await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text();
    expect(accepted).toContain('data-work-status="assignment-needs-decision"');
    expect(accepted).toContain('data-work-status="assignment-needs-decision"');
    expect(accepted).toContain("Accepted with an exception");
    // Acceptance leaves the machine's verdict on record, unchanged; it
    // never asserts on its own that the checks failed or passed.
    expect(accepted.replace(/<[^>]+>/g, "")).toContain("Accepted with an exception by alex");
    expect(accepted).toContain("seen it, shipping anyway");
    expect(accepted).toContain('data-proof-verdict="proof-refuted"');
    expect(accepted.replace(/&#x27;/g, "'")).toContain("The agent says it changed src/other.ts, but the saved diff doesn't.");
    expect(accepted).not.toContain("not passed by the machine");
    expect(accepted).not.toContain("Checks passed");
    expect(accepted).not.toContain("Accept with exception</button>");
  });

  test("historical criterion judgements and repair chains remain readable without creating another inbox stage", async () => {
    store.createTask({ id: "t-review", title: "reviewed work" }, T0);
    const ref = store.refFor("built-in", "t-review", "ours").id;
    store.placeTask(ref, "/repo/main");
    propose(store, { taskId: "t-review", goal: "wire the guard", acceptance: [{ id: "c1", statement: "it works", how: null, evidence: ["manual-review"] }], now: T0 });
    sign("t-review");
    const run = store.startRun({ taskRef: ref, leaseId: "l-review", runner: "night-shift-1", provider: "claude", branch: "b", worktree: "/wt", now: T0, ...presented(store, ref, "builder") });
    store.stampRun(run, { scopeDigest: store.getScope("t-review")!.digest });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.saveProofVerdict(
      run,
      "refuted",
      ['reviewer:codex contradicts criterion "c1": never wired in'],
      T0,
      [
        {
          id: "c1",
          statement: "it works",
          requiredEvidence: ["manual-review"],
          state: "failed",
          detail: ['reviewer:codex contradicts criterion "c1": never wired in'],
          answered: [],
          review: { judgement: "contradicts", note: "never wired in", author: "reviewer:codex" },
        },
      ],
      "short",
    );
    store.setTaskState("t-review", "done", T0);

    const { maybeTriggerRepair } = await import("./dispose.js");
    const trigger = maybeTriggerRepair(store, "/repo/main", evidenceRoot, run, "refuted", T0);
    if (trigger.kind !== "drafted") throw new Error(`expected a draft, got ${trigger.kind}`);

    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/t/t-review?version=t-review"), { headers: { cookie } })).text();
    expect(html).toContain('data-review-judgement="contradicts"');
    expect(html).toContain("Reviewer found a problem");
    const reviewWindow = new Window();
    reviewWindow.document.body.innerHTML = html;
    const concern = reviewWindow.document.querySelector('.requirement-warning[data-review-judgement="contradicts"]');
    expect(concern?.textContent).toContain("never wired in");
    expect(concern?.closest(".requirement-evidence")).toBeNull();
    await reviewWindow.happyDOM.close();
    expect(html.replace(/&#x27;/g, "'")).toContain("An independent review found the report doesn't match the changes.");
    expect(html).toContain("Automatic recovery");
    expect(html).toContain(trigger.draftTaskId);

    const draftHtml = nativePage(await (await fetch(url(`/t/${trigger.draftTaskId}`), { headers: { cookie } })).text());
    // The repair's approval says what it fixes in one plain lead sentence, the criterion as words; the signed goal
    // below it is whole, the machine brief ("Unmet: c1") included: a yes never sees less than it signs.
    expect(draftHtml).toContain(`<p class="approval-revision plan-sheet-revision" data-plan-revision="">Revises build #${run}: fixes it works.</p>`);
    const sheetMain = draftHtml.slice(draftHtml.indexOf('data-plan-sheet=""'), draftHtml.indexOf('data-plan-group="may-do"'));
    expect(sheetMain).toMatch(/<p class="approval-goal[^"]*"[^>]*>[^<]*Unmet: c1[^<]*<\/p>/);
    // Its requirement is one only you can check, said beside it above Approve.
    expect(sheetMain).toContain('<li><span>it works</span><span class="plan-sheet-how">You review it</span></li>');
    expect(sheetMain).not.toMatch(/inherited|repair chain/);
    // Without script the steps are the page too (docs/plans/task-page-steps.md): every row open, in order, and the
    // approval form the person signs sits in the Approval row.
    const native = new Window();
    native.document.body.innerHTML = draftHtml;
    // While the approval waits its card holds the plan: there is no Plan row of its own (the terms diet).
    expect([...native.document.querySelectorAll(".k-steprows > .k-steprow")].map(one => one.getAttribute("data-step-row"))).toEqual(["approve", "build", "checks", "ready"]);
    expect(native.document.querySelector('[data-step-row="approve"] .k-steprow-body[hidden]')).toBeNull();
    expect(native.document.querySelector('[data-step-row="approve"] form[data-task-approval]')).not.toBeNull();
    expect(native.document.querySelectorAll("form[data-task-approval]")).toHaveLength(1);
    await native.happyDOM.close();
    // With script the rows show the plan once: the Plan section under them keeps its links and never repeats the plan.
    const draftView = workspaceOf(draftHtml).view as import("./browser-workspace.js").BrowserTaskView;
    expect(draftView.approve).not.toBeNull();
    const planSection = draftView.sections.find(one => one.id === "scope")!;
    const planHtml = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskSectionBody, { section: planSection })));
    expect(planHtml).toContain("Audit record");
    expect(planHtml).not.toContain("<strong>Goal</strong>");
    // A cancelled task asks for no approval, with or without script: nothing would start.
    store.cancelTask(trigger.draftTaskId, T0, "not needed");
    const cancelledHtml = await (await fetch(url(`/t/${trigger.draftTaskId}`), { headers: { cookie } })).text();
    expect(cancelledHtml).not.toContain("approval-sheet");
    const cancelledView = workspaceOf(cancelledHtml).view as import("./browser-workspace.js").BrowserTaskView;
    expect(cancelledView.approve ?? null).toBeNull();
    const cancelledPlanHtml = cancelledView.plan == null ? "" : renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskPlanCard, { plan: cancelledView.plan })));
    expect(cancelledPlanHtml).not.toContain("k-approve");

    // Historical repair records stay readable on their task pages. They do
    // not add a second assessment-based stage to what Home asks of a person.
    const inbox = await (await fetch(url("/"), { headers: { cookie } })).text();
    expect(inbox).toContain("t-review");
    expect(inbox).not.toContain("repair drafted, awaiting approval");
    expect(store.proofVerdictFor(run)?.verdict).toBe("refuted");
  });

  test("historical semantic coverage and context gaps remain readable while current checked work is Ready", async () => {
    store.createTask({ id: "t-ctx", title: "revised work" }, T0);
    const ref = store.refFor("built-in", "t-ctx", "ours").id;
    store.placeTask(ref, "/repo/main");
    propose(store, {
      taskId: "t-ctx",
      goal: "revise the limiter",
      acceptance: [
        { id: "c1", statement: "the limiter caps retries", how: null, evidence: ["check"] },
        { id: "c2", statement: "the guard refuses a fourth attempt", how: null, evidence: ["check"] },
      ],
      qualityMode: "strict",
      now: T0,
    });
    sign("t-ctx");
    const run = store.startRun({ taskRef: ref, leaseId: "l-ctx", runner: "night-shift-1", provider: "claude", branch: "b", worktree: "/wt", now: T0, ...presented(store, ref, "builder") });
    store.stampRun(run, { scopeDigest: store.getScope("t-ctx")!.digest, baseRevision: "a".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "b".repeat(40) });
    store.setVerifyCommand({ repo: "/repo/main", command: "npm test", timeoutMs: 60000, approvedBy: "alex" }, T0);
    storeEvidence(store, evidenceRoot, run, "check-log", "check.txt", Buffer.from("2 checks passed"), "npm test", T0, { captureStatus: "ok" });
    sealVerificationReceipt(store, evidenceRoot, run, "b".repeat(40), store.liveVerifyCommand("/repo/main")!, { configured: true, ran: true, exitCode: 0 }, T0);
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    expect(store.getRun(run)?.qualityMode).toBe("strict");
    // The matrix a revision's settlement stores: machine proof PASSES both
    // rows; the reviewer upheld c1 from sealed context and could not tell
    // c2, whose context is a named gap.
    store.saveProofVerdict(run, "verified", ["the approved verification command passed"], T0, [
      {
        id: "c1", statement: "the limiter caps retries", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "npm test" }],
        review: { judgement: "upholds", note: "ctx-1 returns 3", author: "reviewer:codex" },
        coverage: { state: "context", inherited: true, items: ["ctx-1"], gaps: [], priorSupport: "eligible", assets: "12 images, 3.4 MB, in the run's evidence" },
      },
      {
        id: "c2", statement: "the guard refuses a fourth attempt", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "npm test" }],
        review: { judgement: "cannot-tell", note: "the guard file could not be sealed", author: "reviewer:codex" },
        coverage: { state: "gap", inherited: true, items: [], gaps: ["src/guard.ts: 70000 bytes exceeds the 49152-byte item limit"], priorSupport: "invalid" },
      },
    ]);
    store.setTaskState("t-ctx", "done", T0);
    await boot();
    const cookie = await login();

    const expectCoverage = (html: string): void => {
      expect(html).toContain('data-context-coverage="context"');
      expect(html).toContain('data-context-coverage="gap"');
      expect(html).toContain("Review context is missing");
      expect(html).toContain("src/guard.ts: 70000 bytes exceeds the 49152-byte item limit");
      expect(html).toContain("The saved assessment confirmed 1 of 2 requirements.");
    };
    // The current assignment is Ready on its exact passing receipt. The old
    // strict coverage shortfall remains history, not a completion blocker.
    const task = nativePage(await (await fetch(url("/t/t-ctx"), { headers: { cookie } })).text());
    expect(task).toContain('data-work-status="assignment-ready-to-check"');
    expect(task).toContain('data-semantic-coverage="unsatisfied"');
    expect(task).toContain('data-coverage-policy="strict"');
    expectCoverage(task);
    expect(task).toContain('data-review-judgement="cannot-tell"');
    const contextWindow = new Window();
    contextWindow.document.body.innerHTML = task;
    const incomplete = contextWindow.document.querySelector('.requirement[data-criterion-id="c2"]');
    expect(incomplete?.querySelector('[data-matrix-state="pass"]')?.textContent).toBe("Met");
    const gap = incomplete?.querySelector('[data-context-coverage="gap"]');
    expect(gap?.textContent).toContain("src/guard.ts: 70000 bytes");
    expect(gap?.closest(".requirement-evidence")).toBeNull();
    expect(incomplete?.querySelector('[data-review-judgement="cannot-tell"]')?.closest(".requirement-evidence")).toBeNull();
    // The change's images are one line under the requirement's details, never a missing file.
    // The task's own part of the page (its Result tab's no-script copy of the result follows it, once).
    const assets = [...contextWindow.document.querySelectorAll('.requirement[data-criterion-id="c1"] [data-context-assets]')].filter(one => one.closest(".task-result-tab") === null);
    expect(assets.map(one => one.textContent)).toEqual(["12 images, 3.4 MB, in the run's evidence"]);
    expect(assets[0]?.closest(".requirement-evidence")).not.toBeNull();
    await contextWindow.happyDOM.close();
    // The run page: the same projection under the evidence bundle.
    const runPage = await (await fetch(url(`/r/${run}`), { headers: { cookie } })).text();
    expect(runPage).toContain('data-semantic-coverage="unsatisfied"');
    expectCoverage(runPage);
    // The chat receipt: the same lines, verbatim.
    const chat = await (await fetch(url("/chat?task=t-ctx"), { headers: { cookie } })).text();
    expect(chat).toContain('data-card-kind="result-receipt"');
    expect(chat).toContain("Previous assessment");
    expect(chat).toContain("semantic coverage: 1/2 upheld by an independent reviewer — required under strict quality — NOT satisfied (cannot-tell never counts: c2)");
    // Historical assessment detail stays available on demand; no reviewer
    // action or new agent run is required by the current Ready status.
    expect(chat).toContain('data-work-status="assignment-ready-to-check"');
    expect(chat).not.toContain("/retry-review");
    expect(chat).toContain("context gap c2: src/guard.ts: 70000 bytes exceeds the 49152-byte item limit");

    // Under default quality the SAME judgements read as optional coverage —
    // the policy is explicit in the words, never inferred from the verdict.
    store.raw().prepare("UPDATE run SET quality_mode = 'default' WHERE id = ?").run(run);
    const relaxed = await (await fetch(url("/t/t-ctx"), { headers: { cookie } })).text();
    expect(relaxed).toContain('data-coverage-policy="default"');
    expect(relaxed).toContain("The saved assessment confirmed 1 of 2 requirements.");
    expect(relaxed).toContain("src/guard.ts: 70000 bytes");
  });

  test("the legacy inbox does not turn saved assessments into a second assignment queue", async () => {
    const ref = seed("t-proof", "show me the proof");
    const run = finished("t-proof", ref, "built", 0.25);
    // Its process exit is on record, so what reads here is the result's own state (not Toolroll still proving it stopped).
    store.raw().prepare("INSERT INTO run_process (run, host, process_group, observed_at, exited_at) VALUES (?, ?, 0, ?, ?)").run(run, hostname(), T0.toISOString(), T0.toISOString());
    store.setTaskState("t-proof", "done", T0);
    store.saveProofVerdict(run, "refuted", ["claimed changed path not in the sealed diff: src/other.ts"], T0);
    await boot();
    const cookie = await login();

    // The page itself (the workspace's Crew panel lists every recent task, finished ones too).
    // The old inbox is Work: the finished task is listed under Done (a link to its page), never as something that waits.
    const landed = await (await fetch(url("/inbox"), { headers: { cookie } })).text();
    const inbox = renderedHtmlOf(landed);
    expect(inbox).not.toContain("conflicting evidence");

    expect(store.proofVerdictFor(run)?.reasons).toContain("claimed changed path not in the sealed diff: src/other.ts");
    expect(await (await fetch(url("/t/t-proof"), { headers: { cookie } })).text()).toContain("src/other.ts");

    store.acceptProof(run, "alex", null, T0);
    const cleared = renderedHtmlOf(await (await fetch(url("/inbox"), { headers: { cookie } })).text());
    expect(cleared).not.toContain("conflicting evidence");
  });

  test("the attempt panel names the run; its pollers hit the RUN's fragments, never the task URL", async () => {
    const ref = seed("t-live", "being built");
    const run = live("t-live", ref);
    store.saveCheckProgress(run, {
      version: 1,
      final: false,
      line: "unit ✓ 191 · flows 12/18 · app 30/45",
      suites: {
        unit: { state: "passed", passed: 191, failed: 0, skipped: 0, total: 191 },
        flows: { state: "running", passed: 12, failed: 0, skipped: 0, total: 18 },
        app: { state: "running", passed: 30, failed: 0, skipped: 0, total: 45 },
      },
    }, T0);
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();
    const html = await (await fetch(url("/t/t-live"), { headers: { cookie } })).text();

    expect(html).toContain(`Build #${run} · night-shift-1 · running`);
    expect(html).toContain(`data-live-run="${run}"`);
    expect(html).toContain(`href="/r/${run}">full build view →`);
    // The embedded regions and the scripts that fill them, addressed to
    // the run's own authenticated fragments — no /t/:id?fragment= proxy.
    expect(html).toContain('id="run-peek"');
    // What the agent says is the work panel's (Watch the work): no transcript box or poller on the page itself, and the
    // panel reads the run's own guarded records window.
    expect(html).not.toContain('id="live-transcript"');
    expect((workspaceOf(html).view as BrowserTaskView).work).toEqual({ run, live: true, agent: expect.any(String), transcript: `/r/${run}?fragment=transcript&shape=records` });
    // The app keeps both regions current itself (docs/plans/task-page-in-app.md): the page names that work as data, each
    // entry addressed to the run, and ships no page script for it — so this task opens in place.
    const workspace = workspaceOf(html);
    expect(workspace.work).toEqual([{ kind: "region", region: "check-progress", run }, { kind: "region", region: "run-peek", run }]);
    expect(workspace.inPlace).toBe(true);
    expect(workspace.scripted).toBeUndefined();
    expect(html).not.toContain(`"/r/${run}?fragment=peek"`);
    expect(html).not.toContain(`"/r/${run}?fragment=check"`);
    expect(html).toContain('id="check-progress"');
    expect(html).toContain("unit ✓ 191 · flows 12/18 · app 30/45");
    expect(html).not.toContain(`"/r/${run}"+"?fragment=transcript&from="`);
    expect(html).not.toContain("fetch(location.pathname");
    expect(html).not.toContain("/t/t-live?fragment");

    const check = await (await fetch(url(`/r/${run}?fragment=check`), { headers: { cookie } })).text();
    expect(check).toContain('data-final="live"');
    expect(check).toContain("unit ✓ 191 · flows 12/18 · app 30/45");
    store.saveCheckProgress(run, {
      version: 1,
      final: true,
      line: "unit ✓ 191 · flows ✓ 18 · app ✕ 1/45",
      suites: {
        unit: { state: "passed", passed: 191, failed: 0, skipped: 0, total: 191 },
        flows: { state: "passed", passed: 18, failed: 0, skipped: 0, total: 18 },
        app: { state: "failed", passed: 44, failed: 1, skipped: 0, total: 45 },
      },
    }, new Date(T0.getTime() + 1_000));
    const finalCheck = await (await fetch(url(`/r/${run}?fragment=check`), { headers: { cookie } })).text();
    expect(finalCheck).toContain('data-final="failed"');
    expect(finalCheck).toContain("unit ✓ 191 · flows ✓ 18 · app ✕ 1/45");

    // Every streaming transport records now: a codex build's work panel reads the same window, and the page has no
    // transcript box of its own either.
    const ref2 = seed("t-codex", "built by codex", { provider: "codex", model: "gpt-5-codex" });
    const run2 = live("t-codex", ref2, "codex", "gpt-5-codex");
    const codex = await (await fetch(url("/t/t-codex"), { headers: { cookie } })).text();
    expect(codex).toContain(`Build #${run2} · night-shift-1 · running`);
    expect(codex).not.toContain('id="live-transcript"');
    expect((workspaceOf(codex).view as BrowserTaskView).work?.transcript).toBe(`/r/${run2}?fragment=transcript&shape=records`);

    // The workbench's selected-task pane is gone: its old address lands on Tasks, which carries no run pollers and no
    // empty region promising a look that cannot land. (Static panel: the sensitive composition test below.)
    const pane = await (await fetch(url("/workbench?t=t-live"), { headers: { cookie } })).text();
    expect(workListOf(workspaceOf(pane)).rows.map(row => row.id)).toContain("t-live");
    expect(pane).not.toContain('id="run-peek"');
    expect(pane).not.toContain(`/r/${run}?fragment=peek`);
  });

  /** A question a build stopped on, as the store keeps it. */
  const ask = (run: number): number => store.saveDecision(
    {
      run, urgency: "blocking", recap: "why it stopped", question: "Which way?",
      options: [
        { id: "keep", label: "Keep and backfill", consequence: "cleanup later", reversible: true },
        { id: "drop", label: "Drop it", consequence: "gone", reversible: false },
      ],
      recommendation: "keep",
    },
    new Date(),
  );
  /** What a tab that runs this version of page work says on its reads. */
  const APP_WORK = { [PAGE_WORK_HEADER]: String(PAGE_WORK_VERSION) };
  const readAs = async (path: string, cookie: string, headers: Record<string, string> = {}): Promise<import("./browser-workspace.js").BrowserWorkspace> =>
    (await fetch(url(`${path}?format=workspace`), { headers: { cookie, accept: "application/json", ...headers } })).json() as Promise<import("./browser-workspace.js").BrowserWorkspace>;

  test("page work: a reader that can run it gets the work as data; one that cannot keeps the document barrier", async () => {
    const ref = seed("t-ask", "stopped on a question");
    const run = live("t-ask", ref);
    ask(run);
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();

    // A document load: the app that boots from it runs the work, so no page script ships and the page opens in place.
    const html = await (await fetch(url("/t/t-ask"), { headers: { cookie } })).text();
    const loaded = workspaceOf(html);
    expect(html).toContain("decide-inline");
    expect(loaded.work).toEqual([{ kind: "region", region: "check-progress", run }, { kind: "region", region: "run-peek", run }, { kind: "answer" }]);
    expect(loaded.inPlace).toBe(true);
    expect(loaded.scripted).toBeUndefined();
    expect(html).not.toContain(`"/r/${run}?fragment=peek"`);
    expect(html).not.toContain(`"/r/${run}?fragment=check"`);

    // A tab that says it runs page work reads the same.
    const current = await readAs("/t/t-ask", cookie, APP_WORK);
    expect(current.work).toEqual(loaded.work);
    expect(current.inPlace).toBe(true);

    // A tab opened before this release sends no such word: it is told to load the page as a document, as before, and
    // is handed no work it could mistake for done. A version this server does not speak reads the same.
    for (const headers of [{}, { "x-toolroll-work": String(PAGE_WORK_VERSION - 1) }, { "x-toolroll-work": String(PAGE_WORK_VERSION + 1) }, { "x-toolroll-work": "true" }] as Record<string, string>[]) {
      const old = await readAs("/t/t-ask", cookie, headers);
      expect(old.inPlace).toBe(false);
      expect(old.work).toBeUndefined();
      expect(old.scripted).toBeUndefined();
    }

    // A task with no behaviour of its own is in place for every reader, as it was.
    seed("t-plain", "nothing running");
    expect((await readAs("/t/t-plain", cookie)).inPlace).toBe(true);
    expect((await readAs("/t/t-plain", cookie)).work).toBeUndefined();
  });

  test("page work covers a result: a task showing one opens in place with its review named as work, and no script string beside it", async () => {
    const ref = seed("t-mixed", "a result and a new build");
    const failed = finished("t-mixed", ref, "failed", null);
    const run = live("t-mixed", ref);
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();
    const regions = [{ kind: "region", region: "check-progress", run }, { kind: "region", region: "run-peek", run }];
    // A piece of the result script's own text, so its absence cannot pass by naming something the script never says.
    const reviewMark = "var draftPrefix='standing-orders:review-draft:'";
    expect(RESULT_REVIEW_SCRIPT).toContain(reviewMark);

    // The task as it stands (a build running): its regions are the app's work.
    const now = workspaceOf(await (await fetch(url("/t/t-mixed"), { headers: { cookie } })).text());
    expect(now.work).toEqual(regions);
    expect(now.scripted).toBeUndefined();

    // The same task showing an earlier attempt's result: that result is the page (one-workspace S1 review: nothing of
    // the live build rides on it), reviewing it is the app's work, nothing of the script ships, and it opens in place.
    const html = await (await fetch(url(`/t/t-mixed?run=${failed}`), { headers: { cookie } })).text();
    const loaded = workspaceOf(html);
    expect(html).toContain(`data-task-result="${failed}"`);
    expect(loaded.work).toEqual([{ kind: "result" }]);
    expect(loaded.inPlace).toBe(true);
    expect(loaded.scripted).toBeUndefined();
    expect(html).not.toContain(reviewMark);
    expect(html).not.toContain(`"/r/${run}?fragment=peek"`);
    expect(html).not.toContain(`"/r/${run}?fragment=check"`);
    // A tab that runs this version of page work reads the same.
    const resultAs = async (headers: Record<string, string>): Promise<import("./browser-workspace.js").BrowserWorkspace> =>
      (await fetch(url(`/t/t-mixed?run=${failed}&format=workspace`), { headers: { cookie, accept: "application/json", ...headers } })).json() as Promise<import("./browser-workspace.js").BrowserWorkspace>;
    const current = await resultAs(APP_WORK);
    expect(current.work).toEqual(loaded.work);
    expect(current.inPlace).toBe(true);
    // A tab from before results were the app's (it says version 1, and would start no review), or one that says
    // nothing, is told to load the page as a document, and is handed no work it could mistake for done.
    for (const headers of [{}, { "x-toolroll-work": "1" }]) {
      const old = await resultAs(headers);
      expect(old.inPlace).toBe(false);
      expect(old.work).toBeUndefined();
      expect(old.scripted).toBeUndefined();
    }
  });

  test("a result on a page that asks for a password keeps its script string: no work, never in place", async () => {
    const ref = seed("t-sealed", "a result and an unsigned change");
    const failed = finished("t-sealed", ref, "failed", null);
    // The task failed: this result is its current one (an earlier one would be its own page, with no ceremony).
    store.setTaskState("t-sealed", "failed", T0);
    // The scope is rewritten after the build: the approval no longer binds it, so the page grows its password form.
    const signed = store.getScope("t-sealed");
    if (signed === null) throw new Error("no scope");
    store.saveScope({ ...signed, goal: "a wider goal", proposedAt: new Date().toISOString() });
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();
    const html = await (await fetch(url(`/t/t-sealed?run=${failed}`), { headers: { cookie } })).text();
    const loaded = workspaceOf(html);
    expect(html).toContain('data-approval-kind="standard"');
    expect(html).toContain(`data-task-result="${failed}"`);
    // A sensitive page keeps the app's background work off and does not open in place.
    expect(loaded.work).toBeUndefined();
    expect(loaded.inPlace).toBe(false);
    expect(loaded.scripted).toBeUndefined();
    const read = await (await fetch(url(`/t/t-sealed?run=${failed}&format=workspace`), { headers: { cookie, accept: "application/json", ...APP_WORK } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(read.sensitive).toBe(true);
    expect(read.work).toBeUndefined();
    expect(read.inPlace).toBe(false);
    // One task view (approval criterion 6): the old result address leads to this same top-level document, never framed.
    const moved = await fetch(url(`/review?result=t-sealed&run=${failed}`), { headers: { cookie }, redirect: "manual" });
    expect(moved.headers.get("location")).toBe(`/t/t-sealed?tab=result&run=${failed}`);
    const landed = await fetch(url(`/t/t-sealed?tab=result&run=${failed}`), { headers: { cookie } });
    expect(landed.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(workspaceOf(await landed.text()).sensitive).toBe(true);
  });

  const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  test("an earlier result's page acts on nothing current: no Stop, note, approval, retry or completion of the live run, and a way to the current work", async () => {
    const ref = seed("t-moved-on", "a failed build, then a live retry");
    const failed = finished("t-moved-on", ref, "failed", null);
    const running = live("t-moved-on", ref);
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();
    // The live task page itself does carry the live run's controls (so the absence below means something).
    const current = await (await fetch(url("/t/t-moved-on"), { headers: { cookie } })).text();
    expect(current).toContain(`name="run" value="${running}"`);
    for (const path of [`/t/t-moved-on?tab=result&run=${failed}`, `/r/${failed}`]) {
      const response = await fetch(url(path), { headers: { cookie } });
      expect(response.status, path).toBe(200);
      const html = await response.text();
      const body = renderedHtmlOf(html);
      // Every form on the page posts for the result shown, never for the live run or the task's current work.
      const forms = [...body.matchAll(/<form\b[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)];
      for (const [, action, inner] of forms) {
        expect(action, path).not.toMatch(/\/(?:stop|pause|resume|steer|approve|requeue|complete|accept-proof|cancel|hold|archive|recheck-stopped)$/);
        for (const named of inner!.matchAll(/name="run" value="([0-9]+)"/g)) expect(Number(named[1]), `${path} ${action}`).toBe(failed);
        expect(action, path).not.toContain(`/r/${running}/`);
      }
      expect(body).not.toContain(`name="run" value="${running}"`);
      expect(body).toContain('data-open-current');
      expect(body).toContain('href="/t/t-moved-on" data-open-current');
      const view = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
      expect(view.historical).toMatchObject({ href: "/t/t-moved-on" });
      expect(view.result?.selected.build).toBe(failed);
      expect([view.stop, view.pause, view.steering, view.approve, view.retry, view.rebuild, view.recheckStopped, view.runChecks, view.status, view.cancel].every(one => one == null)).toBe(true);
      expect(view.lead).toEqual([]);
      expect(view.more?.every(one => one.kind === "copy")).toBe(true);
      expect(workspaceOf(html).conversation ?? null).toBeNull();
      // Without script it says the same as the app: Failed and what went wrong, never the saved receipt's heading.
      const failure = view.result!.selected.failure!;
      expect(failure.line.length).toBeGreaterThan(0);
      const head = (/<section[^>]*data-result-status="failed"[^>]*>[\s\S]*?<\/section>/.exec(body)?.[0] ?? "").replace(/<!-- -->/g, "");
      expect(head).toContain('data-headline="Failed"');
      expect(head).toContain("Failed");
      expect(head).toContain(escapeHtml(failure.line));
      if (failure.evidence !== null) expect(head).toContain(escapeHtml(failure.evidence));
      expect(body).not.toContain("Changes saved");
    }
  });

  test("sensitive composition: a password ceremony beside a live attempt — no poller, a static panel, link-only decisions", async () => {
    const ref = seed("t-both", "live and unsigned");
    const run = live("t-both", ref);
    // The scope is rewritten after the claim: the approval no longer binds
    // it, so the page grows its password ceremony while the run stays live.
    const signed0 = store.getScope("t-both");
    if (signed0 === null) throw new Error("no scope");
    store.saveScope({ ...signed0, goal: "a wider goal", proposedAt: new Date().toISOString() });
    store.saveDecision(
      {
        run, urgency: "blocking", recap: "why it stopped", question: "Which way?",
        options: [
          { id: "keep", label: "Keep and backfill", consequence: "cleanup later", reversible: true },
          { id: "drop", label: "Drop it", consequence: "gone", reversible: false },
        ],
        recommendation: "keep",
      },
      new Date(),
    );
    await boot({ localRunner: "night-shift-1" });
    const cookie = await login();
    const html = await (await fetch(url("/t/t-both"), { headers: { cookie } })).text();

    expect(html).toContain('data-approval-kind="standard"');
    // The panel is a static line with the door; nothing polls.
    expect(html).toContain(`Build #${run} · night-shift-1 · running`);
    expect(html).toContain(`href="/r/${run}">full build view →`);
    expect(html).not.toContain('id="run-peek"');
    expect(html).not.toContain('id="live-transcript"');
    expect(html).not.toContain("?fragment=peek");
    expect(html).not.toContain("?fragment=transcript");
    // A page that asks for a password names no work for the app either, and never opens in place.
    expect(workspaceOf(html).work).toBeUndefined();
    expect(workspaceOf(html).inPlace).toBe(false);
    // The work panel names no records window on a page that asks for a password.
    expect((workspaceOf(html).view as BrowserTaskView).work).toMatchObject({ run, live: true, transcript: null });
    // The decision renders link-only: the question and its road, no form
    // that answers, no enhancement script.
    expect(html).toContain("Which way?");
    expect(html).toContain("the full question →");
    expect(html).not.toContain('class="decide-inline"');
    expect(html).not.toContain("decide-inline");
    expect(html).not.toContain('action="/d/');

    // The same task, once re-signed, gets the live composition back.
    sign("t-both");
    const signed = await (await fetch(url("/t/t-both"), { headers: { cookie } })).text();
    expect(signed).not.toContain('data-approval-kind="standard"');
    expect(signed).toContain('id="run-peek"');
    expect(signed).toContain("decide-inline"); // the inline enhancement rides
  });

  test("publishes as: push, open-PR, and merge are phrased independently; absent says so", async () => {
    await boot();
    const cookie = await login();
    const words = async (id: string): Promise<string> =>
      detailTextOf(await (await fetch(url(`/t/${id}`), { headers: { cookie } })).text(), "Review", "Publishes as");
    seed("t-none", "no grant");
    expect(await words("t-none")).toBe("branch only — publishing is not set up");

    const grant = (capabilities: ("push-branch" | "open-pr")[], merge: boolean) =>
      store.savePublicationGrant(
        {
          repo: "/repo/main", githubRepo: "ap9000/main", remote: "origin", headPrefix: "standing-orders/", base: "main",
          capabilities, selector: "ours", draft: false, grantedBy: "alex",
          ...(merge ? { merge: true, mergeMethod: "squash" as const } : {}),
        },
        new Date(),
      );
    grant(["push-branch"], false);
    expect(await words("t-none")).toBe("may push standing-orders/* to ap9000/main · cannot merge");
    grant(["push-branch", "open-pr"], false);
    expect(await words("t-none")).toBe("may push standing-orders/* to ap9000/main · may open a PR against main · cannot merge");
    grant(["push-branch", "open-pr"], true);
    expect(await words("t-none")).toBe("may push standing-orders/* to ap9000/main · may open a PR against main · may merge (squash)");
  });

  test("economics rows say measured or unmeasured on both lines; the approved plan says who approved it in the rail", async () => {
    const ref = seed("t-money", "costly");
    finished("t-money", ref, "built", 1.25);
    await boot();
    const cookie = await login();
    let html = await (await fetch(url("/t/t-money"), { headers: { cookie } })).text();
    expect(detailTextOf(html, "About", "Usage, this attempt")).toContain("$1.25 · 44k tokens · measured");
    expect(detailTextOf(html, "About", "Usage, all attempts")).toContain("$1.25 · 44k tokens · measured");
    expect(detailTextOf(html, "Review", "Approvals")).toContain("Approved by alex");
    expect(html).not.toContain('class="seal"');

    // A newer unmeasured attempt: this attempt is unmeasured in words, the
    // total says how many were, and $0 is never invented.
    finished("t-money", ref, "failed", null);
    html = await (await fetch(url("/t/t-money"), { headers: { cookie } })).text();
    expect(detailTextOf(html, "About", "Usage, this attempt")).toContain("unmeasured — 44k tokens, no dollar figure reported");
    expect(detailTextOf(html, "About", "Usage, all attempts")).toContain("$1.25 measured across 1/2 attempts — 1 unmeasured · 88k tokens");
    expect(html).not.toContain("$0.00");

    // Measured dollars with NO token report (commit-3 review, finding 2):
    // the tokens are said unreported, never summed as zero.
    const ref2 = seed("t-quiet", "priced, tokens unreported");
    const quiet = store.startRun({
      taskRef: ref2, leaseId: "lease-quiet", runner: "night-shift-1", provider: "claude",
      branch: "standing-orders/t-quiet", worktree: "/pool/t-quiet", now: T0,
      ...presented(store, ref2, "builder"),
    });
    store.stampProviderStart(quiet, T0);
    store.recordUsage(quiet, { costUsd: 0.4 });
    store.finishRun(quiet, { outcome: "built", now: T0 });
    const quietHtml = await (await fetch(url("/t/t-quiet"), { headers: { cookie } })).text();
    expect(detailTextOf(quietHtml, "About", "Usage, this attempt")).toContain("$0.40 · tokens unreported · measured");
    expect(detailTextOf(quietHtml, "About", "Usage, all attempts")).not.toContain("0 tokens");
  });

  test("subscription telemetry is labeled as an API-price equivalent, never as API-key spend", async () => {
    const ref = seed("t-membership", "covered by the membership");
    const run = finished("t-membership", ref, "built", 2.75);
    store.stampTerminalClass(run, "subscription", "unknown");
    await boot();
    const cookie = await login();

    const task = await (await fetch(url("/t/t-membership"), { headers: { cookie } })).text();
    expect(task).toContain("$2.75 API-price equivalent from subscription usage (not an API charge)");
    expect(task).toContain("subscription · $2.75 API-price equivalent (not an API charge)");
    expect(task).not.toContain(">Cost<");

    const runPage = await (await fetch(url(`/r/${run}`), { headers: { cookie } })).text();
    expect(runPage).toContain("subscription · $2.75 API-price equivalent (not an API charge)");
    expect(runPage).toContain("<dt>Spend</dt>");
  });

  test("hold is 'Hold the next attempt'; while an attempt runs, retry says when it becomes available instead of offering a deferred button", async () => {
    const ref = seed("t-verbs", "with verbs");
    // Stalled AND live: a failed earlier attempt with an unresolved
    // incident, and a live claim right now.
    const failedRun = finished("t-verbs", ref, "failed", null);
    store.createIncident({ run: failedRun, kind: "attempts-exhausted" }, new Date());
    live("t-verbs", ref);
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/t/t-verbs"), { headers: { cookie } })).text();
    expect(html).toContain("<button type=\"submit\">Hold the next attempt</button>");
    // Said once (commit-3 review, finding 3), and only where a retry applies.
    expect(renderedHtmlOf(html).split("retry becomes available after this attempt finishes").length - 1).toBe(1);
    expect(html).not.toContain('action="/t/t-verbs/requeue"');

    // A healthy live task offers no retry and says nothing about one.
    const ref2 = seed("t-fine", "just running");
    live("t-fine", ref2);
    const fine = await (await fetch(url("/t/t-fine"), { headers: { cookie } })).text();
    expect(fine).toContain("Hold the next attempt");
    expect(fine).not.toContain("retry becomes available");
    expect(fine).not.toContain('action="/t/t-fine/requeue"');
    // The attempts ledger row: chip, then one mono meta run with the
    // unmeasured word for the live attempt.
    expect(html).toContain("unmeasured so far");
  });

  test("a failed task says what went wrong in one line, its one ink act is Retry itself, and nothing links back to its own page", async () => {
    const ref = seed("t-broke", "broke");
    // The agent never started, so nothing of it can still be running: the page reads plain Failed.
    const earlier = store.startRun({ taskRef: ref, leaseId: "lease-broke-1", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-broke", worktree: "/pool/t-broke", now: T0, ...presented(store, ref, "builder") });
    store.finishRun(earlier, { outcome: "failed", reason: "timeout", now: T0 });
    const failedRun = store.startRun({ taskRef: ref, leaseId: "lease-broke-2", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-broke", worktree: "/pool/t-broke", now: T0, ...presented(store, ref, "builder") });
    store.finishRun(failedRun, { outcome: "failed", reason: "acceptance", now: T0 });
    store.setTaskState("t-broke", "failed", T0);
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/t/t-broke"), { headers: { cookie } })).text();
    const view = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
    // The latest failed attempt's reason, in words: never the code as stored, never an earlier attempt's.
    const said = "The result didn't meet its approved requirements.";
    expect(view.status).toMatchObject({ status: { headline: "Failed", sentence: said }, action: null });
    // No check log and no saved report: the stop reason, one suggestion of what to change, and the build's own result
    // on this task's Result tab (never the run record, which would bring the person back here).
    const suggestion = "Before handing off, check each approved requirement against the changes.";
    expect(view.failure).toEqual({ line: said, evidence: null, suggestion, link: { label: `See build #${failedRun}`, href: `/t/t-broke?tab=result&run=${failedRun}` } });
    expect(renderedHtmlOf(html)).not.toMatch(/“acceptance”|recorded reason “/);
    // Retry stays the one ink act, its note already holding the suggestion.
    // The build and plan it was read against ride along (a local owner's Retry binds to them).
    expect(view.retry).toEqual({ action: "/t/t-broke/requeue", note: suggestion, pins: { run: expect.any(Number), digest: expect.stringMatching(/^[a-f0-9]{32}$/) } });
    // That build's page works: its result page, not Not found, and /r/<id> opens it.
    expect((await fetch(url(`/review?result=t-broke&run=${failedRun}`), { headers: { cookie } })).status).toBe(200);
    expect((await fetch(url(`/r/${failedRun}`), { headers: { cookie }, redirect: "manual" })).headers.get("location")).toBe(`/t/t-broke?tab=result&run=${failedRun}`);
    // The Tasks list says the same, in vermilion's problem line.
    const rows = workListOf(workspaceOf(await (await fetch(url("/"), { headers: { cookie } })).text())).rows;
    expect(rows.find(row => row.id === "t-broke")?.detail).toBe(said);
    // No "review its incident", said once: Task options names the reason without its own Review and retry link, and offers no second ink retry.
    const diagSection = view.manage.find(one => one.id === "task-diagnostics")!;
    const options = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskSectionBody, { section: diagSection })));
    expect(html).not.toContain("review its incident");
    expect(options).not.toContain('href="/t/t-broke#task-actions"');
    expect(options).not.toContain('<span class="primary">');
    expect(options).toContain("Hold the next attempt");

    // Retry with the suggestion as the page filled it in, unchanged: it reaches the next attempt as steering, and none of
    // it is ever quoted as the person's words (one-workspace S5).
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] ?? "";
    const retry = (fields: Record<string, string>) => fetch(url("/t/t-broke/requeue"), { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    // The build and plan the page showed are proved at the press for a full session too: stale ones refuse, unchanged.
    const pins = view.retry!.pins!;
    for (const stale of [{ run: String(earlier), digest: pins.digest }, { run: String(pins.run), digest: "0".repeat(32) }, { run: String(pins.run), digest: "" }]) {
      const refused = await retry({ context: suggestion, note: "", ...stale });
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("This task changed since you looked. Review it again.");
      expect(store.getTask("t-broke")?.state).toBe("failed");
    }
    expect(store.listSteerNotes(ref)).toEqual([]);
    // The matching ones: a failed task's latest build and the plan it ran, retried.
    expect((await retry({ context: suggestion, note: "", run: String(pins.run), digest: pins.digest })).status).toBe(303);
    expect(store.getTask("t-broke")?.state).toBe("queued");
    expect(store.listSteerNotes(ref).map(one => one.note)).toEqual([suggestion]);
    expect(typedNotesFor(store, "t-broke", 8)).toEqual([]);
    // Retry with a note of their own: the same requeue, the suggestion and the note reach the next attempt together, and
    // only the note they typed is theirs to quote.
    store.setTaskState("t-broke", "failed", T0);
    expect((await retry({ context: suggestion, note: "Keep the flag's tests; only remove the branches." })).status).toBe(303);
    expect(store.listSteerNotes(ref).map(one => one.note)).toEqual([suggestion, `${suggestion}\n\nKeep the flag's tests; only remove the branches.`]);
    expect(typedNotesFor(store, "t-broke", 8).map(one => one.note)).toEqual(["Keep the flag's tests; only remove the branches."]);
  });

  test("fresh base: the task page's details name the commit the work starts from", async () => {
    const ref = seed("t-base", "follow-up filed before the release merged");
    const attempt = store.startRun({ taskRef: ref, leaseId: "lease-base", runner: "night-shift-1", provider: "claude", branch: "toolroll/t-base", worktree: "/pool/t-base", now: T0, ...presented(store, ref, "builder") });
    store.stampRun(attempt, { baseRevision: "55caab73".padEnd(40, "0") });
    store.finishRun(attempt, { outcome: "failed", reason: "timeout", now: T0 });
    await boot();
    const cookie = await login();
    const view = workspaceOf(await (await fetch(url("/t/t-base"), { headers: { cookie } })).text()).view as import("./browser-workspace.js").BrowserTaskView;
    // The project here is not a Git checkout, so there is no count to give: the base alone, never a guessed one.
    expect(view.details.find(group => group.title === "Work")?.facts).toContainEqual({ label: "Base", parts: ["55caab73"] });
  });

  test("a failed task describes its latest finished attempt, whatever its outcome, across the whole revision family; machine output reads as an internal error with its detail behind the link", async () => {
    // A newer attempt that didn't fail is the one described, never the older failure.
    const ref = seed("t-later", "later");
    const old = store.startRun({ taskRef: ref, leaseId: "lease-later-1", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-later", worktree: "/pool/t-later", now: T0, ...presented(store, ref, "builder") });
    store.finishRun(old, { outcome: "failed", reason: "timeout", now: T0 });
    const newer = store.startRun({ taskRef: ref, leaseId: "lease-later-2", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-later", worktree: "/pool/t-later", now: T0, ...presented(store, ref, "builder") });
    store.finishRun(newer, { outcome: "no-change", now: T0 });
    store.setTaskState("t-later", "failed", T0);
    // A revision with no attempt of its own reads its family's latest attempt: the original's, a stack trace.
    const root = seed("t-fam", "family");
    const trace = "TypeError: Cannot read properties of undefined (reading 'id')\n    at runTask (/Users/me/so/dist/worker.js:120:7)";
    const rootRun = store.startRun({ taskRef: root, leaseId: "lease-fam", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-fam", worktree: "/pool/t-fam", now: T0, ...presented(store, root, "builder") });
    store.finishRun(rootRun, { outcome: "failed", reason: trace, now: T0 });
    const brief = store.saveArtifact({ run: rootRun, kind: "revision-brief", key: "fam.json", bytesOriginal: 2, bytesStored: 2, truncated: false, sha256: "a".repeat(64), capture: "synthetic lineage fixture" }, T0);
    const child = seed("t-fam-r", "family, revised");
    store.markRevision(child, "t-fam", brief);
    store.setTaskState("t-fam", "failed", T0);
    store.setTaskState("t-fam-r", "failed", T0);
    await boot();
    const cookie = await login();
    const later = workspaceOf(await (await fetch(url("/t/t-later"), { headers: { cookie } })).text()).view as import("./browser-workspace.js").BrowserTaskView;
    expect(later.failure).toMatchObject({ line: "No reason was recorded for this attempt.", evidence: null, suggestion: "Say what to do differently this time.", link: { href: `/t/t-later?tab=result&run=${newer}` } });
    // Its latest attempt finished with no change; it is still the page of what failed.
    expect((await fetch(url(`/review?result=t-later&run=${newer}`), { headers: { cookie } })).status).toBe(200);
    expect(diagnoseTaskDispatch(store, "t-later", T0)?.detail).toBe("No reason was recorded for this attempt.");

    const html = await (await fetch(url("/t/t-fam"), { headers: { cookie } })).text();
    const view = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
    expect(view.failure).toMatchObject({ line: "The attempt stopped with an internal error.", link: { label: "The recorded error", href: `/r/${rootRun}?record=1#run-reason-detail` } });
    expect(renderedHtmlOf(html)).not.toContain("TypeError");
    for (const id of ["t-fam", "t-fam-r"]) expect(diagnoseTaskDispatch(store, id, T0)?.detail).toBe("The attempt stopped with an internal error.");
    // The detail waits on the attempt's record, at the link's anchor, as recorded.
    const record = await (await fetch(url(`/r/${rootRun}?record=1`), { headers: { cookie } })).text();
    expect(record).toContain(`id="run-reason-detail"`);
    expect(record.replace(/&#x27;/g, "&#39;")).toContain("TypeError: Cannot read properties of undefined (reading &#39;id&#39;)");

    const rows = workListOf(workspaceOf(await (await fetch(url("/"), { headers: { cookie } })).text())).rows;
    expect(rows.find(row => row.id === "t-later")?.detail).toBe("No reason was recorded for this attempt.");
    const family = rows.filter(row => row.id === "t-fam" || row.id === "t-fam-r");
    expect(family.length).toBe(1);
    expect(family[0]?.detail).toBe("The attempt stopped with an internal error.");
  });

  test("a failed attempt with no recorded reason says so, and Retry without a note is the plain requeue", async () => {
    const ref = seed("t-silent", "silent");
    const run = store.startRun({ taskRef: ref, leaseId: "lease-silent", runner: "night-shift-1", provider: "claude", branch: "standing-orders/t-silent", worktree: "/pool/t-silent", now: T0, ...presented(store, ref, "builder") });
    store.finishRun(run, { outcome: "failed", now: T0 });
    store.setTaskState("t-silent", "failed", T0);
    await boot();
    const cookie = await login();
    const html = await (await fetch(url("/t/t-silent"), { headers: { cookie } })).text();
    expect((workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView).failure?.line).toBe("No reason was recorded for this attempt.");
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] ?? "";
    const retried = await fetch(url("/t/t-silent/requeue"), { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf }), redirect: "manual" });
    expect(retried.status).toBe(303);
    expect(store.getTask("t-silent")?.state).toBe("queued");
    expect(store.listSteerNotes(ref)).toEqual([]);
  });
});

describe("the phase route on the console (v47): one projection on the task page, in the ceremony, and in the focused chat", () => {
  let store: Store;
  let server: Server | null = null;
  let base: string;
  let approverToken: string;
  let viewerToken: string;
  let evidenceRoot: string;

  const T0 = new Date("2026-09-10T00:00:00.000Z");
  const url = (path: string) => `${base}${path}`;

  const loginAs = async (name: string, token: string): Promise<string> => {
    const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };
  const csrfOf = (html: string): string => {
    const match = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html);
    if (match === null) throw new Error("no csrf on the page");
    return match[1] as string;
  };
  const page = async (cookie: string, path: string): Promise<string> => (await fetch(url(path), { headers: { cookie } })).text();
  const post = (cookie: string, path: string, fields: Record<string, string>) =>
    fetch(url(path), { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" });
  const agentsCardOf = (html: string): string => /<section class="card agents-card" id="agents"[^>]*>(.*?)<\/section>/s.exec(html)?.[1] ?? "";

  beforeEach(async () => {
    store = openStore(":memory:");
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-route-"));
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
    store.setPhaseTierConfig("installation", "build", "strong", "claude", "opus", "test", T0);
    store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5-codex", "test", T0);
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
    const viewer = addApprover(store, "vera", T0, { name: "alex", token: approverToken });
    if (!viewer.ok) throw new Error("viewer add");
    store.raw().prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
    viewerToken = viewer.token;
    register(store, { name: "mac-mini", host: "here", capacity: 4, repos: ["/repo/main"], now: T0, newToken: () => "tok-mac-mini" });
    store.createTask({ id: "payouts", title: "Harden payouts" }, T0);
    const ref = store.refFor("built-in", "payouts").id;
    store.placeTask(ref, "/repo/main");
    // A large change: planning and building reach for the strongest configured agents.
    store.writeSizing(ref, { size: "large", risky: false, source: "person", reason: "set by alex" });
    propose(store, {
      taskId: "payouts",
      goal: "Harden the payouts flow",
      acceptance: [{ id: "pay", statement: "Payouts never double-send", how: null, evidence: ["check", "screenshot"] }],
      now: T0,
    });
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(T0.getTime() + 60_000), repo: "/repo/main" });
    await new Promise<void>(resolve => (server as Server).listen(0, "127.0.0.1", resolve));
    const address = (server as Server).address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server !== null) await new Promise<void>(resolve => (server as Server).close(() => resolve()));
    server = null;
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("the task page leads with a compact plain-English Agents summary; reasons and availability are one tap away; the ceremony restates the agents without availability; the CLI projection is the same words", async () => {
    store.recordProviderReadiness("mac-mini", [{ provider: "codex", state: "unavailable", reason: "`codex login status` says not logged in", probe: "identity" }], T0);
    const cookie = await loginAs("alex", approverToken);
    const html = await page(cookie, "/t/payouts");
    const card = agentsCardOf(html);
    expect(card).not.toContain('name="risk"');
    expect(card).toContain('name="size"');
    expect(card).toContain('name="phase"');
    // The ceremony restates the agents where the yes is given — and never
    // the volatile availability.
    const ceremony = (/<form[^>]*action="\/t\/payouts\/approve"[^>]*>(.*?)<\/form>/s.exec(html)?.[1] ?? "").replace(/<!-- -->/g, "");
    // The approval summary's one Agent row names every leg and the size, in view before the confirm button; the reasons stay
    // on the Agents card, and the runtime limits are among the usual project settings.
    expect(ceremony).toMatch(/<dt>Agent<\/dt><dd><p>Claude Sonnet plans; Claude Opus builds and fixes[^<]* reviews \(large change: strongest agents plan and build\)<\/p>/);
    expect(ceremony.indexOf("<dt>Agent</dt>")).toBeLessThan(ceremony.indexOf("data-ink-approve"));
    expect(ceremony).not.toContain("High risk");
    expect(ceremony).toMatch(/<details class="approval-details terms-usual" data-terms-usual=""><summary>Your usual project settings: sandboxed, writes only its checkout, Default checks<\/summary>.*<dt>Time limit<\/dt>/s);
    expect(ceremony).not.toContain("--dangerously");
    expect(ceremony).not.toContain("unavailable");
    expect(ceremony).not.toContain("not yet checked");
    const ref = store.refFor("built-in", "payouts");
    const routed = routeOfTask(store, "payouts", ref, new Date(T0.getTime() + 60_000))!;
    if (routed.kind !== "route") throw new Error("expected a route");
    const projection = projectRoute(routed.route, store.readinessLookupFor("/repo/main", null, new Date(T0.getTime() + 60_000)));
    expect(card).toContain(projection.summary);
    const normalizedCard = card.replace(/&#x27;/g, "&#39;");
    for (const leg of projection.legs) {
      for (const reason of leg.reasons) expect(normalizedCard).toContain(reason.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"));
    }
  });

  test("an approver changes an agent from the page in one transaction: recorded with attribution, the approval needs renewing, the CAS refuses a stale form, and clearing re-files again", async () => {
    store.setPhaseTierConfig("installation", "plan", "strong", "codex", "gpt-5-codex", "test", T0);
    const cookie = await loginAs("alex", approverToken);
    const first = store.getScope("payouts")!;
    expect(approve(store, "payouts", "alex", T0, first.digest, approverToken).ok).toBe(true);
    const before = await page(cookie, "/t/payouts");
    const csrf = csrfOf(before);
    const bad = await post(cookie, "/t/payouts/route", { csrf, sawDigest: first.digest, phase: "plan", provider: "gemini", model: "gemini-2.5-pro" });
    expect(bad.status).toBe(400);
    const noModel = await post(cookie, "/t/payouts/route", { csrf, sawDigest: first.digest, phase: "plan", provider: "codex", model: "" });
    expect(noModel.status).toBe(400);
    // A form rendered against a digest that is no longer current is refused.
    const stale = await post(cookie, "/t/payouts/route", { csrf, sawDigest: "0".repeat(32), phase: "plan", provider: "claude", model: "sonnet" });
    expect(stale.status).toBe(409);
    expect(approvalOf(store.getScope("payouts")!).approved).toBe(true);
    // A pair configured for another role (the strong BUILDER) is not a
    // planner choice: refused inside the transaction, nothing moves.
    const borrowed = await post(cookie, "/t/payouts/route", { csrf, sawDigest: first.digest, phase: "plan", provider: "claude", model: "opus" });
    expect(borrowed.status).toBe(400);
    expect(await borrowed.text()).toContain("not one of the configured agents for the planner right now (claude · sonnet, codex · gpt-5-codex)");
    expect(approvalOf(store.getScope("payouts")!).approved).toBe(true);
    const changed = await post(cookie, "/t/payouts/route", { csrf, sawDigest: first.digest, phase: "plan", provider: "claude", model: "sonnet" });
    expect(changed.status).toBe(303);
    expect(changed.headers.get("location")).toContain("/t/payouts");
    expect(decodeURIComponent(changed.headers.get("location") ?? "")).toContain("approve it again");
    expect(changed.headers.get("location")).toMatch(/#agents$/);
    const ref = store.refFor("built-in", "payouts");
    expect(ref.routeOverrides).toEqual([expect.objectContaining({ phase: "plan", provider: "claude", model: "sonnet", by: "alex" })]);
    const after = store.getScope("payouts")!;
    expect(approvalOf(after)).toMatchObject({ approved: false, reason: "changed" });
    const html = await page(cookie, "/t/payouts");
    const card = agentsCardOf(html);
    expect(card).toContain('name="clear-phase" value="plan"');
    // The size moves too, through the same door, with the current digest.
    const sized = await post(cookie, "/t/payouts/route", { csrf: csrfOf(html), sawDigest: after.digest, size: "medium", risky: "yes" });
    expect(sized.status).toBe(303);
    expect(store.refFor("built-in", "payouts").sizing).toMatchObject({ size: "medium", risky: true });
    const cleared = await post(cookie, "/t/payouts/route", { csrf, sawDigest: store.getScope("payouts")!.digest, "clear-phase": "plan" });
    expect(cleared.status).toBe(303);
    expect(store.refFor("built-in", "payouts").routeOverrides).toEqual([]);
    expect(agentsCardOf(await page(cookie, "/t/payouts"))).toContain("<dt>Planner</dt><dd><span class=\"mono\">codex · gpt-5-codex</span> <span class=\"badge\">Recommended · strong</span>");
  });

  test("a viewer reads the agents but cannot change them; a live claim refuses the edit", async () => {
    const viewer = await loginAs("vera", viewerToken);
    const html = await page(viewer, "/t/payouts");
    const card = agentsCardOf(html);
    expect(card).toContain("claude · opus");
    expect(card).not.toContain('name="phase"');
    const refused = await post(viewer, "/t/payouts/route", { csrf: csrfOf(html), size: "small" });
    expect(refused.status).toBe(403);
    expect(store.refFor("built-in", "payouts").sizing?.size).toBe("large");
    // Under a live claim the approver's edit is refused too.
    const cookie = await loginAs("alex", approverToken);
    const scope = store.getScope("payouts")!;
    expect(approve(store, "payouts", "alex", T0, scope.digest, approverToken).ok).toBe(true);
    const ref = store.refFor("built-in", "payouts").id;
    const taken = acquire(store, ref, "mac-mini", { token: "tok-mac-mini", now: new Date(T0.getTime() + 60_000) });
    expect(taken.ok).toBe(true);
    const running = await page(cookie, "/t/payouts");
    const blocked = await post(cookie, "/t/payouts/route", { csrf: csrfOf(running), size: "small" });
    expect(blocked.status).toBe(409);
    expect(approvalOf(store.getScope("payouts")!).approved).toBe(true);
  });

  test("the focused chat shows the same agents beside the conversation, in an always-visible strip, and inside its approval card", async () => {
    store.recordProviderReadiness("mac-mini", [{ provider: "claude", state: "unknown", reason: "installed (claude 1.2.3); no non-spending login check exists", probe: "version" }], T0);
    const cookie = await loginAs("alex", approverToken);
    const chat = await page(cookie, "/chat?task=payouts");
    // Package 2: the approval card is a section — the concise plan, then
    // the Review plan disclosure over the exact terms.
    const chatActionStart = chat.indexOf('id="task-chat-action"');
    const approvalCard = chatActionStart < 0 ? "" : chat.slice(chatActionStart, chat.indexOf("</form>", chatActionStart) + 7).replace(/<!-- -->/g, "");
    // The same Agent row as the task page: every leg the yes binds, the reviewer included, and the size.
    expect(approvalCard).toMatch(/<dt>Agent<\/dt><dd><p>Claude Sonnet plans; Claude Opus builds and fixes[^<]* reviews \(large change: strongest agents plan and build\)<\/p>/);
    expect(approvalCard).not.toContain("not yet checked");
  });

  test("simple-controls: the change controls offer only configured, role-valid agents from a select, a size choice in plain words, and quote no command line; an unconfigured pair is refused", async () => {
    const cookie = await loginAs("alex", approverToken);
    const html = await page(cookie, "/t/payouts");
    const card = agentsCardOf(html);
    // The native task picker consumes the same configured form from the signed-in workspace view.
    const workspace = await fetch(url("/t/payouts?format=workspace&version=payouts"), { headers: { cookie, accept: "application/json" } });
    const data = await workspace.json() as { version: number; view: { kind: string; sections: BrowserTaskSection[] } };
    expect(data.version).toBe(1);
    expect(data.view.kind).toBe("task");
    const scopeSection = data.view.sections.find(section => section.id === "scope")!;
    const scopeRendered = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskSectionBody, { section: scopeSection })));
    expect(scopeRendered).toContain('action="/t/payouts/route"');
    const change = /<details class="agents-change">(.*?)<\/details>/s.exec(card)?.[1] ?? "";
    // One form per role, a select of exact configured pairs, no free text.
    expect(change).not.toContain('name="model"');
    expect(change).not.toContain('name="provider"');
    const forms = [...change.matchAll(/<form[^>]*class="agents-form"[^>]*action="\/t\/payouts\/route"[^>]*>(.*?)<\/form>/gs)].map(one => one[1] ?? "");
    expect(forms).toHaveLength(3);
    const optionsOf = (form: string): string[] => [...form.matchAll(/<option value="([^"]+)"/g)].map(one => one[1] ?? "");
    const byPhase = Object.fromEntries(forms.map(form => [/name="phase" value="([a-z]+)"/.exec(form)?.[1] ?? "", optionsOf(form)]));
    // Each role's OWN configured pairs: the everyday sonnet everywhere, the
    // strong opus builder only where it was configured (build, and repair
    // on the build provider), the strong codex reviewer only for review.
    expect(byPhase["plan"]).toEqual(["claude|sonnet"]);
    expect(byPhase["build"]).toEqual(["claude|sonnet", "claude|opus"]);
    // Repairs stay on the build provider; gemini never reviews (and was never configured).
    expect(byPhase["repair"]).toEqual(["claude|sonnet", "claude|opus"]);
    expect(byPhase["review"]).toBeUndefined();
    expect(change).not.toContain("gemini");
    // A pair nobody configured is refused, in words, whatever the client typed.
    const csrf = csrfOf(html);
    const digest = store.getScope("payouts")!.digest;
    const unconfigured = await post(cookie, "/t/payouts/route", { csrf, sawDigest: digest, phase: "build", agent: "codex|gpt-5" });
    expect(unconfigured.status).toBe(400);
    expect(await unconfigured.text()).toContain("not one of the configured agents for the builder right now (claude · sonnet, claude · opus)");
    expect(store.refFor("built-in", "payouts").routeOverrides).toEqual([]);
    // A strong planner configured later is offered for the planner — and only then.
    store.setPhaseTierConfig("installation", "plan", "strong", "claude", "opus", "test", T0);
    // The select's own value lands as an exact, attributed choice.
    const chosen = await post(cookie, "/t/payouts/route", { csrf, sawDigest: digest, phase: "plan", agent: "claude|opus" });
    expect(chosen.status).toBe(303);
    expect(store.refFor("built-in", "payouts").routeOverrides).toEqual([expect.objectContaining({ phase: "plan", provider: "claude", model: "opus", by: "alex" })]);
  });

  test("size: an approver sets a task's size from the page; the approval says it plainly before the password, with the reason", async () => {
    const cookie = await loginAs("alex", approverToken);
    store.setPhaseTierConfig("installation", "build", "light", "claude", "haiku", "test", T0);
    const html = await page(cookie, "/t/payouts");
    expect((await post(cookie, "/t/payouts/route", { csrf: csrfOf(html), sawDigest: store.getScope("payouts")!.digest, size: "tiny" })).status).toBe(400);
    // A small change makes no plan.
    const sized = await post(cookie, "/t/payouts/route", { csrf: csrfOf(html), sawDigest: store.getScope("payouts")!.digest, size: "small" });
    expect(sized.status).toBe(303);
    expect(store.refFor("built-in", "payouts").sizing).toEqual({ size: "small", risky: false, source: "person", reason: "set by alex" });
    expect(store.refFor("built-in", "payouts").plan).toBeNull();
    const ceremony = (/<form[^>]*action="\/t\/payouts\/approve"[^>]*>(.*?)<\/form>/s.exec(await page(cookie, "/t/payouts"))?.[1] ?? "").replace(/<!-- -->/g, "");
    const sizeAt = ceremony.indexOf("(small change: strongest model, no plan)");
    expect(sizeAt).toBeGreaterThan(-1);
    expect(ceremony.indexOf("data-ink-approve")).toBeGreaterThan(sizeAt);
    // The rubric here asks for screenshots, which lifts the builder: the Agent row says what actually runs, and the
    // planner that a small change skips is still named, as what it is.
    expect(ceremony).toMatch(/<dt>Agent<\/dt><dd><p>[^<]*plans only if you ask for a plan \(small change: strongest model, no plan\)<\/p>/);
  });

  test("size: setting a size keeps the risky flag, and the page can mark a task risky", async () => {
    const cookie = await loginAs("alex", approverToken);
    const html = await page(cookie, "/t/payouts");
    // The form as a browser sends it: the hidden "no", then the ticked box.
    const form = (fields: [string, string][]) =>
      fetch(url("/t/payouts/route"), { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams([["csrf", csrfOf(html)], ["sawDigest", store.getScope("payouts")!.digest], ...fields]), redirect: "manual" });
    expect((await form([["size", "small"], ["risky", "no"], ["risky", "yes"]])).status).toBe(303);
    expect(store.refFor("built-in", "payouts").sizing).toMatchObject({ size: "small", risky: true, source: "person" });
    // A size alone (another client, no box) keeps the flag.
    expect((await form([["size", "medium"]])).status).toBe(303);
    expect(store.refFor("built-in", "payouts").sizing).toMatchObject({ size: "medium", risky: true });
    // Unticked on the form: not risky.
    expect((await form([["size", "medium"], ["risky", "no"]])).status).toBe(303);
    expect(store.refFor("built-in", "payouts").sizing).toMatchObject({ size: "medium", risky: false });
    expect((await form([["risky", "maybe"]])).status).toBe(400);
  });

  test("consent: the task page and the focused chat restate the same concise exact agents before the password, with runtime limits among the usual project settings; Home only leads there", async () => {
    const cookie = await loginAs("alex", approverToken);
    const ceremonyOf = (html: string, action: string, surface: "task" | "chat"): string => {
      if (surface === "chat") {
        const s = html.indexOf('id="task-chat-action"');
        return s < 0 ? "" : html.slice(s, html.indexOf("</form>", s) + 7).replace(/<!-- -->/g, "");
      }
      return (new RegExp(`<form[^>]*action="${action}"[^>]*>(.*?)<\\/form>`, "s").exec(html)?.[1] ?? "").replace(/<!-- -->/g, "");
    };
    // The task page and chat share the approval sheet: every agent in one Agent row before the confirmation control, and the
    // runtime limits among the usual project settings (one tap, still before confirmation).
    const sheet = (ceremony: string, surface: "task" | "chat"): void => {
      const whoAt = ceremony.search(/<dt>Agent<\/dt><dd><p>Claude Sonnet plans; Claude Opus builds and fixes[^<]* reviews \(large change: strongest agents plan and build\)<\/p>/);
      const usualAt = ceremony.indexOf('<details class="approval-details terms-usual" data-terms-usual="">');
      const confirmAt = ceremony.indexOf(surface === "task" ? "data-ink-approve" : 'name="token"');
      expect(whoAt).toBeGreaterThan(-1);
      expect(usualAt).toBeGreaterThan(whoAt);
      expect(confirmAt).toBeGreaterThan(usualAt);
      expect(ceremony.slice(usualAt, confirmAt)).toContain("<dt>Time limit</dt>");
      expect(ceremony).not.toContain("<details open");
      expect(ceremony).not.toContain("not yet checked");
      expect(ceremony.replace(/<[^>]+>/g, " ")).not.toMatch(/--dangerously|config set|task route/);
    };
    sheet(ceremonyOf(await page(cookie, "/t/payouts"), "\\/t\\/payouts\\/approve", "task"), "task");
    sheet(ceremonyOf(await page(cookie, "/chat?task=payouts"), "\\/t\\/payouts\\/approve", "chat"), "chat");
    // With the sign-in's remembered password forgotten, the ceremony still asks for it (a remembered one is one click,
    // password-freshness.serve.test.ts).
    expect((await post(cookie, "/session/forget-password", { csrf: csrfOf(await page(cookie, "/t/payouts")), return: "/" })).status).toBe(303);
    sheet(ceremonyOf(await page(cookie, "/t/payouts"), "\\/t\\/payouts\\/approve", "task"), "task");
    // Home carries no ceremony of its own: the row is a link to the page that restates the agents.
    const home = await page(cookie, "/");
    expect(home).not.toContain('name="token"');
    expect(ceremonyOf(home, "\\/t\\/payouts\\/approve", "task")).toBe("");
    const row = workNeedsRowsOf(workspaceOf(home)).find(one => one.id === "payouts");
    expect(row?.action?.href).toMatch(/^\/t\/payouts(?:[?#]|$)/);
    sheet(ceremonyOf(await page(cookie, row!.action!.href), "\\/t\\/payouts\\/approve", "task"), "task");
    // Changing an agent invalidates the approval every surface signed under.
    const before = store.getScope("payouts")!;
    expect(approve(store, "payouts", "alex", T0, before.digest, approverToken).ok).toBe(true);
    const html = await page(cookie, "/t/payouts");
    const changed = await post(cookie, "/t/payouts/route", { csrf: csrfOf(html), sawDigest: before.digest, phase: "build", agent: "claude|sonnet" });
    expect(changed.status).toBe(303);
    expect(approvalOf(store.getScope("payouts")!)).toMatchObject({ approved: false, reason: "changed" });
    for (const [path, surface] of [["/t/payouts", "task"], ["/chat?task=payouts", "chat"]] as const) {
      const ceremony = ceremonyOf(await page(cookie, path), "\\/t\\/payouts\\/approve", surface);
      expect(ceremony, path).toMatch(/<dt>Agent<\/dt><dd><p>Claude Sonnet plans, builds and fixes/);
      // A pick by hand differs from the project's usual one: said in the open.
      expect(ceremony, path).toContain("<dt>Your pick</dt><dd><p>builder Claude Sonnet, not the project’s usual pick</p>");
    }
  });

  test("risky sizing is named on the task's approval and the focused chat, where Home's row leads", async () => {
    const cookie = await loginAs("alex", approverToken);
    const html = await page(cookie, "/t/payouts");
    expect((await post(cookie, "/t/payouts/route", {
      csrf: csrfOf(html), sawDigest: store.getScope("payouts")!.digest,
      size: "medium", risky: "yes",
    })).status).toBe(303);
    store.setPlanState(store.refFor("built-in", "payouts").id, "drafted");
    const home = await page(cookie, "/");
    const row = workNeedsRowsOf(workspaceOf(home)).find(one => one.id === "payouts");
    expect(home).not.toContain('name="token"');
    for (const path of ["/t/payouts", "/chat?task=payouts", row!.action!.href]) {
      const shown = await page(cookie, path);
      const chatStart = shown.indexOf('id="task-chat-action"');
      const ceremony = (path.startsWith("/chat")
        ? (chatStart < 0 ? "" : shown.slice(chatStart, shown.indexOf("</form>", chatStart) + 7))
        : /<form[^>]*action="\/t\/payouts\/approve"[^>]*>(.*?)<\/form>/s.exec(shown)?.[1] ?? "").replace(/<!-- -->/g, "");
      expect(ceremony, path).toMatch(/\(risky change: strongest agents plan and build\)/);
      expect(ceremony, path).not.toContain("Routine:");
    }
    const scope = store.getScope("payouts")!;
    expect(scope.riskLevel).toBe("routine");
    expect(approve(store, "payouts", "alex", T0, scope.digest, approverToken).ok).toBe(true);
  });

  test("a routed task whose approval lost its agents shows the closed door in words, and a proven pre-routing approval shows its profile", async () => {
    const cookie = await loginAs("alex", approverToken);
    const scope = store.getScope("payouts")!;
    expect(approve(store, "payouts", "alex", T0, scope.digest, approverToken).ok).toBe(true);
    store.raw().prepare("UPDATE task_scope SET approved_route_json = NULL WHERE task_id = 'payouts'").run();
    const gone = agentsCardOf(await page(cookie, "/t/payouts"));
    expect(gone).toContain('<span class="badge">Cannot be read</span>');
    expect(gone).toContain("the approval sealed no agent route");
    expect(gone).toContain("Nothing runs for this task until its plan is saved again and approved.");
    store.raw().prepare("UPDATE task_scope SET route_era = NULL, proposed_route_json = NULL WHERE task_id = 'payouts'").run();
    const legacy = agentsCardOf(await page(cookie, "/t/payouts"));
    expect(legacy).toContain("claude · opus builds and repairs (repair model opus); the planner and reviewer come from configuration at run time");
  });
});

describe("/peek: every live agent in the console, now the Agents board", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let evidenceRoot: string;
  let approverToken: string;

  const login = async (): Promise<string> => {
    const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken }), redirect: "manual" });
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  beforeEach(async () => {
    store = openStore(":memory:");
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-serve-peek-"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), localRunner: "night-shift-1" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("Peek opens the Agents board, whose opened agent reads its sanitized live transcript; signed-out is a redirect", async () => {
    const { openLiveLog } = await import("./live.js");
    store.createTask({ id: "t-peek", title: "Harden webhook retries" }, T0);
    const ref = store.refFor("built-in", "t-peek").id;
    store.placeTask(ref, "/repo/main");
    register(store, { name: "night-shift-1", host: "host", capacity: 2, repos: ["/repo/main"], now: new Date(), newToken: () => "tok-peek" });
    const taken = acquire(store, ref, "night-shift-1", { token: "tok-peek", now: new Date(), ttlMs: 60 * 60_000 });
    if (!taken.ok) throw new Error("claim failed");
    const run = store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "night-shift-1", role: "builder", provider: "codex", branch: "standing-orders/t-peek", worktree: "/pool/t-peek", now: new Date(), ...presented(store, ref, "builder", { provider: "codex", model: null }) });
    store.setRunPhase(run, "agent-running");
    const log = openLiveLog(evidenceRoot, run);
    log?.observe({ type: "item.completed", item: { type: "agent_message", text: "Reading the retry loop now." } });
    log?.observe({ type: "item.completed", item: { type: "command_execution", command: "cat secrets" } });
    log?.close();

    const anonymous = await fetch(`${base}/peek`, { redirect: "manual" });
    expect(anonymous.status).toBe(303);

    const cookie = await login();
    // Peek became the Agents board: the old address opens it.
    const peek = await fetch(`${base}/peek`, { headers: { cookie }, redirect: "manual" });
    expect(peek.headers.get("location")).toBe("/agents");
    const page = await (await fetch(`${base}/agents?run=${run}`, { headers: { cookie } })).text();
    const view = workspaceOf(page).view as import("./browser-workspace.js").BrowserAgentsView;
    expect(view.groups.flatMap(group => group.rows.map(row => [row.title, row.agent]))).toEqual([["Harden webhook retries", "Codex"]]);
    // The opened agent reads its transcript through the run page's own window: our words, never the command.
    // No pool configured here: the live look at its checkout says where it can be read rather than a server error.
    expect(view.selected).toMatchObject({ runId: run, transcript: `/r/${run}?fragment=transcript&shape=records`, peek: null });
    const transcript = await (await fetch(`${base}${view.selected!.transcript}&from=0`, { headers: { cookie } })).json() as { records: unknown[]; notes: unknown[] };
    // Commands are hidden unless the project shows them: the step, never the command.
    expect(transcript.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ k: "open", detail: "base" }),
      expect.objectContaining({ k: "say", t: ["Reading the retry loop now."] }),
      expect.objectContaining({ k: "step", kind: "command" }),
    ]));
    expect(JSON.stringify(transcript)).not.toContain("cat secrets");
    expect(transcript.notes).toEqual([]);

    // The run page of a non-claude run notes why live transcript is only for claude.
    const runPage = await (await fetch(`${base}/r/${run}`, { headers: { cookie } })).text();
    expect(runPage).toContain("The live transcript needs the claude harness for now; this build runs on");

    store.finishRun(run, { outcome: "built", now: new Date() });
    const done = workspaceOf(await (await fetch(`${base}/agents`, { headers: { cookie } })).text()).view as import("./browser-workspace.js").BrowserAgentsView;
    expect(done.groups.map(group => [group.key, group.rows[0]!.label])).toEqual([["done", "Done"]]);
  });
});

describe("Home says when nothing will build (install review)", () => {
  let store: Store;
  let server: Server;
  let base: string;
  let evidenceRoot: string;
  let approverToken: string;

  const login = async (): Promise<string> => {
    const response = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken }), redirect: "manual" });
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  beforeEach(async () => {
    store = openStore(":memory:");
    evidenceRoot = mkdtempSync(join(tmpdir(), "standing-orders-serve-worker-"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    approverToken = added.token;
    server = createDecisionServer({ store, evidenceRoot, clock: () => new Date() });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("no worker registered, a stale worker, and an answering worker each say the right thing", async () => {
    // The inbox's notice became the task's own need: approved work with no one to build it asks on Home, and every
    // "Connect a builder" leads to the one command.
    store.createTask({ id: "t-idle", title: "waiting to build" }, T0);
    store.placeTask(store.refFor("built-in", "t-idle").id, "/repo/main");
    sealScopeFixture(store, "t-idle", approverToken);
    const cookie = await login();
    const rowOf = async () => {
      const home = await (await fetch(`${base}/`, { headers: { cookie } })).text();
      const view = workspaceOf(home).view as BrowserWorkView;
      // What it asks (Home's own kind), or "working" for a row Work lists below Needs you.
      const waiting = workNeedsRowsOf(workspaceOf(home)).map(row => ({ ...row, group: row.ask as string }));
      return [...waiting, ...view.list.rows.filter(row => row.ask === null).map(row => ({ ...row, line: row.detail, group: "working" }))].find(row => row.id === "t-idle");
    };
    let row = await rowOf();
    expect(row).toMatchObject({ group: "other", line: "No builder works on this project yet. Connect one so the task can start.", action: { label: "Connect a builder" } });
    const start = await (await fetch(`${base}${row!.action!.href}`, { headers: { cookie } })).text();
    expect(start).toContain("No builder is connected");
    expect(start).toContain("toolroll up");
    expect(start).not.toContain("toolroll daemon install");

    register(store, { name: "old-1", host: "h", capacity: 1, repos: ["/repo/main"], now: new Date(Date.now() - 30 * 24 * 60 * 60_000), newToken: () => "tok-old" });
    row = await rowOf();
    expect(row).toMatchObject({ group: "other", action: { label: "Start the builder" } });

    store.touchRunner("old-1", new Date());
    row = await rowOf();
    expect(["working", undefined]).toContain(row?.group);
    expect(row?.action?.label ?? "").not.toMatch(/builder/i);
  });
});

describe("failures say what failed and builds say how far along: the demo's own failed and building tasks", () => {
  let made: ReturnType<typeof createDemoSandbox>;
  let server: Server;
  let base: string;
  let cookie: string;

  beforeEach(async () => {
    made = createDemoSandbox(new Date());
    made.lead.stop();
    server = createDecisionServer({ store: made.store, evidenceRoot: made.evidenceRoot, clock: () => new Date(), repos: made.seed.repos });
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
    const signedIn = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "demo", token: made.seed.login.password }), redirect: "manual" });
    cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] as string;
  });

  afterEach(async () => {
    await new Promise<void>(done => server.close(() => done()));
    made.store.close();
    rmSync(made.sandbox, { recursive: true, force: true });
  });

  const runsOf = (task: string) => made.store.runsFor(made.store.lookupRef(task)!.id);

  test("the building task says which step it is stuck on in place of the step line, with Stop in the same card, and its earlier stopped attempt is one quiet line", async () => {
    const html = await (await fetch(`${base}/t/harden-webhook-retries`, { headers: { cookie } })).text();
    const building = workspaceOf(html).view as import("./browser-workspace.js").BrowserTaskView;
    const stuck = "Stuck on step 4 of 6: the flag is off in the staging deploy target — confirming before enforcing.";
    expect(building.status!.status.headline).toBe("Building");
    expect(building.status!.status.sentence).toBe(stuck);
    expect(building.progress).toMatchObject({ line: stuck, stuck: {
      step: 4, why: "the flag is off in the staging deploy target — confirming before enforcing", line: stuck,
      action: { label: "Send the agent a note", href: "#steering" } } });
    // The Build row's steps, typed, from the latest checkpoint: the stuck one says so.
    expect(building.progress!.steps!.map(one => one.state)).toEqual(["completed", "completed", "current", "blocked", "pending", "pending"]);
    expect(building.steps!.find(one => one.key === "build")).toMatchObject({ state: "current", mark: "live", open: true });
    // The act lands somewhere real: the Steering fold with its note form.
    expect(building.manage.some(one => one.id === "steering")).toBe(true);
    // Stop is in that card, for this exact build; the control card below keeps its details but not a second Stop, and
    // no panel says the live file view is off.
    const live = runsOf("harden-webhook-retries").find(one => one.outcome === null && one.role === "builder")!;
    expect(building.stop).toEqual({ action: "/t/harden-webhook-retries/stop", run: live.id });
    const controlBlock = building.lead.find(one => one.key === "control")!;
    const control = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskLeadCard, { block: controlBlock })));
    expect(control).toContain(`data-control-run="${live.id}"`);
    expect(control).toContain(`Stop details · build #${live.id}`);
    expect(control).not.toContain("task-stop-form");
    expect(control).not.toContain(">Stop</button>");
    expect(building.lead.some(one => one.key === "attempt")).toBe(false);
    expect(renderedHtmlOf(html)).not.toContain("the live file view is off");
    // The card keeps its way to the build's own record.
    expect(building.record).toEqual({ label: `Build #${live.id} record`, href: `/r/${live.id}` });
    const stopped = runsOf("harden-webhook-retries").find(one => one.role === "builder" && one.outcome === "refused")!;
    expect(building.earlier).toEqual({ summary: "1 earlier attempt stopped", attempts: [{ label: `Build #${stopped.id}`, href: `/t/harden-webhook-retries?tab=result&run=${stopped.id}`, text: "The plan changed, so a fresh attempt took over." }] });
    // Not a red mark in the thread beside the healthy build.
    expect(building.thread!.some(one => one.key === `run-${stopped.id}`)).toBe(false);
    expect(building.thread!.some(one => one.kind === "progress" && /^Building/.test(one.title))).toBe(true);
  });

  test("the Tasks list says the same: a failed row from the database alone, a live row from its own attempt's progress", async () => {
    const rowsOf = async () => workListOf(workspaceOf(await (await fetch(`${base}/`, { headers: { cookie } })).text())).rows;
    const ref = made.store.lookupRef("harden-webhook-retries")!;
    const live = runsOf("harden-webhook-retries").find(one => one.outcome === null && one.role === "builder")!;
    const stopped = runsOf("harden-webhook-retries").find(one => one.role === "builder" && one.outcome === "refused")!;
    const recorded = made.store.latestCheckpointForRun(live.id)!;
    const at = (states: ("pending" | "current" | "completed" | "blocked")[]) => ({ revisionHash: recorded.snapshot.revisionHash,
      milestones: recorded.snapshot.milestones.map((one, index) => ({ id: one.id, state: states[index]!, note: null })) });
    // Moving on, the live build names its step in the plan's own words.
    made.store.insertRunCheckpoint({ run: live.id, taskRef: ref.id, planRevision: recorded.planRevision, snapshot: at(["completed", "current", "pending", "pending", "pending", "pending"]) }, new Date());
    // A stopped attempt's later progress is never read as the live build's.
    made.store.insertRunCheckpoint({ run: stopped.id, taskRef: ref.id, planRevision: recorded.planRevision, snapshot: at(["completed", "completed", "completed", "completed", "current", "pending"]) }, new Date(Date.now() + 1000));
    expect((await rowsOf()).find(row => row.id === "harden-webhook-retries")?.detail).toBe("Step 2 of 6: Add a per-endpoint token-bucket limiter.");
    // Every saved file gone: the live row names its step by number, and the failed row still names the missed requirement.
    rmSync(made.evidenceRoot, { recursive: true, force: true });
    const rows = await rowsOf();
    expect(rows.find(row => row.id === "harden-webhook-retries")?.detail).toBe("Step 2 of 6.");
    expect(rows.find(row => row.id === "retire-legacy-flag")?.detail).toBe("Missed a requirement: No reference to LEGACY_PAYOUT remains in the codebase.");
  });
});
