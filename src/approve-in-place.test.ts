/**
 * Approve in place (docs/plans/live-pages-and-home.md B2.3): `x-toolroll-act: in-place` changes only the SHAPE of the
 * approve route's answer. Every proof gives the same result with and without it: one table, run both ways, compares
 * what was kept in the store and the status, and checks each outcome's JSON. What the dispatcher answers before the
 * route (a refused form token, a signed-out caller) is answered as today. Isolated stores and fixture sessions only.
 */
import { stagePlanEdit } from "../test/approval-terms.js";
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { answersInPlace } from "./server/http.js";

let dir: string, store: Store, server: Server, base: string, password: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "so-approve-in-place-"));
  store = openStore(join(dir, "orders.db"));
  const added = addApprover(store, "alex", new Date());
  if (!added.ok) throw new Error("bootstrap");
  password = added.token;
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", new Date());
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: "/repo/main", configDir: dir });
  base = await listenLocal(server);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const IN_PLACE = { "x-toolroll-act": "in-place", accept: "application/json" };
const cookieOf = (answer: Response) => answer.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
const csrfOf = (html: string) => /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)![1]!;
const nonceOf = (html: string) => /name="nonce" value="([0-9a-f]{32})"/.exec(html)?.[1] ?? "";

async function signIn(name: string, token: string) {
  const cookie = cookieOf(await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" }));
  const csrf = csrfOf(await (await fetch(`${base}/tasks`, { headers: { cookie } })).text());
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base, ...headers }, redirect: "manual", body: new URLSearchParams({ csrf, ...fields }) });
  const page = async (id: string) => (await fetch(`${base}/t/${id}`, { headers: { cookie } })).text();
  return { cookie, csrf, post, page };
}

type Session = Awaited<ReturnType<typeof signIn>>;
async function filed(alex: Session, id: string) {
  store.createTask({ id, title: id }, new Date());
  expect((await alex.post(`/t/${id}/scope`, { acceptance: "c1: ok | manual-review", sawDigest: "", goal: `do ${id}`, not: "", touches: "" })).status).toBe(303);
  const page = await alex.page(id);
  // The form's own digest, as the page renders it: the scope's with the approval summary's key (approvalFormDigest). The
  // scope's digest is what the scope editor names as the one it saw.
  return { digest: /name="digest" value="([0-9a-f]+)"/.exec(page)?.[1] ?? "", scopeDigest: store.getScope(id)?.digest ?? "", nonce: nonceOf(page) };
}

type Case = {
  name: string;
  /** Files the task and returns the fields the approve form would send (one click, no password, unless it says). */
  setup: (alex: Session, id: string) => Promise<Record<string, string>>;
  outcome: "approved" | "vote" | "approved-not-rebuilt" | "refused";
  /** Today's status without the header (the success redirect is 303; in place it is 200). */
  status: number | "4xx";
  approved: boolean;
  words?: RegExp;
};

const CASES: Case[] = [
  { name: "a fresh one-click yes", outcome: "approved", status: 303, approved: true, words: /^Approved\.$/,
    setup: async (alex, id) => { const plan = await filed(alex, id); return { nonce: plan.nonce, digest: plan.digest }; } },
  { name: "a stale nonce", outcome: "refused", status: 409, approved: false, words: /stale/,
    setup: async (alex, id) => { const plan = await filed(alex, id); return { nonce: "0".repeat(32), digest: plan.digest }; } },
  { name: "a spent nonce", outcome: "refused", status: 409, approved: false, words: /stale/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      // Spent by an earlier send of this exact form (its person, task and digest) whose password was wrong: the nonce is
      // gone either way. A send that isn't the form's own (another digest, another person) leaves it for its owner.
      expect((await alex.post(`/t/${id}/approve`, { nonce: plan.nonce, digest: plan.digest, token: "not-the-password" })).status).not.toBe(200);
      expect(store.getScope(id)?.approvedBy ?? null).toBeNull();
      return { nonce: plan.nonce, digest: plan.digest };
    } },
  { name: "a plan that changed after the form was drawn (wrong digest)", outcome: "refused", status: 409, approved: false, words: /changed while this form was open/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      expect((await alex.post(`/t/${id}/scope`, { acceptance: "c1: ok | manual-review", sawDigest: plan.scopeDigest, goal: `do ${id} differently`, not: "", touches: "" })).status).toBe(303);
      expect(store.getScope(id)?.digest).not.toBe(plan.scopeDigest);
      return { nonce: plan.nonce, digest: plan.digest };
    } },
  { name: "another viewer's nonce", outcome: "refused", status: 409, approved: false, words: /stale/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      const sam = addApprover(store, `sam-${id}`, new Date(), { name: "alex", token: password });
      if (!sam.ok) throw new Error("sam");
      const theirs = nonceOf(await (await signIn(`sam-${id}`, sam.token)).page(id));
      expect(theirs).not.toBe("");
      return { nonce: theirs, digest: plan.digest };
    } },
  { name: "a password needed (no remembered password)", outcome: "refused", status: 400, approved: false, words: /requires your password/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      // Past the hour: the sign-in's password no longer stands in. The form is drawn then, so its nonce is current.
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
      return { nonce: nonceOf(await alex.page(id)), digest: plan.digest };
    } },
  { name: "a closed door (the task was cancelled)", outcome: "refused", status: "4xx", approved: false, words: /cancelled/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      expect(store.cancelTask(id, new Date(), "not needed")).toEqual({ ok: true });
      return { nonce: plan.nonce, digest: plan.digest };
    } },
  { name: "a revision brief that no longer verifies", outcome: "refused", status: 409, approved: false, words: /approval is blocked: the revision brief/,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      // Its brief goes missing after the form was drawn.
      store.handle.exec("PRAGMA foreign_keys = OFF");
      store.handle.prepare("UPDATE task_ref SET revision_brief_artifact = 999999 WHERE external_id = ?").run(id);
      store.handle.exec("PRAGMA foreign_keys = ON");
      return { nonce: plan.nonce, digest: plan.digest };
    } },
  { name: "a first yes on protected work (a vote)", outcome: "vote", status: 200, approved: false,
    setup: async (alex, id) => {
      const plan = await filed(alex, id);
      vi.spyOn(store, "approvalGate").mockReturnValue({ verdict: "vote", have: 1, need: 2, already: false, protectedWork: true } as never);
      // Protected work takes a password typed now (a remembered one doesn't count): Home sends it to the task page.
      return { nonce: plan.nonce, digest: plan.digest, token: password };
    } },
  { name: "approved, but building again did not start", outcome: "approved-not-rebuilt", status: 200, approved: true, words: /^Approved\. The task changed while this page was open/,
    setup: async (alex, id) => { const plan = await filed(alex, id); return { nonce: plan.nonce, digest: plan.digest, rebuild: "999999" }; } },
];

describe("every proof gives the same result with and without the header", () => {
  for (const one of CASES) {
    test(one.name, async () => {
      const seen: { status: number; approvedBy: string | null; votes: unknown }[] = [];
      for (const inPlace of [false, true]) {
        const alex = await signIn("alex", password);
        const id = `t-${CASES.indexOf(one)}-${inPlace ? "p" : "n"}`;
        const fields = await one.setup(alex, id);
        const answer = await alex.post(`/t/${id}/approve`, { ...fields, return: "next" }, inPlace ? IN_PLACE : {});
        vi.restoreAllMocks();
        const type = answer.headers.get("content-type") ?? "";
        if (inPlace) {
          expect(type).toContain("application/json");
          const body = await answer.json() as { outcome: string; words: string };
          expect(Object.keys(body).sort()).toEqual(["outcome", "words"]);
          expect(body.outcome).toBe(one.outcome);
          expect(typeof body.words).toBe("string");
          if (one.words) expect(body.words).toMatch(one.words);
        } else {
          expect(type).not.toContain("application/json");
          // Today's page says the same words (somewhere in its HTML).
          if (one.words && one.outcome !== "approved") expect(await answer.text()).toMatch(new RegExp(one.words.source.replace(/^\^/, "")));
        }
        seen.push({ status: answer.status, approvedBy: store.getScope(id)?.approvedBy ?? null,
          votes: store.handle.prepare("SELECT COUNT(*) AS n FROM scope_approval_vote WHERE task_id = ?").get(id)?.["n"] });
      }
      const [plain, placed] = seen as [typeof seen[number], typeof seen[number]];
      // The same store effect both ways.
      expect(placed.approvedBy).toBe(plain.approvedBy);
      expect(placed.votes).toBe(plain.votes);
      expect(plain.approvedBy).toBe(one.approved ? "alex" : null);
      // The same status, except that a kept yes answers 200 in place instead of redirecting.
      if (one.status === "4xx") expect(plain.status).toBeGreaterThanOrEqual(400);
      else expect(plain.status).toBe(one.status);
      expect(placed.status).toBe(one.outcome === "approved" ? 200 : plain.status);
    });
  }
});

test("what the dispatcher answers before the route stays as it is today, header or not", async () => {
  const alex = await signIn("alex", password);
  const plan = await filed(alex, "t-door");
  // A refused form token: not the route's JSON, and nothing kept.
  const forged = await fetch(`${base}/t/t-door/approve`, { method: "POST", redirect: "manual", headers: { cookie: alex.cookie, origin: base, ...IN_PLACE },
    body: new URLSearchParams({ csrf: "0".repeat(64), nonce: plan.nonce, digest: plan.digest, return: "next" }) });
  expect(forged.status).toBeGreaterThanOrEqual(300);
  expect(forged.headers.get("content-type") ?? "").not.toContain("application/json");
  // Signed out: not the route's JSON either.
  const signedOut = await fetch(`${base}/t/t-door/approve`, { method: "POST", redirect: "manual", headers: { origin: base, ...IN_PLACE },
    body: new URLSearchParams({ csrf: alex.csrf, nonce: plan.nonce, digest: plan.digest, return: "next" }) });
  expect(signedOut.headers.get("content-type") ?? "").not.toContain("application/json");
  expect(store.getScope("t-door")?.approvedBy ?? null).toBeNull();
});

test("the header is read by one helper, for its exact value only", () => {
  const request = (headers: Record<string, string>) => ({ headers }) as never;
  expect(answersInPlace(request({ "x-toolroll-act": "in-place" }))).toBe(true);
  expect(answersInPlace(request({ "x-toolroll-act": "In-Place" }))).toBe(false);
  expect(answersInPlace(request({ "x-toolroll-act": "in-place " }))).toBe(false);
  expect(answersInPlace(request({}))).toBe(false);
  expect(answersInPlace(null)).toBe(false);
});

test("Home's road against the real console (Passwordless on): a selection read mints nothing and carries a sheet with no form control; the press's read mints; one post in place approves", async () => {
  const alex = await signIn("alex", password);
  const plan = await filed(alex, "t-home");
  const read = async (headers: Record<string, string>) => {
    const answer = await fetch(`${base}/t/t-home?format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json", ...headers } });
    expect(answer.status).toBe(200);
    return (await answer.json() as { sensitive: boolean; view: { approve: { action: string; fields: Record<string, string>; sheet: { digest: string } | null; editor: { action: string } | null } } });
  };
  // A page that carries a password field (here, the approval's own, for a remembered password) is a password page:
  // Home offers only the link to it there.
  expect((await read({ "x-toolroll-read": "prefetch" })).sensitive).toBe(true);
  const { setPasswordless } = await import("./passwordless.js");
  setPasswordless(store, true, "alex", new Date());
  const selection = await read({ "x-toolroll-read": "prefetch" });
  expect(selection.sensitive).toBe(false);
  expect(selection.view.approve.fields["nonce"]).toBe("unminted");
  expect(selection.view.approve.fields["digest"]).toMatch(/^[0-9a-f]{32,64}$/);
  expect(selection.view.approve.action).toBe("/t/t-home/approve");
  // The task page's plan carries its editor; Home's sheet is the structured plan alone (no HTML/controls).
  expect(selection.view.approve.editor?.action).toBe("/t/t-home/scope");
  expect(selection.view.approve.sheet?.digest).toBe(plan.digest);
  expect(JSON.stringify(selection.view.approve.sheet)).not.toMatch(/<\s*(input|form|button|select|textarea)\b/i);
  // An unminted value never approves.
  const unminted = await alex.post("/t/t-home/approve", { nonce: "unminted", digest: selection.view.approve.fields["digest"]!, return: "next" }, IN_PLACE);
  expect(await unminted.json()).toMatchObject({ outcome: "refused" });
  expect(store.getScope("t-home")?.approvedBy ?? null).toBeNull();
  // The press: a header-less read mints for the digest shown, then one post in place, no password field.
  const press = await read({});
  expect(press.view.approve.fields["digest"]).toBe(selection.view.approve.fields["digest"]);
  // The same form as the task page drew: one digest for the same plan and terms on both surfaces.
  expect(press.view.approve.fields["digest"]).toBe(plan.digest);
  expect(press.view.approve.fields["nonce"]).toMatch(/^[0-9a-f]{32}$/);
  const posted = await alex.post("/t/t-home/approve", { nonce: press.view.approve.fields["nonce"]!, digest: press.view.approve.fields["digest"]!, return: "next" }, IN_PLACE);
  expect(posted.status).toBe(200);
  expect(await posted.json()).toEqual({ outcome: "approved", words: "Approved." });
  expect(store.getScope("t-home")?.approvedBy).toBe("alex");
});

test("decision card (?decide=1): approves with exact approvalFormDigest, refuses stale form, restarts drafted plan with note, and /n/<n> redirects to ?decide=1 while waiting", async () => {
  const alex = await signIn("alex", password);
  const { approvalFormDigest } = await import("./task-projection.js");
  const { approvalSummaryOf, summaryContextOf } = await import("./approval-summary.js");
  const { storeEvidence } = await import("./evidence.js");
  const { setPasswordless } = await import("./passwordless.js");
  setPasswordless(store, true, "alex", new Date());

  // 1. Drafted plan waiting for approval: /n/<n> redirects to ?decide=1, ?decide=1 carries decide with exact digest.
  const id = "t-decide";
  store.createTask({ id, title: "Ship decision card" }, new Date());
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, "/repo/main", {}, new Date());
  expect((await alex.post(`/t/${id}/scope`, { acceptance: "c1: works | check", sawDigest: "", goal: "Ship the decision card", not: "", touches: "src/browser/views/decision-card.tsx" })).status).toBe(303);
  const planDoc = "## Approach\nBuild the web decision card.\n## Milestones\n- Add decide address\n- Render risk chart\n## Dependencies\n- None\n## Risks\n- Keep one primary\n## Proof\n- c1: works";
  const planRoute = store.routeAuthorityFor(ref, "planner");
  if (!planRoute?.ok) throw new Error("plan route");
  const planRun = store.startRun({ taskRef: ref, leaseId: "l-plan-1", runner: "w-1", role: "planner", branch: "so/p", worktree: "/tmp/p", route: planRoute.stamp, now: new Date() });
  const artifactId = storeEvidence(store, join(dir, "evidence"), planRun, "plan", "plan.md", Buffer.from(planDoc), "planner", new Date());
  const documentHash = store.getArtifact(artifactId)!.sha256;
  store.finishRun(planRun, { outcome: "built", reason: "plan-drafted", now: new Date() });
  store.setPlanState(ref, "drafted");

  // /n/<n> redirects to /t/<id>?decide=1 when scope is drafted and unapproved.
  const pushRedirect = await fetch(`${base}/n/${ref}`, { headers: { cookie: alex.cookie }, redirect: "manual" });
  expect(pushRedirect.status).toBe(302);
  expect(pushRedirect.headers.get("location")).toBe(`/t/${id}?decide=1`);

  // ?decide=1 workspace view carries decide block with exact approvalFormDigest and planned milestones.
  const decideRes = await fetch(`${base}/t/${id}?decide=1&format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json" } });
  expect(decideRes.status).toBe(200);
  const decideJson = await decideRes.json() as {
    view: {
      decide: {
        decision: { question: string; risk: Record<string, string>; recommended: string };
        approve: { action: string; fields: Record<string, string> };
        cancel: { action: string; fields: Record<string, string> } | null;
        planAction: string;
      } | null;
      thread?: { key: string; title: string; progress?: { planned?: boolean }[] | null }[];
    };
  };
  expect(decideJson.view.decide).not.toBeNull();
  const scope = store.getScope(id)!;
  const expectedDigest = approvalFormDigest(scope.digest, documentHash, approvalSummaryOf(scope, summaryContextOf(store, id, scope, new Date(), null)).key);
  expect(decideJson.view.decide!.approve.fields["digest"]).toBe(expectedDigest);
  expect(decideJson.view.decide!.planAction).toBe(`/t/${id}/plan`);
  expect(decideJson.view.decide!.cancel?.fields).toMatchObject({ state: "queued" });
  const planThreadItem = decideJson.view.thread?.find(one => one.key === "progress");
  expect(planThreadItem?.title).toBe("Plan");
  expect(planThreadItem?.progress?.every(one => one.planned === true)).toBe(true);

  // Stale digest is refused with 409 and approves nothing.
  const stale = await alex.post(`/t/${id}/approve`, { nonce: decideJson.view.decide!.approve.fields["nonce"]!, digest: "0".repeat(32), return: "next" }, IN_PLACE);
  expect(stale.status).toBe(409);
  expect(store.getScope(id)?.approvedBy ?? null).toBeNull();

  // Plan it differently (POST /t/<id>/plan with a note) restarts a drafted plan and files a steer note.
  const beforeGen = store.refForId(ref)!.planningGeneration;
  const replan = await alex.post(`/t/${id}/plan`, { note: "Split into two smaller steps.", digest: expectedDigest });
  expect(replan.status).toBe(303);
  expect(store.refForId(ref)!.plan).toBe("requested");
  expect(store.refForId(ref)!.planningGeneration).toBe(beforeGen + 1);
  expect(store.listSteerNotes(ref).some(one => one.note === "Split into two smaller steps.")).toBe(true);

  const apply = stagePlanEdit(store, join(dir, "evidence"), id, new Date(scope.proposedAt));
  store.setPlanState(ref, "drafted");
  const original = await fetch(`${base}/t/${id}?decide=1&format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json" } });
  const { view } = await original.json() as { view: { decide: { approve: { fields: Record<string, string> } } } };
  apply();
  const refused = await alex.post(`/t/${id}/approve`, { ...view.decide.approve.fields, note: "Old plan" }, IN_PLACE);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ outcome: "refused", words: expect.stringContaining("changed") });
  expect(store.getScope(id)?.approvedDigest).toBeNull();
  expect(store.listSteerNotes(ref).some(one => one.note === "Old plan")).toBe(false);
  const freshRes = await fetch(`${base}/t/${id}?decide=1&format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json" } });
  const freshJson = await freshRes.json() as { view: { decide: { approve: { fields: Record<string, string> } } | null } };
  const exactDigest = freshJson.view.decide!.approve.fields["digest"]!;
  const exactNonce = freshJson.view.decide!.approve.fields["nonce"]!;
  // The card's approve form carries its note field by the name the route reads, so a password (native) submit sends it.
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { FormToken } = await import("./browser/ui/post-form.js");
  const { TaskView } = await import("./browser/views/task-view.js");
  const cardMarkup = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskView, { view: freshJson.view as never, csrf: "csrf" })));
  const cardForm = /<form[^>]*data-decision-card=""[^>]*>[\s\S]*?<\/form>/.exec(cardMarkup)?.[0] ?? "";
  expect(cardForm).toMatch(/<textarea[^>]*name="note"/);
  const approved = await alex.post(`/t/${id}/approve`, { nonce: exactNonce, digest: exactDigest, return: "next" }, IN_PLACE);
  expect(approved.status).toBe(200);
  expect(await approved.json()).toEqual({ outcome: "approved", words: "Approved." });
  expect(store.getScope(id)?.approvedDigest).toBe(scope.digest);

  // Once approved: /n/<n> redirects to /t/<id> (not ?decide=1), ?decide=1 has no decide block, and /plan with note is refused 409.
  const afterPush = await fetch(`${base}/n/${ref}`, { headers: { cookie: alex.cookie }, redirect: "manual" });
  expect(afterPush.status).toBe(302);
  expect(afterPush.headers.get("location")).toBe(`/t/${id}`);
  const afterDecide = await (await fetch(`${base}/t/${id}?decide=1&format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json" } })).json() as { view: { decide?: unknown } };
  expect(afterDecide.view.decide ?? null).toBeNull();
  const refusedReplan = await alex.post(`/t/${id}/plan`, { note: "Too late." });
  expect(refusedReplan.status).toBe(409);
});

test("decision card's note: a password (native) approval files it once with the yes; a note that won't store approves nothing and spends no nonce; one click without a note files nothing", async () => {
  const { TEXT_LIMITS } = await import("./text-limits.js");
  const alex = await signIn("alex", password);
  const notesOf = (id: string) => store.listSteerNotes(store.refFor("built-in", id).id).map(one => one.note);

  // (b) A note over the limit, or with a control character, refuses before any proof: unapproved, nothing filed, and
  // the form's nonce still approves afterwards.
  const plan = await filed(alex, "t-note");
  for (const note of ["x".repeat(TEXT_LIMITS.note + 1), "Ring \u0007 the bell"]) {
    const refused = await alex.post("/t/t-note/approve", { nonce: plan.nonce, digest: plan.digest, token: password, note });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/your note won(&#39;|&#x27;|')t store, so nothing was approved/);
    expect(store.getScope("t-note")?.approvedBy ?? null).toBeNull();
    expect(notesOf("t-note")).toEqual([]);
  }

  // (a) The native post the card makes when a password is needed: password, exact digest and nonce, and the note.
  const approved = await alex.post("/t/t-note/approve", { nonce: plan.nonce, digest: plan.digest, token: password, note: "  Keep the old route working too.  " });
  expect(approved.status).toBe(303);
  expect(approved.headers.get("location")).toBe("/t/t-note");
  expect(store.getScope("t-note")?.approvedBy).toBe("alex");
  expect(notesOf("t-note")).toEqual(["Keep the old route working too."]);

  // (c) One click in place without a note (postInPlace leaves the field out): approved, and nothing extra filed.
  const click = await filed(alex, "t-click");
  const placed = await alex.post("/t/t-click/approve", { nonce: click.nonce, digest: click.digest, return: "next" }, IN_PLACE);
  expect(await placed.json()).toEqual({ outcome: "approved", words: "Approved." });
  expect(store.getScope("t-click")?.approvedBy).toBe("alex");
  expect(notesOf("t-click")).toEqual([]);
});

test("decision card's note, one click: the in-place approve carries it, and the note files inside the approval's own transaction before any claim", async () => {
  const alex = await signIn("alex", password);
  const plan = await filed(alex, "t-onepost");
  const ref = store.refFor("built-in", "t-onepost").id;
  // Seen at the moment the note files: still inside the open transaction, with the yes already written in it.
  const atFiling: { inTransaction: boolean; approvedBy: string | null }[] = [];
  const real = store.fileSteerNote.bind(store);
  vi.spyOn(store, "fileSteerNote").mockImplementation((...args) => {
    atFiling.push({ inTransaction: (store.handle as unknown as { isTransaction: boolean }).isTransaction, approvedBy: store.getScope("t-onepost")?.approvedBy ?? null });
    return real(...args);
  });

  // One request: the exact digest and nonce postInPlace sends, with the note. No steer request follows.
  const placed = await alex.post("/t/t-onepost/approve", { nonce: plan.nonce, digest: plan.digest, return: "next", note: "  Keep the old route working too.  " }, IN_PLACE);
  expect(placed.status).toBe(200);
  expect(await placed.json()).toEqual({ outcome: "approved", words: "Approved." });
  expect(atFiling).toEqual([{ inTransaction: true, approvedBy: "alex" }]);
  expect(store.getScope("t-onepost")?.approvedBy).toBe("alex");
  expect(store.listSteerNotes(ref).map(one => one.note)).toEqual(["Keep the old route working too."]);
  // Waiting for the build that will claim it: nothing has run, and the note is pending for it.
  expect(store.runsFor(ref)).toEqual([]);
  expect(store.pendingSteerCount(ref)).toBe(1);
});

test("decision card's note that can't be saved refuses the approval in plain words: nothing approved, nothing filed, and a retry approves", async () => {
  const alex = await signIn("alex", password);
  const plan = await filed(alex, "t-unsaved");
  const ref = store.refFor("built-in", "t-unsaved").id;
  // A note the route's own pre-check accepts, but the steer door refuses when it files.
  vi.spyOn(store, "fileSteerNote").mockReturnValueOnce({ ok: false, reason: "invalid-note", problem: "that note will not store" });

  const refused = await alex.post("/t/t-unsaved/approve", { nonce: plan.nonce, digest: plan.digest, return: "next", note: "Keep the old route." }, IN_PLACE);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ outcome: "refused", words: "Not approved: your note couldn't be saved (that note will not store). Change or remove the note and approve again." });
  expect(store.getScope("t-unsaved")?.approvedBy ?? null).toBeNull();
  expect(store.listSteerNotes(ref)).toEqual([]);
  expect(store.runsFor(ref)).toEqual([]);

  // The same refusal on the native (password) post: words on the task page, nothing approved.
  const nativePlan = await filed(alex, "t-unsaved-native");
  const finished = vi.spyOn(store, "fileSteerNote").mockReturnValueOnce({ ok: false, reason: "task-finished" });
  const native = await alex.post("/t/t-unsaved-native/approve", { nonce: nativePlan.nonce, digest: nativePlan.digest, token: password, note: "Keep the old route." });
  expect(native.status).toBe(400);
  expect(await native.text()).toMatch(/Not approved: your note couldn(&#39;|&#x27;|')t be saved/);
  expect(store.getScope("t-unsaved-native")?.approvedBy ?? null).toBeNull();

  // Pressed again (the card mints a fresh nonce each press) with the note changed: approved, and the note filed.
  finished.mockRestore();
  const again = await alex.post("/t/t-unsaved/approve", { nonce: nonceOf(await alex.page("t-unsaved")), digest: plan.digest, return: "next", note: "Keep the old route, please." }, IN_PLACE);
  expect(await again.json()).toEqual({ outcome: "approved", words: "Approved." });
  expect(store.getScope("t-unsaved")?.approvedBy).toBe("alex");
  expect(store.listSteerNotes(ref).map(one => one.note)).toEqual(["Keep the old route, please."]);
});

test("decision card's Plan it differently answers the draft it showed: a draft replaced while the card was open, or no digest, sends nothing back; the current draft's digest restarts planning", async () => {
  const alex = await signIn("alex", password);
  const { storeEvidence } = await import("./evidence.js");
  const id = "t-replan-stale";
  store.createTask({ id, title: "Replan against the draft shown" }, new Date());
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, "/repo/main", {}, new Date());
  expect((await alex.post(`/t/${id}/scope`, { acceptance: "c1: works | check", sawDigest: "", goal: "Replan against the draft shown", not: "", touches: "src/a.ts" })).status).toBe(303);
  const draft = (lease: string, doc: string) => {
    const route = store.routeAuthorityFor(ref, "planner");
    if (!route?.ok) throw new Error("plan route");
    const run = store.startRun({ taskRef: ref, leaseId: lease, runner: "w-1", role: "planner", branch: "so/p", worktree: "/tmp/p", route: route.stamp, now: new Date() });
    storeEvidence(store, join(dir, "evidence"), run, "plan", "plan.md", Buffer.from(doc), "planner", new Date());
    store.finishRun(run, { outcome: "built", reason: "plan-drafted", now: new Date() });
    store.setPlanState(ref, "drafted");
  };
  const planDoc = (step: string) => `## Approach\nDo it.\n## Milestones\n- ${step}\n## Dependencies\n- None\n## Risks\n- None\n## Proof\n- c1: works`;
  const cardDigest = async () => {
    const json = await (await fetch(`${base}/t/${id}?decide=1&format=workspace`, { headers: { cookie: alex.cookie, accept: "application/json" } })).json() as { view: { decide: { approve: { fields: Record<string, string> } } | null } };
    return json.view.decide!.approve.fields["digest"]!;
  };
  draft("l-plan-a", planDoc("First version"));
  const shown = await cardDigest();

  // The planner replaces the draft while the card is open: the card's digest no longer matches.
  draft("l-plan-b", planDoc("Second version"));
  const current = await cardDigest();
  expect(current).not.toBe(shown);
  const generation = store.refForId(ref)!.planningGeneration;
  for (const fields of [{ note: "Split it.", digest: shown }, { note: "Split it." }]) {
    const refused = await alex.post(`/t/${id}/plan`, fields);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("This plan changed while the card was open. Nothing was sent back: reopen the card to read the current plan.");
    expect(store.listSteerNotes(ref)).toEqual([]);
    expect(store.refForId(ref)!.plan).toBe("drafted");
    expect(store.refForId(ref)!.planningGeneration).toBe(generation);
  }

  // Reopened, the card's digest is the current draft's: sent back, and planning restarts with the note.
  const sent = await alex.post(`/t/${id}/plan`, { note: "Split it.", digest: current });
  expect(sent.status).toBe(303);
  expect(store.refForId(ref)!.plan).toBe("requested");
  expect(store.refForId(ref)!.planningGeneration).toBe(generation + 1);
  expect(store.listSteerNotes(ref).map(one => one.note)).toEqual(["Split it."]);
});

test("decision card is the default for a waiting plan: /t/<id> carries it, exact approval bindings (digest/nonce), and the next plan waiting (oldest first, wrapping); ?decide=0 and ?edit=plan opt out", async () => {
  const alex = await signIn("alex", password);
  const { storeEvidence } = await import("./evidence.js");
  const drafted = async (id: string, at: Date) => {
    store.createTask({ id, title: id }, at);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, "/repo/main", {}, at);
    expect((await alex.post(`/t/${id}/scope`, { acceptance: "c1: works | check", sawDigest: "", goal: id, not: "", touches: "src/a.ts", planning: "plan-first" })).status).toBe(303);
    const route = store.routeAuthorityFor(ref, "planner");
    if (!route?.ok) throw new Error("plan route");
    const lease = `l-plan-${id}`;
    const run = store.startRun({ taskRef: ref, leaseId: lease, runner: "w-1", role: "planner", branch: "so/p", worktree: "/tmp/p", route: route.stamp, now: at });
    storeEvidence(store, join(dir, "evidence"), run, "plan", "plan.md", Buffer.from("## Approach\nDo it.\n## Milestones\n- Step\n## Dependencies\n- None\n## Risks\n- None\n## Proof\n- c1: works"), "planner", at);
    store.finishRun(run, { outcome: "built", reason: "plan-drafted", now: at });
    store.setPlanState(ref, "drafted");
  };
  await drafted("t-older", new Date("2026-12-01T00:00:00Z"));
  await drafted("t-newer", new Date("2026-12-02T00:00:00Z"));
  type View = { view: { decide?: { decision: { waiting: { index: number; total: number } }; approve: { action: string; fields: Record<string, string> }; next: { href: string; left: number } | null } | null; approve?: { action: string; fields: Record<string, string> } | null } };
  const read = async (query: string) => (await (await fetch(`${base}${query}`, { headers: { cookie: alex.cookie, accept: "application/json" } })).json()) as View;

  const older = await read("/t/t-older?format=workspace");
  expect(older.view.decide?.decision.waiting).toEqual({ index: 1, total: 2 });
  expect(older.view.decide?.next).toEqual({ href: "/t/t-newer?decide=1", left: 1 });
  // Exact approval bindings (digest, nonce, action) survive the default decision card untouched.
  expect(older.view.decide?.approve.action).toBe("/t/t-older/approve");
  expect(older.view.decide?.approve.fields["digest"]).toMatch(/^[0-9a-f]{64}$/);
  expect(older.view.decide?.approve.fields["nonce"]).toBeTruthy();
  expect(older.view.decide?.approve.fields["digest"]).toBe(older.view.approve?.fields["digest"]);
  // The last one waiting wraps to the oldest.
  expect((await read("/t/t-newer?format=workspace")).view.decide?.next).toEqual({ href: "/t/t-older?decide=1", left: 1 });
  // The notification address keeps working.
  expect((await read("/t/t-older?decide=1&format=workspace")).view.decide).not.toBeNull();
  // Opting out shows the approval box instead.
  for (const query of ["/t/t-older?decide=0&format=workspace", "/t/t-older?decide=false&format=workspace", "/t/t-older?edit=plan&format=workspace"]) {
    const out = await read(query);
    expect(out.view.decide ?? null).toBeNull();
    expect(out.view.approve).not.toBeNull();
  }
  // Nothing else waiting: no next.
  expect(store.setTaskState("t-newer", "cancelled", new Date(), {}, "Declined.").ok).toBe(true);
  expect((await read("/t/t-older?format=workspace")).view.decide?.next).toBeNull();
});
