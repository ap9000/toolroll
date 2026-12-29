import { makeTurnSpec } from "../../test/claude-chat.js";
import paths from "../../test/need-walk.json" with {type: "json"};
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";

import type { WorkRows, StepCards } from "../contracts/engine-api.js";

import type { AlertKind } from "../alert-place.js";
import type { NeedKey } from "../needs-you.js";
import { createRequire } from "node:module";

// Vitest's global setup builds this candidate. Loading that build once avoids transforming the entire server again.
const built = createRequire(new URL("../../dist/cli.js", import.meta.url));
const { guardrails, recordStep }: typeof import("../turbo.js") = built("./turbo.js");
const { alertLineOf }: typeof import("../push-line.js") = built("./push-line.js");
const { alertOpened }: typeof import("../thread-alerts.js") = built("./thread-alerts.js");
const { recordHarnessProblems }: typeof import("../harness-problems.js") = built("./harness-problems.js");
const { addApprover, approve, propose }: typeof import("../scope.js") = built("./scope.js");
const { openStore }: typeof import("../store.js") = built("./store.js");
const { createDecisionServer, phoneActionsOf, phoneDirectChatOf, phoneReadsOf }: typeof import("../serve.js") = built("./serve.js");
const { activatePendingDevice, getDeviceIdempotency, savePendingDevice }: typeof import("../companion/store.js") = built("./companion/store.js");
const { derivePasskeyUserHandle }: typeof import("../companion/webauthn.js") = built("./companion/webauthn.js");
const { phoneParams }: typeof import("../companion/phone-policy.js") = built("./companion/phone-policy.js");
const { createCompanionWork }: typeof import("../companion/work.js") = built("./companion/work.js");
const { register }: typeof import("../runner.js") = built("./runner.js");
const { NEEDS, STORAGE_HOLD_PREFIX }: typeof import("../needs-you.js") = built("./needs-you.js");
const { pauseForAuth }: typeof import("../provider-auth.js") = built("./provider-auth.js");
const { sendFinding, escalateFindingToPerson }: typeof import("../findings.js") = built("./findings.js");
const { keyHashOf }: typeof import("./mutation-key.js") = built("./server/mutation-key.js");
const { acquire }: typeof import("../claim.js") = built("./claim.js");
const { attemptKeyOf, ingestStatus, recordAgentTurn }: typeof import("../agent-board.js") = built("./agent-board.js");
const { advanceFlows }: typeof import("../flow-engine.js") = built("./flow-engine.js");
const { flowFromSteps }: typeof import("../flows.js") = built("./flows.js");
const { diagnoseTaskDispatch }: typeof import("../dispatch.js") = built("./dispatch.js");
const { LAUNCH_HOLD_PREFIX }: typeof import("../launch-failures.js") = built("./launch-failures.js");
const { MARKER }: typeof import("../worktree.js") = built("./worktree.js");
const { PersistentSessions, SESSION_COOKIE }: typeof import("./session.js") = built("./server/session.js");

const now = new Date("2026-12-18T10:00:00Z"), name = "alex", host = "127.0.0.1:49321";
type Client = "web" | "mac" | "phone";
type Reason = NeedKey | "agent-question";
type Path = {
  code: string; post: string; mac: string; phone: string; rpc: string | null;
  gap?: Partial<Record<Client, string>>; alerts?: string[]; unreachable?: string
};
const walk: Record<Reason, Path> = paths.tasks;
const clients: Client[] = ["web", "mac", "phone"];

test("every destination in the phone plan has one owner", () => {
  const inventory = Object.values({ ...walk, ...paths.notices }).flatMap(path => path.alerts ?? []);
  const plan = readFileSync("docs/plans/phone-complete.md", "utf8").split("## Notifications by destination")[1]!;
  const listed = [...plan.matchAll(/^\| (FIX|REMOTE|PHYSICAL) \| ([^|]+) \|/gm)].flatMap(match => match[2]!.split(", "));
  expect(listed.length).toBeGreaterThan(0);
  expect(inventory).toEqual(expect.arrayContaining(listed));
  // Notification.kind is open, so a new producer can predate the plan.
  for (const file of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = readFileSync(join("src", file), "utf8");
    for (const match of source.matchAll(/\bkind:\s*["']([\w-]+)["'][^;]{0,220}?\bpushClass:\s*["']attention["']/g)) {
      expect(inventory, file).toContain(match[1]);
    }
  }
  expect(new Set(inventory).size).toBe(inventory.length);
  expect(readFileSync("src/dispatch.ts", "utf8"), walk.questions.unreachable).not.toContain(walk.questions.code);
});

test.each(clients)("%s can finish what Needs you asks", async client => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  const store = openStore(":memory:");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "need-walk-")));
  const repo = join(root, "shop"), evidenceRoot = join(root, "evidence"), clock = () => now;
  mkdirSync(repo); mkdirSync(evidenceRoot);
  const added = addApprover(store, name, now);
  if (!added.ok) throw Error(added.reason);
  const token = added.token, id = "b".repeat(64), csrf = "c".repeat(64);
  const terminal = client === "mac", mutation = "a".repeat(64);
  store.saveWebSession({
    idHash: PersistentSessions.hash(id), account: name, csrf, role: "approver",
    generation: store.approverGeneration(name)!, createdAt: now.getTime(), lastSeen: now.getTime(), project: null, projectRevision: 0,
    ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: terminal ? "terminal:walk" : null, keyHash: terminal ? keyHashOf(mutation) : null
  });
  const server = createDecisionServer({ store, evidenceRoot, browserKey: true, keyEpoch: "walk", allowedHosts: [host], repos: [repo], clock });
  try {
    const identity = store.workspaceIdentity();
    const phone = {
      kind: "paired-device" as const, deviceId: "dev_alex", accountName: name, workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false as const
    };
    savePendingDevice(store.handle, {
      ...phone, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
      devicePsk: Buffer.alloc(32, 3), accountGeneration: store.accountOf(name)!.generation, createdAt: now.toISOString()
    });
    expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
    const reads = phoneReadsOf(server)!, actions = phoneActionsOf(server)!;
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(identity.id, name);
    if (client === "phone") {
      await enrollAndUnlock(actions, phone, key, handle, { unlock: false });
      const unlock = { verb: "unlock", coverage: 1 };
      const { challenge } = await actions.approvalChallenge(phone, unlock) as { challenge: string };
      await actions.passkeyUnlock(phone, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle) });
    }
    let tapTime = now.getTime();
    const work = createCompanionWork({
      runtime: {
        store, clock, evidenceRoot, managedRepos: () => [repo],
        visible: path => path === repo || (path === null && store.isInstanceOperator(name)), familyOf: task => store.taskFamilyOf(task, [repo], false),
        runVisible: run => store.refById(run.taskRef)?.repo === repo
      }, nowMs: () => tapTime
    });
    const headers = { ...(terminal ? { "x-toolroll-key": mutation, "x-toolroll-client": "terminal" } : {}), host, origin: "http://" + host, cookie: SESSION_COOKIE + "=" + id };
    const get = async (path: string) => {
      const res = await serverRequest(server, path, path.endsWith("/steps") ? { ...headers, "x-toolroll-features": "task.recovery.v1" } : headers);
      expect(res.status, path + res.headers.get("location") + res.body.slice(0, 120)).toBe(200);
      return res.body;
    };
    function seed(task: string) {
      const title = task === "approval" ? "Round tax on each invoice line and keep totals consistent when an order includes a discount and a partial refund" : "Round tax on each invoice line";
      store.createTask({ id: task, title }, now);
      const ref = store.lookupRef(task)!.id;
      if (task === "choose-project") return;
      store.placeTask(ref, repo, {}, now);
      if (task === "define-task") return;
      if (task === "fix-dependency") {
        store.createTask({ id: "rates", title: "Update tax rates" }, now);
        store.placeTask(store.lookupRef("rates")!.id, repo, {}, now);
        expect(store.addEdge(task, "rates").ok).toBe(true);
        store.setTaskState("rates", "cancelled", now);
      }
      if (task === "add-requirement") store.setRequirements(ref, ["tool:billing"]);
      if (["plan-again", "planning-stopped", "connect-builder", "start-builder", "fix-dependency", "add-requirement", "hold", "storage", "launch", "finding"].includes(task)) {
        expect(store.requestPlan(ref, now)).toEqual({ ok: true });
        if (task === "hold") store.hold(ref, "Wait for the new tax rates", null, now);
        if (task === "storage" || task === "launch") store.holdOwned({
          taskRef: ref, ownerKind: "backoff", ownerId: task + ":" + ref,
          reason: task === "storage" ? STORAGE_HOLD_PREFIX + "Allow access to invoices." : LAUNCH_HOLD_PREFIX + "setup p3 c0: The billing tool could not start.", until: null
        }, now);
        if (task === "finding") {
          const sent = sendFinding(store, { taskId: task, source: "person", by: name, summary: "The total rounds down." }, now);
          if (!sent.ok) throw Error(sent.message);
          expect(escalateFindingToPerson(store, sent.id, name, "Is rounding down intentional?", now).ok).toBe(true);
        }
        if (task === "plan-again" || task === "planning-stopped") {
          const run = store.startRun({
            taskRef: ref, runner: "worker", leaseId: task, branch: task, worktree: root, role: "planner", now,
            route: { routeDigest: "legacy", phase: "plan", provider: "claude", model: null, chosen: "legacy" }
          });
          const kind = task === "plan-again" ? "malformed-plan" : "plan-attempts-exhausted";
          store.finishRun(run, { outcome: "failed", reason: kind, now });
          const incident = store.createIncident({ run, kind }, now);
          store.holdOwned({ taskRef: ref, ownerKind: "incident", ownerId: String(incident), reason: kind, until: null }, now);
        }
        return;
      }
      const plan = (goal: string) => propose(store, { taskId: task, goal, touches: ["src/"], acceptance: [{ id: "total", statement: title, how: null, evidence: ["check"] }], now });
      const sign = (digest: string) => expect(approve(store, task, name, now, digest, token).ok).toBe(true);
      if (task === "fix-request") {
        propose(store, { taskId: task, goal: title, touches: ["src/" + "a".repeat(200)], acceptance: [{ id: "total", statement: title, how: null, evidence: ["check"] }], now });
        store.requestPlan(ref, now);
        return;
      }
      const scope = plan(title);
      if (task === "approval" || task === "choose-agent") return;
      sign(scope.digest);
      const route = store.routeAuthorityFor(ref, "builder");
      if (!route?.ok) throw Error("No build route");
      if (task === "agent-question") expect(acquire(store, ref, "choose-project", { token: "choose-project", now, newLeaseId: () => task }).ok).toBe(true);
      const worktree = join(root, task);
      mkdirSync(worktree);
      const run = store.startRun({ taskRef: ref, runner: "choose-project", leaseId: task, branch: task, worktree, now, route: route.stamp });
      if (task === "stop-unproven") {
        mkdirSync(join(worktree, MARKER));
      }
      if (task === "agent-question") {
        store.setTaskState(task, "running", now);
        const attemptKey = attemptKeyOf(store, run)!;
        recordAgentTurn(store, { run, attemptKey, state: "busy", at: now });
        ingestStatus(store, run, attemptKey, { nextOffset: 12, lines: [{ status: "needs-decision", key: "tax", question: "Include shipping?" }] }, now);
        return;
      }
      store.stampRun(run, { scopeDigest: scope.digest });
      if (task === "vanished") return store.setTaskState(task, "running", now);
      if (task === "answer") {
        const decision = store.saveDecision({
          run, urgency: "blocking", recap: "Rounding affects past invoices.", question: "Update past invoices too?",
          options: ["No", "Yes"].map(id => ({ id, label: id, consequence: id === "No" ? "Only new invoices change." : "Recalculate past invoices.", reversible: true })), recommendation: "No"
        }, now);
        store.finishRun(run, { outcome: "parked", now });
        store.holdOwned({ taskRef: ref, ownerKind: "decision", ownerId: String(decision), reason: "Check past invoices", until: null }, now);
        return;
      }
      if (task === "sign-in") {
        store.finishRun(run, { outcome: "failed", reason: "auth-expired", now });
        pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: run, taskRef: ref, now });
        return;
      }
      store.recordOutcomeFacts(run, { headRevision: "b".repeat(40), handoff: "Tax now rounds on each invoice line." });
      store.finishRun(run, { outcome: "built", committed: true, now });
      if (task === "history" || task === "earlier-version") {
        if (task === "earlier-version") {
          store.createTask({ id: "prior", title: "Prepare tax rates" }, now);
          store.placeTask(store.lookupRef("prior")!.id, repo, {}, now);
        }
        const source = store.startRun({ taskRef: task === "history" ? ref : store.lookupRef("prior")!.id, runner: "worker", leaseId: "source-" + task, branch: task, worktree, now, route: task === "history" ? route.stamp : { phase: "build", provider: "claude", model: null, chosen: "legacy", routeDigest: "legacy" } });
        store.finishRun(source, { outcome: "built", now });
        const brief = store.saveArtifact({ run: source, kind: "revision-brief", key: "revision.json", sha256: "c".repeat(64), bytesOriginal: 0, bytesStored: 0, truncated: false, capture: "Synthetic revision" }, now);
        store.markRevision(ref, task === "history" ? "unreadable" : "prior", brief);
      }
      store.recordRunCheck(run, { status: "passed", exitCode: 0, suites: [] }, now);
      store.setTaskState(task, "done", now);
      if (task === "other") store.hold(ref, "Review the totals", null, now);
      if (task === "replan" || task === "rebuild") {
        const changed = plan("Use the new tax rates");
        const planner = store.routeAuthorityFor(ref, "planner");
        if (!planner?.ok) throw Error("No planner route");
        const follow = store.startRun({ taskRef: ref, runner: "choose-project", leaseId: task + "-plan",
          role: "planner", branch: task, worktree, now, route: planner.stamp });
        if (task === "rebuild") {
          sign(changed.digest);
          expect(store.requeueTask(task, name, now, undefined, { run, digest: changed.digest })).toMatchObject({ ok: false });
        }
        store.finishRun(follow, { outcome: "no-change", now });
      }
    }
    const list = async () => JSON.parse(await get("/work/rows?view=needs-you")) as WorkRows;
    const inbox = async () => await reads.workRows(phone, { view: "needs-you" }) as WorkRows;
    const sign = async (verb: string, params: Record<string, unknown>) => {
      const { challenge, freshApproved, sessionEligible } = await actions.approvalChallenge(phone, { verb, ...params }) as {
        challenge: string; freshApproved: boolean; sessionEligible?: boolean
      };
      return { challenge, idempotencyKey: randomUUID(), ...(freshApproved || sessionEligible
        ? { useFreshSession: true } : { assertion: assertionPayload(key, challenge, handle) }) };
    };
    const change = async (action: string, fields: Record<string, unknown>) =>
      work.call(phone, action, { ...fields, ...await sign("flow", { action, ...fields }) });
    const post = async (path: string, fields: Record<string, string>) => {
      const result = await serverRequest(server, path, { ...headers, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
      return result.status;
    };
    const out = "evidence/needs";
    const demos: Record<string, unknown> = {};
    mkdirSync(out, { recursive: true });
    const harness = paths.notices.harness;
    expect(recordHarnessProblems(store, {
      source: { project: repo }, agentRole: "builder", now,
      problems: [{ kind: "tool-failure", summary: "Invoice export failed to start.", target: "billing" }]
    }).recorded).toBe(1);
    const issue = store.listNotifications().find(n => n.kind === harness.alerts[0])!;
    const issueId = "harness-problem:" + issue.id;
    const asksFor = (page: WorkRows, id: string) => page.needs.flatMap(g => g.rows).filter(r => r.id === id);
    const desktop = await list(), handheld = await inbox();
    for (const page of [desktop, handheld]) expect(asksFor(page, issueId)).toHaveLength(1);
    demos.harness = { id: "harness", control: harness.phone, missing: false, inbox: terminal ? desktop : handheld };
    if (client === "phone") expect(await work.call(phone, "harness_problem.dismiss", { id: issue.id, idempotencyKey: randomUUID() })).toMatchObject({ ok: true });
    else expect(await post(harness.post.replace(":id", String(issue.id)), {})).toBe(303);
    for (const page of [await list(), await inbox()]) expect(asksFor(page, issueId)).toEqual([]);
    expect(store.notificationById(issue.id)?.resolvedAt).toBeTruthy();
    store.createTask({ id: "hidden", title: "A private task" }, now);
    store.placeTask(store.lookupRef("hidden")!.id, join(root, "private"), {}, now);
    const resolved = new Map<string, boolean>();
    for (const [task, spec] of Object.entries(walk)) {
      if (task === "card" || task === "questions") continue;
      const gap = spec.gap?.[client], how = spec.post;
      const label = client + " " + task + " " + (gap ?? "");
      if (task === "connect-builder") for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", name, now);
      if (task === "start-builder" || task === "choose-project") register(store, { name: task, host: "fixture", capacity: 4, repos: [repo], now: task === "start-builder" ? new Date(now.getTime() - 86400000) : now, newToken: () => task });
      tapTime += 20_000;
      seed(task);
      if (task === "storage" || task === "launch") {
        const taskRef = store.lookupRef(task)!.id;
        const kind = spec.alerts![0]!;
        store.enqueueNotification({ source: { taskRef }, kind, dedupeKey: `${kind}:${taskRef}:${now.toISOString()}`,
          pushClass: "attention", link: "/t/" + task, subject: "Try again", body: "" }, now);
      }
      const rootId = task === "earlier-version" ? "prior" : task;
      const row = (client === "phone" ? await inbox() : await list()).rows.find(r => r.id === rootId);
      expect(diagnoseTaskDispatch(store, task, now)?.code, label).toBe(spec.code);
      const path = "/t/" + rootId;
      expect(row?.need?.href, label).toBe(path);
      const demo = { id: rootId, control: client === "phone" ? spec.phone : spec.mac, missing: !!gap, row };
      expect(demo.row?.id, label).toBe(rootId);
      expect(demo.row?.href, label).toBe(path);
      if (task === "agent-question") expect(row?.need?.action?.href, label).toMatch(/^\/agents\?run=\d+$/);
      else expect(row?.need?.action?.label, label).toBe(NEEDS[["rebuild", "replan", "other"].includes(task) ? "review-result" : task as NeedKey].action.label);
      const readSteps = async () => (client === "phone" ? await reads.taskSteps(phone, { task: rootId }, true) : JSON.parse(await get(path + "/steps"))) as StepCards;
      let steps = await readSteps();
      if (client !== "web" && ["choose-agent", "fix-dependency", "vanished", "finding", "launch", "rebuild", "other"].includes(task)) {
        const legacy = client === "phone" ? await reads.taskSteps(phone, { task: rootId })
          : JSON.parse((await serverRequest(server, path + "/steps", headers)).body);
        for (const key of ["recovery", "taskReplies", "agentQuestion", "releasable"]) expect.soft(legacy, label).not.toHaveProperty(key);
        if (task === "vanished") expect.soft(legacy.liveRun).toBe(steps.latestRun);
        if (task === "rebuild") expect.soft(legacy.retry).toBeNull();
        if (task === "other") expect.soft(legacy.held).toBeNull();
      }
      if (client !== "web" && task === "choose-agent") {
        expect(steps.recovery, label).toMatchObject({ kind: "route", choices: [] });
        store.setPhaseConfig("installation", "build", "claude", "sonnet", name, now);
        expect.soft((await readSteps()).recovery?.choices).toEqual([]);
        for (const phase of ["plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", name, now);
        const ref = store.lookupRef(task)!.id;
        store.setPlanPins(ref, "claude", null, now);
        expect.soft((await readSteps()).recovery?.choices).toEqual([]);
        store.setPlanPins(ref, "claude", "sonnet", now);
        steps = await readSteps();
      }
      type PhoneSteps = StepCards & {
        question?: { id: number }, agentQuestion?: { id: number, digest: string, run: number, closed: string | null }, releasable?: { id: number, digest: string }
      };
      const href = row?.need?.action?.href;
      let html = "";
      if (client === "web") {
        const destination = href?.split("#")[0] ?? path;
        if (task === "vanished") {
          const runPage = await serverRequest(server, destination, headers);
          if (runPage.status === 200) html = runPage.body;
          else {
            expect(runPage.headers.get("location"), label).toContain(path);
            html = await get(path);
          }
        } else html = await get(how === "start-builder" ? path : destination);
      }
      const form = (verb: string) => [...html.matchAll(/<form[^>]*action="([^"]+)"[^>]*>[\s\S]*?<\/form>/g)].find(m => m[1]?.endsWith("/" + verb))?.[0] ?? "";
      const value = (verb: string, field: string) => new RegExp('name="' + field + '" value="([^"]+)"').exec(form(verb))?.[1] ?? "";
      const card = terminal && ["approval", "replan"].includes(task) ? JSON.parse(await get(path + "/approval?stepup=1")) : null;
      const overview = terminal && task !== "history" ? JSON.parse(await get("/engine/tasks/" + rootId + "/overview")) : null;
      const result = terminal && steps.review ? JSON.parse(await get(path + "/result")) : null;
      const diff = terminal && steps.review ? JSON.parse(await get(path + "/diff")) : null;
      demos[task] = terminal ? { ...demo, steps, card: card ? { ...card, nonce: "demo" } : null, overview, result, diff } : { ...demo, steps };
      const recovery = steps.recovery;
      const kind = ({ "choose-agent": "route", "choose-project": "place", vanished: "retry", "fix-dependency": "unlink", "stop-unproven": "recheck", "sign-in": "resume", "define-task": "initial",
        ...(terminal && { "agent-question": "reply", launch: "unhold", storage: "unhold" }) } as Record<string, string>)[task];
      if (client !== "web" && kind) expect(recovery, label).toMatchObject({ kind, task, digest: expect.any(String) });
      if (client !== "web" && kind === "retry") expect(steps.liveRun).toBeNull();
      if (task === "sign-in") expect(store.listNotifications().find(n => n.kind === "auth-expired" && n.recipient === name)?.link)
        .toBe("/n/" + store.lookupRef(task)!.id);
      if (client !== "web" && (kind === "place" || kind === "route")) expect(recovery!.choices?.length, label).toBeGreaterThan(0);
      if (["history", "earlier-version", "finding", "fix-request"].includes(task)) {
        expect(recovery, label).toMatchObject({ kind: task === "finding" ? "finding" : how, task: rootId });
      }
      if (gap) {
        if (client === "web") {
          if (task === "choose-agent") expect(form(how), label).toMatch(/<select[^>]*name="agent"[^>]*>\s*<\/select>/);
          else if (how === "start-builder") expect(await get(href!), label).toContain("toolroll up");
          else expect(form(how), label).toBe("");
        } else {
          const wire = steps;
          if (terminal) expect(overview.nextSteps, label).toEqual([]);
          switch (how) {
            case "unhold": expect(client === "phone" ? (steps as PhoneSteps).releasable : steps.held, label).toBeFalsy(); break;
            case "requeue": expect(wire.retry, label).toBeFalsy(); break;
            case "reply": expect(steps, label).not.toHaveProperty("agentQuestion"); break;
            case "plan": expect(wire.planStopped, label).toBeFalsy(); break;
            case "route": expect(wire.models?.length, label).toBeFalsy(); break;
            case "repair-dependency": expect(wire.waitsFor, label).toBeUndefined(); break;
            case "recheck-stopped": expect(wire.stopped, label).toBeFalsy(); break;
            case "place": expect(wire.task.project, label).toBeNull(); break;
            case "start-builder": expect(href, label).toContain("/settings/computers?task=" + task); break;
            case "capability": expect(href, label).toBe(path + "?version=" + task); break;
            case "resume": expect(href, label).toBe("/settings/agents#providers"); break;
            default: throw Error(label);
          }
        }
        continue;
      }
      if (client === "web") {
        if (how === "reply") expect(form(how), label).toContain('data-agent-composer="reply"');
        else expect(form(how), label).toMatch(/<button\b(?![^>]*\sdisabled(?:\s|=|>))/);
        if (how === "repair-dependency") expect(html).toContain('value="unlink"');
        if (how === "follow-through") expect(html).toContain('value="close"');
      }
      const alert = task === "finding" ? store.listNotifications().find(n => n.kind === "finding" && n.taskId === task) : undefined;
      if (task === "finding") expect(alert, label).toBeDefined();
      let status: unknown;
      if (client === "phone") {
        const mobile = steps as PhoneSteps;
        if (!spec.rpc) throw Error(label + " is missing its phone action");
        switch (spec.rpc) {
          case "task.approve": {
            const params = { task, digest: mobile.cards?.find(c => c.terms)?.terms?.key };
            status = await actions.taskApprove(phone, { ...params, ...await sign("approve", params) }); break;
          }
          case "task.accept": {
            const params = { task, runId: mobile.review!.run, receiptDigest: mobile.review!.receipt };
            status = await actions.taskAccept(phone, { ...params, ...await sign("accept", params) }); break;
          }
          case "task.archive": {
            const fields = { task, stamp: recovery!.stamp };
            status = await change(spec.rpc, fields); break;
          }
          case "task.scope": {
            const fields = { task, source: recovery!.source, goal: recovery!.goal, paths: "src/", exclusions: recovery!.exclusions, requirements: recovery!.requirements };
            await expect(change(spec.rpc, { ...fields, source: "stale" })).rejects.toMatchObject({ code: "stale_task" });
            expect(store.getScope(task)?.digest).toBe(fields.source);
            status = await change(spec.rpc, fields); break;
          }
          case "finding.close": {
            const fields = { task, finding: recovery!.finding, round: recovery!.round, note: "We agreed to round down." };
            await expect(change(spec.rpc, { ...fields, round: recovery!.round! + 1 })).rejects.toMatchObject({ code: "refused" });
            expect(store.notificationById(alert!.id)?.resolvedAt).toBeNull();
            status = await change(spec.rpc, fields); break;
          }
          case "task.recover": {
            const method = spec.rpc;
            const fields = { task, action: kind, digest: recovery!.digest, target: recovery!.choices?.[0]?.id ?? recovery!.target, idempotencyKey: randomUUID() };
            const signAct = async (params: typeof fields) => {
              if (kind !== "unlink" && kind !== "resume" && kind !== "place") return params;
              const body = JSON.stringify(params), salt = randomUUID();
              const digest = createHash("sha256").update([salt, method, body].join("\n")).digest("hex");
              const { challenge } = await sign("policy", { action: "phone", digest });
              return phoneParams(method, { phoneAct: { body, salt, challenge, assertion: assertionPayload(key, challenge, handle) } });
            };
            await expect(work.call({ ...phone, accountName: "sam" }, method, fields)).rejects.toMatchObject({ code: "standing_revoked" });
            await expect(work.call(phone, method, { ...fields, task: "hidden" })).rejects.toMatchObject({ code: "not_found" });
            if (kind === "unlink" || kind === "resume" || kind === "place")
              await expect(work.call(phone, method, fields)).rejects.toMatchObject({ live: true });
            await expect(work.call(phone, method, await signAct({ ...fields, digest: "stale" }))).rejects.toMatchObject({ code: "stale_task" });
            if (kind === "place" || kind === "route") {
              await expect(work.call(phone, method, await signAct({ ...fields, target: "other" }))).rejects.toMatchObject({ code: "stale_task" });
            }
            if (kind === "route") {
              const ref = store.lookupRef(task)!.id;
              store.setPlanPins(ref, "claude", null, now);
              await expect(work.call(phone, method, fields)).rejects.toMatchObject({ code: "stale_task" });
              expect(store.lookupRef(task)?.routeOverrides ?? []).toEqual([]);
              store.setPlanPins(ref, "claude", "sonnet", now);
            }
            if (kind === "retry") {
              store.reserveRunProcess(recovery!.run!, now);
              await expect(work.call(phone, method, fields)).rejects.toMatchObject({ code: "stale_task" });
              expect(store.getRun(recovery!.run!)?.outcome).toBeNull();
              store.handle.prepare("DELETE FROM run_process WHERE run=?").run(recovery!.run!);
            }
            if (kind === "recheck") {
              const recoveries = () => store.actionLedger({ repos: null, limit: 100 }).filter(one => one.taskId === task && one.action === "task recovery");
              expect(recoveries()).toEqual([]);
              await expect(work.call(phone, method, fields)).rejects.toMatchObject({ code: "refused" });
              expect.soft(getDeviceIdempotency(store.handle, phone.deviceId, fields.idempotencyKey)).toBeNull();
              expect.soft(recoveries()).toEqual([]);
              rmSync(join(root, task, MARKER), { recursive: true });
            }
            const request = await signAct(fields);
            status = await work.call(phone, method, request);
            if (kind === "recheck") expect.soft(status).toMatchObject({ replayed: false });
            expect(await work.call(phone, method, request)).toMatchObject({ replayed: true });
            break;
          }
          case "task.requeue": status = await work.call(phone, spec.rpc, { task, ...mobile.retry!, idempotencyKey: randomUUID() }); break;
          case "task.plan": if (kind === "initial") {
            const request = { task, digest: recovery!.digest, idempotencyKey: randomUUID() };
            await expect(work.call({ ...phone, accountName: "sam" }, spec.rpc, request)).rejects.toMatchObject({ code: "standing_revoked" });
            await expect(work.call(phone, spec.rpc, { ...request, task: "hidden" })).rejects.toMatchObject({ code: "not_found" });
            await expect(work.call(phone, spec.rpc, { ...request, digest: "old" })).rejects.toMatchObject({ code: "stale_task" });
            status = await work.call(phone, spec.rpc, request);
            expect(await work.call(phone, spec.rpc, request)).toMatchObject({ replayed: true });
            break;
          }
            if (recovery?.kind === "plan") {
            status = await work.call(phone, spec.rpc, { task: recovery.task, source: recovery.source, idempotencyKey: randomUUID() }); break;
          }
            if (!mobile.planStopped) throw Error(label);
            status = await work.call(phone, "task.plan", { task, incident: mobile.planStopped.incident, idempotencyKey: randomUUID() }); break;
          case "decision.answer": status = await work.call(phone, "decision.answer", { decision: mobile.question!.id, choice: "No", idempotencyKey: randomUUID() }); break;
          case "task.respond": {
            const q = mobile.agentQuestion;
            const params = q ? { task, action: "task-reply", target: q.id, run: q.run, digest: q.digest, note: "Include shipping." }
              : { task, action: "release-hold", target: mobile.releasable!.id, digest: mobile.releasable!.digest };
            status = await actions.taskRespond(phone, { ...params, ...await sign("flow", params) }); break;
          }
          default: throw Error(label);
        }
        expect(status, label).toEqual(expect.objectContaining(spec.rpc === "task.requeue" ? { requeued: true } : how === "answer" ? { choice: "No" } : how === "plan" ? { planned: true } : { ok: true }));
      } else {
        const param = (field: string) => value(how, field);
        if (how === "archive") expect(recovery?.version).toBeTruthy();
        const fields: Record<string, string> = {};
        if (how === "approve") Object.assign(fields, { digest: card?.digest ?? param("digest"), nonce: card?.nonce ?? param("nonce"), token },
          !terminal && task === "replan" ? { rebuild: param("rebuild") } : {});
        if (how === "complete") Object.assign(fields, { run: String(steps.review!.run), receipt: steps.review!.receipt });
        if (terminal && kind && kind !== "initial" && kind !== "recheck") fields.shown = recovery!.digest!;
        if (how === "route") Object.assign(fields, { sawDigest: recovery!.source, phase: "build", agent: recovery!.choices![0]!.id });
        if (how === "place") fields.project = recovery!.choices![0]!.id;
        if (how === "unhold" && terminal) fields.hold = recovery?.target ?? String(steps.held!.id);
        if (how === "resume" && terminal) fields.task = task;
        if (how === "answer") Object.assign(fields, { choice: "No", return: "next" });
        if (how === "reply") Object.assign(fields, { question: terminal ? recovery!.target : param("question"), answer: "Include shipping." });
        if (how === "archive") fields.version = terminal ? recovery!.version! : param("version");
        if (how === "requeue" && kind !== "retry") Object.assign(fields, terminal ? { run: String(steps.retry!.run), digest: steps.retry!.digest } : { run: param("run"), digest: param("digest") });
        if (how === "follow-through") Object.assign(fields, { act: "close", finding: String(recovery!.finding), round: String(recovery!.round), note: "We agreed to round down." });
        if (how === "repair-dependency") Object.assign(fields, { blocker: terminal ? recovery!.target : "rates", operation: "unlink" });
        if (how === "plan") {
          fields.source = client === "web" ? param("source") : recovery?.source ?? steps.planStopped?.again?.source ?? steps.plan!.source;
          if (steps.planStopped) fields.incident = String(steps.planStopped.incident);
        }
        if (how === "recheck-stopped") {
          fields.run = terminal ? String(recovery!.run) : param("run");
          rmSync(join(root, task, MARKER), { recursive: true });
        }
        if (how === "scope") Object.assign(fields, terminal
          ? { sawDigest: recovery!.source, goal: recovery!.goal, not: recovery!.exclusions, touches: "src/", "budget-microusd": recovery!.budget, "requirement-new": "", requirement: recovery!.requirements![0] }
          : { sawDigest: param("sawDigest"), goal: "Round tax", touches: "src/", acceptance: "total: Totals match | check" });
        const target = (how === "answer" ? href : how === "resume" ? "/providers/claude" : path) + "/" + how;
        if (!terminal && how === "archive") {
          const stale = await serverRequest(server, target, { ...headers, "content-type": "application/x-www-form-urlencoded" },
            { method: "POST", body: new URLSearchParams({ csrf, ...fields, version: "changed" }).toString() });
          expect(stale.headers.get("content-type")).toContain("text/html");
          expect(stale.body).toContain("This task changed");
        }
        if (!terminal) expect(form(how), label).toContain('action="' + target + '"');
        if (terminal && task === "finding") {
          const local = "d".repeat(64);
          store.handle.prepare("INSERT INTO local_mode VALUES (1, ?, 1, 1, ?, ?)").run(name, now.toISOString(), now.toISOString());
          store.saveWebSession({ ...store.webSession(PersistentSessions.hash(id))!, idHash: PersistentSessions.hash(local),
            authority: "local-owner", localGeneration: 1 });
          headers.cookie = SESSION_COOKIE + "=" + local;
          store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, name, now);
          const refused = await serverRequest(server, target, { ...headers, "x-toolroll-act": "in-place", "content-type": "application/x-www-form-urlencoded" },
            { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
          expect(refused.status).toBe(403);
          expect(JSON.parse(refused.body)).toMatchObject({ outcome: "refused", words: "Sign in with your password to do this." });
          store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: [] }, name, now);
        }
        if (terminal && how === "route") {
          expect(await post(target, { ...fields, sawDigest: "old" })).toBe(409);
          const ref = store.lookupRef(task)!.id;
          store.setPlanPins(ref, "claude", null, now);
          expect(await post(target, fields)).toBe(409);
          expect(store.lookupRef(task)?.routeOverrides ?? []).toEqual([]);
          store.setPlanPins(ref, "claude", "sonnet", now);
        }
        if (fields.shown) {
          expect(await post(target, { ...fields, shown: "old" }), label).toBe(409);
        }
        status = await post(target, fields);
        headers.cookie = SESSION_COOKIE + "=" + id;
        expect(status, label).toBe(303);
      }
      if (task === "choose-agent") {
        expect(diagnoseTaskDispatch(store, task, now)?.code).toBe("needs-approval");
        for (const page of [await list(), await inbox()]) {
          expect(page.rows.find(row => row.id === task)?.need?.action?.label).toBe(NEEDS.approval.action.label);
        }
        continue;
      }
      if (task === "choose-project") {
        expect(store.lookupRef(task)?.repo).toBe(repo);
        const initial = (await readSteps()).recovery!;
        expect(initial.kind).toBe("initial");
        if (terminal) expect(await post(path + "/plan", { source: initial.source! })).toBe(303);
        else expect(await work.call(phone, "task.plan", { task, digest: initial.digest, idempotencyKey: randomUUID() })).toMatchObject({ planned: true });
      }
      if (task === "replan" && client !== "web") {
        const again = (terminal ? JSON.parse(await get(path + "/steps")) : await reads.taskSteps(phone, { task }, true)) as StepCards;
        expect(again.retry, label).toBeTruthy();
        if (terminal) expect(await post(path + "/requeue", { run: String(again.retry!.run), digest: again.retry!.digest })).toBe(303);
        else expect(await work.call(phone, "task.requeue", { task, ...again.retry, idempotencyKey: randomUUID() })).toMatchObject({ requeued: true });
      }
      const next = await reads.taskSteps(phone, { task: rootId }, true) as PhoneSteps;
      const remaining = ["stop-unproven", "other"].includes(task);
      if (task === "earlier-version") expect(store.lookupRef(rootId)?.plan).toBe("requested");
      if (task === "fix-request") expect(store.getScope(task)?.touches).toEqual(["src/"]);
      const later = JSON.parse(await get(path + "/steps")) as StepCards;
      resolved.set(rootId, remaining);
      for (const view of [next, later]) {
        expect(view.cards?.some(c => c.needsYou) ?? false, label + " " + view.headline).toBe(remaining);
        expect(view.headline === "Needs you", label).toBe(false);
        expect(view.recovery, label).toBeUndefined();
        expect(view.review != null, label).toBe(remaining);
        expect(view.held ?? view.planStopped ?? view.retry, label).toBeFalsy();
      }
      expect(next.question ?? next.releasable, label).toBeFalsy();
      expect(next.agentQuestion?.closed === null, label).toBe(false);
      if (alert) expect(store.notificationById(alert.id)?.resolvedAt, label).toBeTruthy();
      if (task === "sign-in") expect(store.listNotifications().filter(n => n.kind === "auth-expired" && n.recipient === name)).toEqual([]);
      if (task === "vanished") {
        expect(store.getTask(task)?.state).toBe("queued");
        expect(store.handle.prepare("SELECT retries FROM retry_episode WHERE task_ref=?").get(store.lookupRef(task)!.id)?.["retries"]).toBe(1);
      }
      if (task === "history") expect(next.headline).toBe("Archived");
      if (task === "replan" || task === "rebuild") expect(store.getTask(task)?.state).toBe("queued");
      if (task === "fix-request") expect(diagnoseTaskDispatch(store, task, now)?.code).toBe("planning-ready");
      store.resolveObsoletePhoneAsks(now);
      const pending = store.listNotifications().filter(n => n.taskId === task && n.pushClass).map(n => n.kind);
      expect(pending, label).toEqual([]);
    }
    for (const page of [await list(), await inbox()]) for (const [id, remaining] of resolved) {
      const labels = page.rows.filter(r => r.id === id && r.need).map(r => r.need!.action?.label);
      expect(labels, id).toEqual(remaining ? ["Open result"] : []);
      if (!remaining) {
        expect(asksFor(page, id), id).toEqual([]);
        expect(page.forYou?.groups.some(g => g.id === id), id).not.toBe(true);
      }
    }
    // A plan request is waiting only while it can make progress. Losing its worker puts the family back.
    const waiting = await list();
    store.setTaskState("prior", "running", now);
    for (const page of [await list(), await inbox()]) {
      expect(page.rows.find(row => row.id === "prior")?.need).toBeTruthy();
      expect(page.needsCount).toBe(waiting.needsCount + 1);
      expect(page.alertBadge).toBe(waiting.alertBadge! + 1);
    }
    store.setTaskState("prior", "done", now);
    for (const view of [JSON.parse(await get("/t/prior/steps")), await reads.taskSteps(phone, { task: "prior" }, true)] as StepCards[]) {
      expect(view.recovery).toBeUndefined();
      expect(view.review?.run).toBe(store.lastBuilderRun(store.lookupRef("earlier-version")!.id)?.id);
    }
    const flow = store.createFlow({ repo, name: "Refunds", by: name, definitionJson: JSON.stringify(flowFromSteps([{ id: "refund", title: "Check refund", kind: "approval", decider: "owner" }], null)) }, now);
    const card = store.addFlowCard({ flow, title: "Refund $40", description: null, stage: "refund", by: name, byKind: "person" }, now);
    expect(advanceFlows(store, repo, now).problems).toEqual([]);
    const notice = store.listNotifications().find(n => n.kind === "flow-decision")!;
    expect(notice.link).toBe("/flows/" + flow + "?card=" + card);
    expect(alertLineOf(notice, null).url).toBe("/?alert=" + notice.id);
    const entry = store.getFlowCard(card)!.entry;
    const sibling = store.addFlowCard({ flow, title: "Refund $25", description: null, stage: "refund", by: name, byKind: "person" }, now);
    const keyOfAsk = (id: number) => "flow-decide:" + id + ":" + entry + ":ask:1";
    for (const id of [card, sibling]) expect(store.enqueueNotification({
      dedupeKey: keyOfAsk(id), kind: "flow-decision", link: "/flows/" + flow + "?card=" + id, subject: "Review refund", body: "",
      source: { project: repo }, recipient: name, pushClass: "attention"
    }, now)).toBe(true);
    const detail = JSON.parse(await get("/flows/" + flow + "?format=json"));
    const mobile = await actions.flowCardRead(phone, { flow, card }) as { digest: string };
    const cards = (page: WorkRows) => asksFor(page, "flow:" + card);
    for (const page of [await list(), await inbox()]) {
      expect(cards(page)).toHaveLength(1);
      expect(cards(page)[0]?.action?.href).toBe(notice.link);
    }
    demos.card = { id: "flow:" + card, href: notice.link, control: terminal ? walk.card.mac : walk.card.phone, missing: false, detail: terminal ? detail : mobile };

    const params = { flow, card, digest: mobile.digest, decision: "approve" };
    expect(walk.card.rpc).toBe("flow.card.decide");
    if (client === "phone") await actions.flowCardDecide(phone, { ...params, ...await sign("flow", { ...params, action: "decide" }) });
    else expect(await post("/flows/" + flow + "/cards/" + card + "/" + walk.card.post, { entry: String(store.getFlowCard(card)!.entry), decision: "approve" })).toBe(200);
    expect(store.getFlowCard(card)?.stage).not.toBe("refund");
    for (const page of [await list(), await inbox()]) expect(cards(page)).toEqual([]);
    const pendingKeys = store.listNotifications().map(n => n.dedupeKey);
    expect(pendingKeys).not.toContain(keyOfAsk(card));
    expect(pendingKeys).toContain(keyOfAsk(sibling));
    const unresolved = store.notificationById(notice.id)?.resolvedAt === null;
    expect(unresolved, walk.card.gap?.[client]).toBe(!!walk.card.gap?.[client]);
    const direct = paths.notices.permission;
    store.upsertProject(repo, "Shop", now);
    const { threadId, turnId } = makeTurnSpec({ store, repo, stateRoot: root, binary: "/fixture/unused", prompt: "Review invoice exports" });
    const step = recordStep(store, { threadId, turnId, repo, person: name }, "export", "Bash", { command: "npm run export-invoices" },
      { clone: repo, cwd: repo, isDirectory: () => true, resolvePath: p => p }, now);
    const ping = store.listNotifications().find(n => n.kind === "direct-chat-step")!;
    expect(alertLineOf(ping, null).url).toBe("/direct-chats/" + threadId);
    const endpoint = direct.post.replace(":thread", threadId).split("/:id")[0]!;
    const history = async () => client === "phone" ? await phoneDirectChatOf(server)!.call(phone, "chat.direct.steps", { threadId }) : JSON.parse(await get(endpoint));
    expect(await history()).toMatchObject({ steps: [{ id: step.id, outcome: "pending" }] });
    const request = guardrails(store, { id: threadId, repo, provider: "claude" }, "Claude")!.pending[0]!;
    demos.permission = { id: threadId, control: terminal ? direct.mac : direct.phone, missing: false, request };
    const deny = { digest: request.digest, decision: "deny" };
    if (client === "phone") {
      expect(await phoneDirectChatOf(server)!.call(phone, direct.rpc, { threadId, step: request.id, ...deny })).toMatchObject({ ok: true });
    } else {
      const response = await serverRequest(server, endpoint + "/" + request.id, { ...headers, "x-csrf-token": csrf, "content-type": "application/json" },
        { method: "POST", body: JSON.stringify(deny) });
      expect(response.status, response.body.slice(0, 110)).toBe(200);
    }
    expect(await history()).toMatchObject({ steps: [{ id: step.id, outcome: "denied" }] });
    expect(store.notificationById(ping.id)?.resolvedAt).toBeTruthy();
    // A task alert acknowledges only the opening account, independently of who resolves the underlying work.
    expect(addApprover(store, "bea", now, { name, token }).ok).toBe(true);
    const task = "notices";
    store.createTask({ id: task, title: "Check invoice exports" }, now);
    const taskRef = store.lookupRef(task)!.id;
    store.placeTask(taskRef, repo, {}, now);
    const kinds = Object.values(walk).flatMap(path => path.alerts ?? []).concat(paths.notices.task.alerts);
    const insert = (kind: string, link: string, onTask: boolean) => {
      const dedupeKey = "walk:" + kind;
      const fact = { dedupeKey, link, subject: "Check invoices", body: "", pushClass: "attention" as const };
      expect(store.enqueueNotification(onTask ? { ...fact, kind, source: { taskRef } } : { ...fact, kind: kind as AlertKind, source: { project: repo } },
        now), kind).toBe(true);
      const saved = store.listNotifications().at(-1)!;
      expect(saved.dedupeKey).toBe(dedupeKey);
      expect(store.accountCanAccess(name, saved.project) && store.pingAllowed(saved, name), kind).toBe(true);
      expect(alertOpened(store, name, saved), kind).toBe(false);
      return saved;
    };
    const alerts = kinds.map(kind => insert(kind, "/t/" + task, true));
    for (const alert of alerts) expect(alertLineOf(alert, null).url, alert.kind).toBe("/n/" + taskRef);
    if (client === "phone") {
      const { opening } = await reads.taskSteps(phone, { task }, true) as StepCards;
      expect(await reads.threadOpened!(phone, { opening })).toMatchObject({ ok: true });
    } else {
      const { opening } = JSON.parse(await get("/t/" + task + "/steps"));
      const result = await serverRequest(server, paths.notices.task.post.replace("::id", "%3A" + task),
        { ...headers, "x-csrf-token": csrf, "content-type": "application/json" }, { method: "POST", body: JSON.stringify({ opening }) });
      expect(result.status).toBe(200);
    }
    for (const alert of alerts) {
      expect(alertOpened(store, name, alert), alert.kind).toBe(true);
      expect(alertOpened(store, "bea", alert), alert.kind).toBe(false);
    }
    for (const notice of Object.values(paths.notices)) {
      if (!("delivered" in notice)) continue;
      for (const kind of notice.alerts) {
        const saved = insert(kind, notice.link, false);
        const destination = alertLineOf(saved, null).url;
        // "alert": the tap names this alert, and the app opens its own screen (alert-place.ts).
        const opens = notice.delivered === "alert";
        expect(destination, kind).toBe(opens ? "/?alert=" + saved.id : notice.delivered);
        expect(!opens && destination !== notice.link, kind).toBe("gap" in notice);
      }
    }
    if (client !== "phone") {
      const path = "/t/" + task, limited = "e".repeat(64);
      expect(store.addEdge(task, "rates").ok).toBe(true);
      expect(JSON.parse(await get(path + "/steps")).recovery).toMatchObject({ kind: "unlink" });
      expect(store.setAccountProjects("bea", [repo], name, now).ok).toBe(true);
      store.saveWebSession({ ...store.webSession(PersistentSessions.hash(id))!, account: "bea",
        generation: store.approverGeneration("bea")!, idHash: PersistentSessions.hash(limited) });
      headers.cookie = SESSION_COOKIE + "=" + limited;
      expect(JSON.parse(await get(path + "/steps"))).not.toHaveProperty("recovery");
      if (!terminal) expect(await get(path)).not.toContain('action="' + path + '/repair-dependency"');
      expect(await post(path + "/repair-dependency", { blocker: "rates", operation: "unlink" })).toBe(403);
      expect(store.blockers(task)).toEqual(["rates"]);
    }
    if (client !== "web") writeFileSync(join(out, client + ".json"), JSON.stringify(demos));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.useRealTimers(); store.close(); rmSync(root, { recursive: true, force: true });
  }
});
