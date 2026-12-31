import { asTokenRequest } from "./remote-run.js";
import { execFileSync } from "node:child_process";
import { upToDateNote } from "./revision-catch-up.js";
import { builderRevisionContext } from "./builder-revision.js";
import { skillsGrant, checkSkillsManifest } from "./skills-manifest.js";
import { fenceFor, runFolders } from "./agent-fence.js";
/**
 * The shared evidence selection every chat surface reads a result's images
 * through: project access and exact task/run/artifact identity, honest
 * report/no-image answers, the unchanged review-snapshot contract beside
 * it, and the send-time proof a channel runs before every upload. Real
 * store, real evidence files, no Telegram: this is the reader, not the wire.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createDecisionServer } from "./serve.js";
import { saveSsoSettings } from "./sso-settings.js";
import { serverRequest } from "../test/server-request.js";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Artifact, type Store } from "./store.js";
import { PASSWORDLESS_ACTION } from "./passwordless.js";
import { endedCheckout } from "../test/ended-checkout.js";
import { answerTo } from "./asked-first.js";
import { revisionApproval } from "./server/send-back-build.js";
import { readdirSync } from "node:fs";
import { vi } from "vitest";
import { freshFacts, spendingOnlyOnSuccess } from "./scope.js";
import { addApprover, approve, approvalProofOf, propose } from "./scope.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { readAcceptanceEvidence } from "./chat-acceptance.js";
import type { CriterionMatrixRow } from "./proof.js";
import { applyChatReview, readChatResult } from "./chat-review.js";
import { requestResultChanges, createResultRevision } from "./result-actions.js";
import { revisionSourceOf } from "./result-review.js";
import { SCREENSHOT_BYTE_CAP } from "./evidence.js";
import { subscriptionCredentialKey } from "./converse.js";
import { executeLeadTool } from "./lead-tools.js";
import { RESULT_IMAGES_PER_TURN_CAP, resultImageCaption, resultImageFileName, resultTaskLabel, safeResultImageCaption, selectResultImages, verifyResultImage } from "./chat-evidence.js";

const T0 = new Date("2026-09-16T09:00:00.000Z");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(90, 3)]);
const TEXT = Buffer.from("not an image at all, whatever the name says", "utf8");

describe("shared result image selection", () => {
  let dir: string;
  let evidenceRoot: string;
  let store: Store;
  let token: string;
  let repos: { a: string; b: string; c: string };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-chat-evidence-")));
    evidenceRoot = join(dir, "evidence");
    repos = { a: join(dir, "alpha-project"), b: join(dir, "beta-project"), c: join(dir, "private-project") };
    for (const path of [evidenceRoot, ...Object.values(repos)]) mkdirSync(path);
    store = openStore(join(dir, "orders.db"));
    for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap");
    token = added.token;
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const who = (admitted: string[]): VerifiedApprover => {
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, admitted);
    if (!verified.ok) throw new Error(verified.reason);
    return verified.who;
  };
  const task = (id: string, repo: string): number => {
    store.createTask({ id, title: `Work ${id}` }, T0);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo);
    propose(store, { taskId: id, goal: `do ${id}`, touches: ["src/"], acceptance: [{ id: "c1", statement: "It holds", how: null, evidence: ["manual-review"] }], now: T0 });
    const scope = store.getScope(id)!;
    const approved = approve(store, id, "alex", T0, scope.digest, token);
    if (!approved.ok) throw new Error(`approval refused: ${approved.reason}`);
    return ref;
  };
  /** One finished builder result of a task; artifacts are the caller's. */
  const finished = (id: string, ref: number, lease: string): number => {
    const route = store.routeAuthorityFor(ref, "builder");
    if (!route?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: lease, runner: "builder-1", branch: `so/${id}`, worktree: `/pool/${id}`, route: route.stamp, now: T0 });
    store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    mkdirSync(join(evidenceRoot, String(run)), { recursive: true });
    store.setTaskState(id, "done", T0);
    return run;
  };
  const artifact = (run: number, kind: Artifact["kind"], name: string, bytes: Buffer, record: Partial<{ truncated: boolean; redacted: boolean; captureStatus: "ok" | "failed"; bytesStored: number; sha256: string; skipFile: boolean }> = {}): number => {
    if (record.skipFile !== true) writeFileSync(join(evidenceRoot, String(run), name), bytes);
    return store.saveArtifact({
      run, kind, key: `${run}/${name}`, bytesOriginal: bytes.length, bytesStored: record.bytesStored ?? bytes.length, truncated: record.truncated ?? false,
      sha256: record.sha256 ?? createHash("sha256").update(bytes).digest("hex"), capture: `${kind} capture (exit 0)`,
      ...(record.redacted === undefined ? {} : { redacted: record.redacted }), ...(record.captureStatus === undefined ? {} : { captureStatus: record.captureStatus }),
    }, T0);
  };
  const diff = (run: number, id: string): number => artifact(run, "terminal-diff", "terminal-diff.patch", Buffer.from(`diff --git a/${id} b/${id}\n+x\n`, "utf8"));

  test("image feedback keeps two targets through saved notes, confirmation and one retried revision", () => {
    const ref = task("alpha", repos.a), run = finished("alpha", ref, "l-alpha");
    diff(run, "alpha");
    const base = "a".repeat(40), head = "b".repeat(40);
    store.stampRun(run, { baseRevision: base });
    store.recordOutcomeFacts(run, { headRevision: head });
    const report = { version: 1, taskId: "alpha", runId: run, provider: "claude", sessionId: null,
      branch: "so/alpha", worktree: repos.a, base, head, outcome: "built", committed: true, decisionsIncorporated: [],
      conclusion: "Kept the existing checkout flow", decisions: ["Reuse the approval action"], assumptions: ["The saved task stays current"],
      notDone: ["No image viewer"], risks: ["Check phone labels"], freshness: { stampedAt: T0.toISOString(), currentAsOf: head } };
    artifact(run, "handoff", "handoff.json", Buffer.from(JSON.stringify(report)));
    const planRoute = store.routeAuthorityFor(ref, "planner");
    if (!planRoute?.ok) throw Error("plan route");
    const planRun = store.startRun({ taskRef: ref, route: planRoute.stamp, role: "planner", leaseId: "plan-alpha", runner: "planner", branch: "so/alpha", worktree: repos.a, now: T0 });
    mkdirSync(join(evidenceRoot, String(planRun)));
    artifact(planRun, "plan", "plan.md", Buffer.from("## Approach\nKeep the saved result identity.\n"));
    store.finishRun(planRun, { outcome: "built", now: T0 });
    const first = artifact(run, "screenshot", "one.png", PNG), second = artifact(run, "screenshot", "two.jpg", JPEG);
    const target = (id: number) => ({ run, artifact: id, sha256: store.getArtifact(id)!.sha256 });
    const read = readChatResult(store, who([repos.a]), evidenceRoot, "alpha", run);
    if (!read.ok) throw Error(read.message);
    expect(applyChatReview(store, who([repos.a]), evidenceRoot, { snapshot: read.snapshot, operation: "note", note: "Give the desktop heading more space.", path: null, line: null, notes: [], image: target(first) }, T0, false, "lead").ok).toBe(true);
    const snapshot = readChatResult(store, who([repos.a]), evidenceRoot, "alpha", run);
    if (!snapshot.ok) throw Error(snapshot.message);
    expect(snapshot.snapshot.notes[0]?.image).toEqual(target(first));
    const input = { run, batch: String(snapshot.snapshot.notes[0]!.id), source: snapshot.snapshot.source, actor: "alex", repos: [repos.a], note: "Keep the phone button on one line.", path: "", line: "", request: "a".repeat(32), image: target(second), origin: "person" as const };
    const revised = requestResultChanges(store, evidenceRoot, input, T0);
    expect(revised.ok).toBe(true);
    expect(requestResultChanges(store, evidenceRoot, input, T0)).toEqual(revised);
    expect(requestResultChanges(store, evidenceRoot, { ...input, note: "Different text" }, T0)).toMatchObject({ ok: false, status: 409 });
    expect(requestResultChanges(store, evidenceRoot, { ...input, image: target(first) }, T0)).toMatchObject({ ok: false, status: 409 });
    expect(store.revisionsFromRun(run)).toHaveLength(1);
    // Results routing: the revision says who it came from, once; the replay above didn't add or change it.
    expect(store.handle.prepare("SELECT revision_origin FROM task_ref WHERE external_id = ?").get(revised.ok ? revised.id : "")?.["revision_origin"]).toBe("person");
    if (!revised.ok) throw Error(revised.message);
    const source = store.revisionSourceOf(store.lookupRef(revised.id)!.id)!;
    const brief = JSON.parse(readFileSync(join(evidenceRoot, source.briefArtifact.key), "utf8"));
    expect(brief.comments.map((one: { image: unknown }) => one.image)).toEqual([target(first), target(second)]);
    const context = builderRevisionContext(store, evidenceRoot, store.lookupRef(revised.id)!.id, 999, true);
    expect(context.text).toContain(`| "familyBase": "${base}"`);
    for (const word of [...report.decisions, ...report.assumptions, ...report.notDone, ...report.risks, "## Approach"]) expect(context.text).toContain(word);
    expect(context.text).toContain("| Keep the saved result identity.");
    const withoutPlan = builderRevisionContext(store, evidenceRoot, store.lookupRef(revised.id)!.id, 998, false);
    expect(withoutPlan.text).not.toContain("## Approach");
    if (withoutPlan.attachments !== null) rmSync(withoutPlan.attachments.directory, { recursive: true, force: true });
    const files = context.attachments!.files;
    expect(files.map(one => readFileSync(one.path))).toEqual([PNG, JPEG]);
    expect(files.every(one => !one.path.startsWith(evidenceRoot + "/") && (lstatSync(one.path).mode & 0o222) === 0)).toBe(true);
    expect(checkSkillsManifest(context.attachments!).ok).toBe(true);
    const grants = skillsGrant({ root: evidenceRoot, manifest: null, attachments: context.attachments });
    const launch = fenceFor("build", { databaseFile: store.databaseFile(), evidenceRoot, worktree: null, boundary: null,
      binding: null, runFolders: runFolders(null), poolRoots: [], extra: grants.deny, exactFiles: grants.files, exactDigests: grants.digests, exactFolders: grants.folders });
    expect(launch.fenceGrants.exactFiles).toEqual(files.map(one => one.path));
    expect(launch.fenceGrants.readOnly).toEqual(expect.arrayContaining(files.map(one => one.path)));
    expect(launch.fenceGrants.readable).not.toContain(context.attachments!.directory);
    chmodSync(files[0]!.path, 0o600);
    writeFileSync(files[0]!.path, JPEG);
    expect(checkSkillsManifest(context.attachments!).ok).toBe(false);
    expect(() => skillsGrant({ root: evidenceRoot, manifest: null, attachments: context.attachments })).toThrow("Feedback attachments changed");
    expect(() => fenceFor("build", { databaseFile: store.databaseFile(), evidenceRoot, worktree: null, boundary: null,
      binding: null, runFolders: runFolders(null), poolRoots: [], extra: grants.deny, exactFiles: grants.files, exactDigests: grants.digests, exactFolders: grants.folders })).toThrow("changed");
    // The plane may clean up its private attachment folders; the agent's exact file grants never write them.
    rmSync(context.attachments!.directory, { recursive: true, force: true });
  });

  test("the web comment form sends back and builds once through a provider re-check", async () => {
    const id = "revise-web", run = finished(id, task(id, repos.a), id);
    diff(run, id);
    endedCheckout(store, run, evidenceRoot);
    const issuer = "https://accounts.example.com", host = "127.0.0.1:7601", origin = "http://" + host;
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    let nonce = "";
    const provider: typeof fetch = async url => {
      if (String(url) === issuer + "/.well-known/openid-configuration") return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys" });
      if (String(url) === issuer + "/keys") return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "id", use: "sig" }] });
      if (String(url) !== issuer + "/token") throw Error("unknown provider request");
      const now = T0.getTime() / 1000;
      const data = [{ alg: "RS256", kid: "id" }, { iss: issuer, sub: "alex", aud: "console", email: "alex@example.com", groups: ["people"], nonce, iat: now, exp: now + 600, auth_time: now }]
        .map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
      return Response.json({ id_token: data + "." + sign("sha256", Buffer.from(data), keys.privateKey).toString("base64url") });
    };
    expect(saveSsoSettings(dir, { issuer, clientId: "console", clientSecret: "fixture", label: "Accounts", scopes: "openid email groups", groupsClaim: "groups", passwords: "everyone",
      rules: [{ group: "people", role: "operator", projects: ["all"] }] }, null).ok).toBe(true);
    expect(store.linkSsoIdentity("alex", { issuer, subject: "alex", email: "alex@example.com", label: "Accounts" }, T0).ok).toBe(true);
    vi.setSystemTime(T0);
    const server = createDecisionServer({ store, evidenceRoot, configDir: dir, repos: [repos.a], allowedHosts: [host], clock: () => T0, ssoFetch: provider });
    try {
      const cookieOf = (res: { headers: Headers }, name: string) => res.headers.getSetCookie().map(line => line.split(";")[0]!).find(one => one.startsWith(name + "=") && one.length > name.length + 1)!;
      const login = await serverRequest(server, "/login", { host, origin, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name: "alex", token }).toString() });
      const cookie = cookieOf(login, "standing-orders_session");
      const start = await serverRequest(server, "/login/sso?reauth=1&return=/settings/tools", { host, cookie });
      const visit = new URL(start.headers.get("location")!);
      nonce = visit.searchParams.get("nonce")!;
      const back = await serverRequest(server, "/login/sso/callback?code=fixture&state=" + visit.searchParams.get("state"), { host, cookie: cookieOf(start, "so-sign-in") });
      const finish = /content="0;url=([^"]+)"/.exec(back.body)![1]!;
      expect((await serverRequest(server, finish, { host, cookie: cookieOf(back, "so-sign-in") + "; " + cookie })).status).toBe(303);
      const page = await serverRequest(server, "/t/" + id, { host, cookie });
      const csrf = /name="csrf" value="([a-z0-9]+)"/.exec(page.body)![1]!;
      const body = new URLSearchParams({ csrf, intent: "revise", approve: "1", source: revisionSourceOf(store.getScope(id)!.digest), batch: "", note: "Make it fit.", request: "c".repeat(32) }).toString();
      const post = () => serverRequest(server, "/r/" + run + "/comment", { host, cookie, origin, "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body, remoteAddress: "192.0.2.2" });
      expect((await post()).status).toBe(303);
      const child = store.allDiffComments(run)[0]!.consumedBy!;
      const scope = store.getScope(child)!;
      expect(scope.approvedDigest).toBe(scope.digest);
      expect(approvalProofOf(store, child, "alex", scope.digest)?.method).toBe("sso-now");
      expect((await post()).status).toBe(303);
      expect(store.allDiffComments(run)).toHaveLength(1);
      expect(readdirSync(join(evidenceRoot, String(run))).filter(name => name.startsWith("revision-brief-"))).toHaveLength(1);
    } finally { server.close(); vi.useRealTimers(); }
  });

  test("web Send back and build spends one sign-in and keeps one approved brief after replay", () => {
    const ref = task("web-revise", repos.a), run = finished("web-revise", ref, "web-revise");
    diff(run, "web-revise");
    const read = readChatResult(store, who([repos.a]), evidenceRoot, "web-revise", run);
    if (!read.ok) throw Error(read.message);
    endedCheckout(store, run, evidenceRoot);
    let spent = 0;
    const facts = { actor: "alex", local: false, allowlisted: true, live: () => true, passwordAt: () => null,
      ssoReauthAt: () => null, ssoNow: () => spent ? null : T0.getTime(), floor: () => 0, stamp: () => {},
      consumeSsoNow: () => { spent++; return () => { spent--; }; } };
    vi.setSystemTime(T0);
    try {
      const revise = () => freshFacts.run(facts, () => spendingOnlyOnSuccess(() => requestResultChanges(store, evidenceRoot, {
        run, batch: "", source: read.snapshot.source, actor: "alex", repos: [repos.a], origin: "person", words: "own",
        note: "Fix the button.", typedWords: "Fix the button.", path: "", line: "", request: "b".repeat(32),
        currentResult: () => store.stopQuiescenceProblem(run),
        approveNow: child => {
          const yes = revisionApproval(store, "alex", T0)?.(child) ?? false;
          answerTo(() => ["after approval"], () => true);
          return yes;
        },
      }, T0), revised => !revised.ok));
      const result = revise();
      if (!result.ok) throw Error(result.message);
      expect(revise()).toEqual(result);
      const scope = store.getScope(result.id)!;
      expect(scope.approvedDigest).toBe(scope.digest);
      expect(spent).toBe(1);
      expect(readdirSync(join(evidenceRoot, String(run))).filter(name => name.startsWith("revision-brief-"))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  test.each(["unchanged", "a-program's-note", "changed-terms", "planned", "planned-behind", "planned-behind-and-more"])("a solo chat revision freezes immediate approval and replans when needed (%s)", condition => {
    store.recordAction({ at: T0.toISOString(), actor: "alex", repo: null, taskId: null, runId: null, action: PASSWORDLESS_ACTION, outcome: "on", source: "access" });
    const ref = task("chat-revision", repos.a), run = finished("chat-revision", ref, "chat-revision");
    diff(run, "chat-revision");
    // Written with a token, whoever's: the person reads the revision it goes into before it builds.
    const theirs = condition !== "a-program's-note" ? [] : [asTokenRequest(() => store.addDiffComment({ artifactId: store.artifactsFor(run).find(one => one.kind === "terminal-diff")!.id, runId: run, path: null, line: null, note: "Change everything.", author: "alex", words: "own" }, T0))!];
    const me = who([repos.a]);
    const read = readChatResult(store, me, evidenceRoot, "chat-revision", run);
    if (!read.ok) throw Error(read.message);
    let payload: Record<string, unknown> = {};
    const ctx = { store, who: me, now: T0, evidenceRoot, step: 2, readDecisions: new Map<number, number>(),
      readResults: new Map([[run, { step: 1, snapshot: read.snapshot }]]),
      draft: (_kind: unknown, value: Record<string, unknown>) => { payload = value; return 1; } };
    // The lead drafts outside a browser request; it cannot spend a session's proof.
    expect(freshFacts.run(null, () => executeLeadTool(ctx, "propose_review", { run, operation: "revise", note: "Keep the phone button on one line." })).ok).toBe(true);
    expect(payload["approveNow"]).toBe(true);
    expect(executeLeadTool({ ...ctx, channel: "telegram" }, "propose_review", { run, operation: "revise", note: "Keep the phone button on one line." }).ok).toBe(true);
    expect(payload["approveNow"]).toBe(false);
    expect(executeLeadTool(ctx, "propose_review", { run, operation: "revise", note: "Keep the phone button on one line.", build_now: false }).ok).toBe(true);
    expect(payload["approveNow"]).toBe(false);
    const request = { snapshot: read.snapshot, operation: "revise" as const, note: "Keep the phone button on one line.", path: null, line: null, notes: theirs, approveNow: true };
    const facts = { actor: "alex", local: true, allowlisted: true, live: () => true, passwordAt: () => null,
      ssoReauthAt: () => null, ssoNow: () => null, floor: () => 0, stamp: () => {}, consumeSsoNow: () => () => {} };
    if (condition === "changed-terms") {
      if (process.platform === "win32") store.setProjectWrites(repos.a, "anywhere", "alex", T0);
      else expect(store.setProjectCheckAccess(repos.a, "sign-ins", "alex", T0, { may: "widen" })?.after).toBe("sign-ins");
    }
    if (condition.startsWith("planned")) {
      const route = store.routeAuthorityFor(ref, "planner");
      if (!route?.ok) throw Error("plan route");
      const planRun = store.startRun({ taskRef: ref, route: route.stamp, role: "planner", leaseId: "revision-plan", runner: "planner", branch: "so/chat-revision", worktree: repos.a, now: T0 });
      mkdirSync(join(evidenceRoot, String(planRun)));
      artifact(planRun, "plan", "plan.md", Buffer.from("## Approach\nKeep the current behaviour.\n"));
      store.finishRun(planRun, { outcome: "built", now: T0 });
      // Only brought up to date with main: the approved plan stands. Anything more is compared with it by a planner.
      request.note = condition === "planned-behind" ? upToDateNote("main")
        : `${condition === "planned" ? "" : `${upToDateNote("main")}\n\n`}Also add multiply(a, b), with its own test.`;
    }
    if (condition.startsWith("planned-behind")) execFileSync("git", ["init", "-q", "-b", "main", repos.a]);
    const result = freshFacts.run(facts, () => applyChatReview(store, me, evidenceRoot, request, T0, false, "person"));
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.message);
    const scope = store.getScope(result.taskId)!;
    expect(scope.approvedDigest === scope.digest).toBe(["unchanged", "planned-behind"].includes(condition));
    expect(store.lookupRef(result.taskId)?.plan === "requested").toBe(!["unchanged", "planned-behind"].includes(condition));
    if (condition === "planned-behind") {
      // The update has no plan of its own, but its terms are the plan's: asking it for more is still planned first.
      const updated = finished(result.taskId, store.lookupRef(result.taskId)!.id, "chat-revision-2");
      diff(updated, result.taskId);
      const next = readChatResult(store, me, evidenceRoot, result.taskId, updated);
      if (!next.ok) throw Error(next.message);
      // Not asked to build at once, an update is still refused for a result that has moved on.
      const send = (note: string) => requestResultChanges(store, evidenceRoot, { run: updated, batch: "", source: next.snapshot.source, actor: "alex", repos: [repos.a], origin: "person", note, path: "", line: "",
        request: "f".repeat(32), currentResult: () => "A newer build came in." }, T0);
      expect(send(upToDateNote("main"))).toEqual({ ok: false, status: 409, message: "A newer build came in." });
      expect(store.revisionsFromRun(updated)).toEqual([]);
      const more = freshFacts.run(facts, () => applyChatReview(store, me, evidenceRoot, { ...request, snapshot: next.snapshot, note: "Also add multiply(a, b)." }, T0, false, "person"));
      if (!more.ok) throw Error(more.message);
      expect(store.getScope(more.taskId)!.approvedDigest).toBeNull();
      expect(store.lookupRef(more.taskId)?.plan).toBe("requested");
    }
  });

  test.each(["wrong-run", "digest", "private", "deleted", "stale", "changed-after-proposal"])("image feedback refuses %s without saving or consuming notes", cause => {
    const ref = task("alpha", repos.a), run = finished("alpha", ref, "l-alpha");
    diff(run, "alpha");
    const shot = artifact(run, "screenshot", "one.png", PNG);
    const image = { run, artifact: shot, sha256: store.getArtifact(shot)!.sha256 };
    const read = readChatResult(store, who([repos.a]), evidenceRoot, "alpha", run);
    if (!read.ok) throw Error(read.message);
    if (cause === "wrong-run") image.run++;
    if (cause === "digest") image.sha256 = "0".repeat(64);
    if (cause === "private") { const privateRun = finished("private", task("private", repos.c), "private"); image.artifact = artifact(privateRun, "screenshot", "private.png", PNG); }
    if (cause === "deleted") unlinkSync(join(evidenceRoot, `${run}/one.png`));
    if (cause === "stale") finished("alpha", ref, "newer");
    if (cause === "changed-after-proposal") writeFileSync(join(evidenceRoot, `${run}/one.png`), JPEG);
    const result = applyChatReview(store, who([repos.a]), evidenceRoot, { snapshot: read.snapshot, operation: "revise", note: "Keep this feedback.", path: null, line: null, notes: [], image }, T0, false, "lead");
    expect(result.ok).toBe(false);
    expect(requestResultChanges(store, evidenceRoot, { run, batch: "", source: read.snapshot.source, actor: "alex", repos: [repos.a], note: "Keep this feedback.", path: "", line: "", request: "b".repeat(32), image, origin: "person" }, T0)).toMatchObject({ ok: false, status: 409 });
    expect(store.allDiffComments(run)).toEqual([]);
    expect(store.revisionsFromRun(run)).toEqual([]);
  });

  test("acceptance evidence distinguishes human sign-off from missing files, preserves acceptance, pages criteria and never crosses result or project identity", () => {
    const ref = task("alpha", repos.a);
    const run = finished("alpha", ref, "l-alpha");
    diff(run, "alpha");
    const reason = (id: string) => `criterion "${id}" requires manual-review evidence — an operator must accept it before this can verify`;
    const rows: CriterionMatrixRow[] = Array.from({ length: 4 }, (_, index) => ({
      id: `c${index + 1}`, statement: `Inspect the layout ${index + 1}`, requiredEvidence: ["manual-review"],
      state: "manual-review", detail: [reason(`c${index + 1}`)], answered: [{ kind: "manual-review", ref: "Inspected the saved screenshots" }],
      review: { judgement: "upholds", note: "The saved capture shows the expected layout", author: "reviewer:claude" },
    }));
    const proof = { version: 1, criteria: rows.map(row => ({ id: row.id, statement: row.statement, verdict: "met", how: "Inspected the captures", evidence: row.answered })), checks: [], changed: ["alpha"], screenshots: [], caveats: ["Physical Telegram rendering was not tested."] };
    artifact(run, "proof", "proof.json", Buffer.from(JSON.stringify(proof)));
    store.saveProofVerdict(run, "short", rows.map(row => reason(row.id)), T0, rows);
    const me = who([repos.a]);
    const ctx = { store, who: me, now: T0, evidenceRoot, step: 1, readDecisions: new Map<number, number>(), draft: () => null };
    expect(executeLeadTool(ctx, "get_acceptance_evidence", { task: "alpha", run })).toMatchObject({ ok: true, body: {
      status: "You check the remaining requirements", accepted: false, run, criteriaTotal: 4, nextCriterionOffset: 3, problems: [],
      criteria: [{ id: "c1", state: "You check", reviewer: { judgement: "upholds" } }, { id: "c2" }, { id: "c3" }],
      caveats: ["Physical Telegram rendering was not tested."],
    } });
    expect(readAcceptanceEvidence(store, me, evidenceRoot, "alpha", run, 3)).toMatchObject({ ok: true, body: { criteria: [{ id: "c4" }], nextCriterionOffset: null } });
    expect(readAcceptanceEvidence(store, me, evidenceRoot, "alpha", run, 4).ok).toBe(false);
    expect(readAcceptanceEvidence(store, who([repos.b]), evidenceRoot, "alpha", run).ok).toBe(false);
    const foreign = finished("beta", task("beta", repos.b), "l-beta");
    expect(readAcceptanceEvidence(store, who([repos.a, repos.b]), evidenceRoot, "alpha", foreign).ok).toBe(false);
    expect(executeLeadTool(ctx, "recap", {})).toMatchObject({ ok: true, body: { repos: [{ needsVerification: 1 }] } });
    store.acceptProof(run, "alex", "Inspected both viewports; physical device gap acknowledged.", T0);
    expect(readAcceptanceEvidence(store, me, evidenceRoot, "alpha", run)).toMatchObject({ ok: true, body: { status: "Accepted by a person", recordedVerdict: "short", accepted: true } });
    expect(executeLeadTool(ctx, "recap", {})).toMatchObject({ ok: true, body: { repos: [{ needsVerification: 0 }] } });
    writeFileSync(join(evidenceRoot, String(run), "proof.json"), "changed");
    expect(readAcceptanceEvidence(store, me, evidenceRoot, "alpha", run)).toMatchObject({ ok: true, body: { accepted: true, problems: expect.arrayContaining([expect.stringContaining("proof")]), caveats: [] } });
    expect(store.proofVerdictFor(run)?.verdict).toBe("short");
  });

  test("acceptance controls require the exact task's finished run and only draft navigation", () => {
    const run = finished("alpha", task("alpha", repos.a), "l-alpha");
    const other = finished("beta", task("beta", repos.b), "l-beta");
    const drafts: unknown[] = [];
    const ctx = { store, who: who([repos.a, repos.b]), now: T0, evidenceRoot, step: 1, readDecisions: new Map<number, number>(), draft: (kind: string, payload: unknown) => { drafts.push({ kind, payload }); return 1; } };
    expect(executeLeadTool(ctx, "show_control", { control: "acceptance", task: "alpha" }).ok).toBe(false);
    expect(executeLeadTool(ctx, "show_control", { control: "acceptance", task: "alpha", run: other }).ok).toBe(false);
    expect(executeLeadTool(ctx, "show_control", { control: "acceptance", task: "alpha", run }).ok).toBe(true);
    expect(drafts).toEqual([{ kind: "control", payload: { control: "acceptance", task: "alpha", taskTitle: "Work alpha", run } }]);
    expect(store.proofAcceptance(run)).toBeNull();
  });

  test("selects the verified images of the exact result across both admitted projects, never the excluded one, and never another task's artifact", () => {
    const alpha = task("alpha", repos.a);
    const alphaRun = finished("alpha", alpha, "l-alpha");
    diff(alphaRun, "alpha");
    const first = artifact(alphaRun, "screenshot", "screenshot-home.png", PNG);
    const second = artifact(alphaRun, "screenshot", "screenshot-form.jpg", JPEG);
    const beta = task("beta", repos.b);
    const betaRun = finished("beta", beta, "l-beta");
    const betaShot = artifact(betaRun, "screenshot", "screenshot-b.png", PNG);
    const gamma = task("gamma", repos.c);
    const gammaRun = finished("gamma", gamma, "l-gamma");
    const gammaShot = artifact(gammaRun, "screenshot", "screenshot-c.png", PNG);
    const me = who([repos.a, repos.b]);

    const selected = selectResultImages(store, me, evidenceRoot, "alpha");
    expect(selected).toMatchObject({ ok: true, selection: { task: "alpha", root: "alpha", currentExecution: "alpha", run: alphaRun, role: "builder", title: "Work alpha", report: false, unavailable: [] } });
    if (!selected.ok) throw new Error(selected.message);
    expect(selected.selection.images).toEqual([
      { artifact: first, sha256: createHash("sha256").update(PNG).digest("hex"), format: "png", bytes: PNG.length, ordinal: 1, total: 2, caption: `alpha · result #${alphaRun} · screenshot 1 of 2`, fileName: `alpha-result-${alphaRun}-${first}.png` },
      { artifact: second, sha256: createHash("sha256").update(JPEG).digest("hex"), format: "jpeg", bytes: JPEG.length, ordinal: 2, total: 2, caption: `alpha · result #${alphaRun} · screenshot 2 of 2`, fileName: `alpha-result-${alphaRun}-${second}.jpg` },
    ]);
    expect(selectResultImages(store, me, evidenceRoot, "beta", betaRun)).toMatchObject({ ok: true, selection: { run: betaRun, images: [expect.objectContaining({ artifact: betaShot, total: 1 })] } });
    // The excluded project: not readable, not named, not even by its exact run.
    expect(selectResultImages(store, me, evidenceRoot, "gamma")).toEqual({ ok: false, message: "That task is not in your projects." });
    expect(selectResultImages(store, me, evidenceRoot, "gamma", gammaRun)).toEqual({ ok: false, message: "That task is not in your projects." });
    // A run of another task, or a fabricated one, never selects that task's images under this task's name.
    expect(selectResultImages(store, me, evidenceRoot, "alpha", gammaRun)).toEqual({ ok: false, message: "There is no finished result for that version yet." });
    expect(selectResultImages(store, me, evidenceRoot, "alpha", 9_999)).toEqual({ ok: false, message: "There is no finished result for that version yet." });
    expect(selectResultImages(store, who([repos.b]), evidenceRoot, "alpha", alphaRun)).toEqual({ ok: false, message: "That task is not in your projects." });
    expect(selectResultImages(store, me, undefined, "alpha", alphaRun)).toEqual({ ok: false, message: "Saved images cannot be read from here." });
    // The send-time proof: the exact bytes come back for the right identity; a swapped artifact id, hash, or project is a refusal, never another image.
    const proven = verifyResultImage(store, evidenceRoot, [repos.a, repos.b], { taskId: "alpha", run: alphaRun, artifact: first, sha256: selected.selection.images[0]!.sha256 });
    expect(proven).toMatchObject({ ok: true, format: "png" });
    if (!proven.ok) throw new Error(proven.problem);
    expect(proven.bytes.equals(PNG)).toBe(true);
    expect(verifyResultImage(store, evidenceRoot, [repos.a, repos.b], { taskId: "alpha", run: alphaRun, artifact: gammaShot, sha256: createHash("sha256").update(PNG).digest("hex") })).toEqual({ ok: false, problem: "the saved file's record changed" });
    expect(verifyResultImage(store, evidenceRoot, [repos.a, repos.b], { taskId: "alpha", run: alphaRun, artifact: first, sha256: "0".repeat(64) })).toEqual({ ok: false, problem: "the saved file's record changed" });
    expect(verifyResultImage(store, evidenceRoot, [repos.a, repos.b], { taskId: "alpha", run: gammaRun, artifact: gammaShot, sha256: createHash("sha256").update(PNG).digest("hex") })).toEqual({ ok: false, problem: "the result is no longer recorded" });
    expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "alpha", run: alphaRun, artifact: first, sha256: selected.selection.images[0]!.sha256 })).toEqual({ ok: false, problem: "the result is outside your connected projects now" });
    expect(verifyResultImage(store, evidenceRoot, [repos.a, repos.b], { taskId: "gamma", run: gammaRun, artifact: gammaShot, sha256: createHash("sha256").update(PNG).digest("hex") })).toEqual({ ok: false, problem: "the result is outside your connected projects now" });
  });

  test("an older result stays exact by run; without a run a newer revision is said, never switched to", () => {
    const alpha = task("alpha", repos.a);
    const older = finished("alpha", alpha, "l-1");
    diff(older, "alpha");
    const olderShot = artifact(older, "screenshot", "screenshot-old.png", PNG);
    const newer = finished("alpha", alpha, "l-2");
    const newerDiff = diff(newer, "alpha");
    const newerShot = artifact(newer, "screenshot", "screenshot-new.jpg", JPEG);
    const me = who([repos.a]);
    expect(selectResultImages(store, me, evidenceRoot, "alpha")).toMatchObject({ ok: true, selection: { run: newer, images: [expect.objectContaining({ artifact: newerShot, format: "jpeg" })] } });
    expect(selectResultImages(store, me, evidenceRoot, "alpha", older)).toMatchObject({ ok: true, selection: { run: older, currentExecution: "alpha", images: [expect.objectContaining({ artifact: olderShot, caption: `alpha · result #${older} · screenshot 1 of 1` })] } });
    // A revision of the same task, through the shared result service the console and chat both call.
    const note = store.addDiffComment({ artifactId: newerDiff, runId: newer, path: null, line: null, note: "Tighten the spacing.", author: "alex" }, T0);
    const revision = createResultRevision(store, evidenceRoot, { run: newer, batch: String(note), source: revisionSourceOf(store.getScope("alpha")!.digest), actor: "alex", repos: [repos.a], origin: "person" }, T0);
    if (!revision.ok) throw new Error(revision.message);
    const child = revision.id;
    expect(store.taskFamilyOf("alpha", [repos.a], false)?.versions.map(one => one.id)).toEqual(["alpha", child]);
    expect(selectResultImages(store, me, evidenceRoot, "alpha")).toEqual({ ok: false, message: "A newer revision of this task is current. Say which result you mean before images are selected: this version or the newer one." });
    const exact = selectResultImages(store, me, evidenceRoot, "alpha", older);
    expect(exact).toMatchObject({ ok: true, selection: { task: "alpha", root: "alpha", currentExecution: child, run: older, images: [expect.objectContaining({ artifact: olderShot, caption: `alpha · result #${older} · screenshot 1 of 1 · older version` })] } });
    expect(resultImageCaption("alpha", older, 1, 1, false)).toBe(`alpha · result #${older} · screenshot 1 of 1 · older version`);
    expect(selectResultImages(store, me, evidenceRoot, child)).toEqual({ ok: false, message: "There is no finished result for that version yet." });
  });

  test("a report or no-image result is answered honestly, and the review snapshot keeps requiring its terminal diff", () => {
    const delta = task("delta", repos.a);
    const deltaRun = finished("delta", delta, "l-delta");
    artifact(deltaRun, "report", "report.json", Buffer.from(JSON.stringify({ title: "Findings", summary: "Nothing to change.", followUps: [] }), "utf8"));
    const epsilon = task("epsilon", repos.a);
    const epsilonRun = finished("epsilon", epsilon, "l-epsilon");
    diff(epsilonRun, "epsilon");
    const me = who([repos.a]);
    expect(selectResultImages(store, me, evidenceRoot, "delta")).toMatchObject({ ok: true, selection: { run: deltaRun, images: [], unavailable: [], report: true } });
    expect(selectResultImages(store, me, evidenceRoot, "epsilon")).toMatchObject({ ok: true, selection: { run: epsilonRun, images: [], unavailable: [], report: false } });
    // Unchanged: feedback and revisions still need the sealed terminal diff; images never loosen that.
    expect(readChatResult(store, me, evidenceRoot, "delta", deltaRun)).toEqual({ ok: false, message: "The saved changes are unavailable. Feedback has not been added." });
    expect(readChatResult(store, me, evidenceRoot, "epsilon", epsilonRun)).toMatchObject({ ok: true, snapshot: { run: epsilonRun, execution: "epsilon" } });
  });

  test("failed, shortened, redacted, oversized, wrong-kind, tampered and missing records are named in plain words and never selected or verified", () => {
    const beta = task("beta", repos.b);
    const run = finished("beta", beta, "l-beta");
    const good = artifact(run, "screenshot", "good.png", PNG);
    const failed = artifact(run, "screenshot", "failed.png", PNG, { captureStatus: "failed" });
    const shortened = artifact(run, "screenshot", "shortened.png", PNG, { truncated: true });
    const redacted = artifact(run, "screenshot", "redacted.png", PNG, { redacted: true });
    const oversized = artifact(run, "screenshot", "oversized.png", PNG, { bytesStored: SCREENSHOT_BYTE_CAP + 1 });
    const wrongKind = artifact(run, "screenshot", "wrong.png", TEXT);
    const tampered = artifact(run, "screenshot", "tampered.png", PNG);
    writeFileSync(join(evidenceRoot, String(run), "tampered.png"), Buffer.concat([PNG.subarray(0, PNG.length - 1), Buffer.from([9])]));
    const missing = artifact(run, "screenshot", "missing.png", PNG, { skipFile: true });
    const notShot = artifact(run, "check-log", "check.log", Buffer.from("ok\n", "utf8"));
    const me = who([repos.b]);
    const selected = selectResultImages(store, me, evidenceRoot, "beta", run);
    if (!selected.ok) throw new Error(selected.message);
    expect(selected.selection.images.map(one => one.artifact)).toEqual([good]);
    expect(selected.selection.unavailable).toEqual([
      { artifact: failed, problem: "the capture failed" },
      { artifact: shortened, problem: "the saved file was shortened" },
      { artifact: redacted, problem: "sensitive text was hidden from the saved file" },
      { artifact: oversized, problem: "the saved file is too large to send" },
      { artifact: wrongKind, problem: "the saved file is not a PNG or JPEG" },
      { artifact: tampered, problem: "the saved file is missing or changed" },
      { artifact: missing, problem: "the saved file is missing or changed" },
    ]);
    for (const one of selected.selection.unavailable) expect(one.problem).not.toMatch(/\/|evidence|sha|[0-9a-f]{32}/);
    const sha = createHash("sha256").update(PNG).digest("hex");
    for (const [id, problem] of [[failed, "the capture failed"], [shortened, "the saved file was shortened"], [redacted, "sensitive text was hidden from the saved file"], [tampered, "the saved file is missing or changed"], [missing, "the saved file is missing or changed"]] as const) {
      expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "beta", run, artifact: id, sha256: sha })).toEqual({ ok: false, problem });
    }
    expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "beta", run, artifact: wrongKind, sha256: createHash("sha256").update(TEXT).digest("hex") })).toEqual({ ok: false, problem: "the saved file is not a PNG or JPEG" });
    expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "beta", run, artifact: notShot, sha256: createHash("sha256").update(Buffer.from("ok\n", "utf8")).digest("hex") })).toEqual({ ok: false, problem: "the saved file's record changed" });
    // The good one verifies now — and is refused the moment its bytes change or vanish, on the very next read.
    expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "beta", run, artifact: good, sha256: sha })).toMatchObject({ ok: true });
    unlinkSync(join(evidenceRoot, String(run), "good.png"));
    expect(verifyResultImage(store, evidenceRoot, [repos.b], { taskId: "beta", run, artifact: good, sha256: sha })).toEqual({ ok: false, problem: "the saved file is missing or changed" });
  });

  test("the get_result_images tool records the selection under the running turn, bounded and deduplicated, deleted with a failed turn, and says how this surface delivers", () => {
    const alpha = task("alpha", repos.a);
    const run = finished("alpha", alpha, "l-alpha");
    diff(run, "alpha");
    const shots = Array.from({ length: RESULT_IMAGES_PER_TURN_CAP + 1 }, (_, index) => artifact(run, "screenshot", `screenshot-${index}.png`, Buffer.concat([PNG, Buffer.from([index])])));
    artifact(run, "screenshot", "broken.png", PNG, { captureStatus: "failed" });
    const me = who([repos.a]);
    const credentialKey = subscriptionCredentialKey("claude-subscription");
    const session = store.mintLeadSession({ approver: "alex", approverGeneration: me.generation, credentialKey, ceilingMicrousd: 0, ceilingDigest: me.ceilingDigest, termsDigest: "t".repeat(64) }, T0);
    const thread = store.openLeadThread("alex", me.ceilingDigest, T0).thread;
    const opened = store.openLeadTurn({ approver: "alex", session, thread: thread.id, credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000 }, T0);
    if (!opened.ok) throw new Error(opened.reason);
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");
    const selectEvidence = (rows: Parameters<Store["recordLeadTurnEvidence"]>[1]) => {
      store.recordLeadTurnEvidence(opened.id, rows, RESULT_IMAGES_PER_TURN_CAP, T0);
      return store.getLeadTurn(opened.id)?.state === "running" ? store.listLeadTurnEvidence(opened.id).map(one => one.artifact) : [];
    };
    const base = { store, who: me, now: T0, evidenceRoot, step: 1, readDecisions: new Map<number, number>(), draft: () => null };

    const phone = executeLeadTool({ ...base, selectEvidence, mediaDelivery: "documents" }, "get_result_images", { task: "alpha", run });
    expect(phone).toMatchObject({ ok: true, body: {
      task: "alpha", label: "alpha", root: "alpha", currentExecution: "alpha", isCurrent: true, run, title: "Work alpha", report: false,
      imageCount: RESULT_IMAGES_PER_TURN_CAP + 1, selected: shots.slice(0, RESULT_IMAGES_PER_TURN_CAP), selectedCount: RESULT_IMAGES_PER_TURN_CAP, sendCount: RESULT_IMAGES_PER_TURN_CAP, nextImageOffset: RESULT_IMAGES_PER_TURN_CAP,
      unavailable: [{ problem: "the capture failed" }],
      delivery: `${RESULT_IMAGES_PER_TURN_CAP} of ${RESULT_IMAGES_PER_TURN_CAP + 1} image file(s) (screenshots 1–${RESULT_IMAGES_PER_TURN_CAP}) will be sent to this chat after your reply. Say they follow; do not say they were delivered. 1 more remain: ask in a new reply for image ids ${shots[RESULT_IMAGES_PER_TURN_CAP]}.`,
    } });
    const body = (phone as { body: { images: { id: number; position: number; caption: string; selected: boolean }[] } }).body;
    // Every image is listed with its position, and the listing says which ones this ask selected.
    expect(body.images.map(one => [one.id, one.position, one.selected])).toEqual(shots.map((id, index) => [id, index + 1, index < RESULT_IMAGES_PER_TURN_CAP]));
    expect(body.images[0]!.caption).toBe(`alpha · result #${run} · screenshot 1 of ${RESULT_IMAGES_PER_TURN_CAP + 1}`);
    // Bounded: the cap holds, in selection order; a second read of the same result adds nothing twice.
    expect(store.listLeadTurnEvidence(opened.id).map(one => [one.ordinal, one.artifact, one.taskId, one.run, one.format])).toEqual(shots.slice(0, RESULT_IMAGES_PER_TURN_CAP).map((id, index) => [index, id, "alpha", run, "png"]));
    expect(executeLeadTool({ ...base, selectEvidence, mediaDelivery: "documents" }, "get_result_images", { task: "alpha", run })).toMatchObject({ ok: true });
    expect(store.listLeadTurnEvidence(opened.id)).toHaveLength(RESULT_IMAGES_PER_TURN_CAP);
    // The next page asked for in the SAME turn is honest: the turn's cap is reached, nothing more rides this reply.
    expect(executeLeadTool({ ...base, selectEvidence, mediaDelivery: "documents" }, "get_result_images", { task: "alpha", run, offset: RESULT_IMAGES_PER_TURN_CAP })).toMatchObject({ ok: true, body: {
      selected: [], selectedCount: 0, sendCount: 0, nextImageOffset: RESULT_IMAGES_PER_TURN_CAP, nextImageIds: [shots[RESULT_IMAGES_PER_TURN_CAP]],
      delivery: `No more image files can be sent with this reply: its limit of ${RESULT_IMAGES_PER_TURN_CAP} is reached. 1 more remain: ask in a new reply for image ids ${shots[RESULT_IMAGES_PER_TURN_CAP]}.`,
    } });
    expect(store.listLeadTurnEvidence(opened.id)).toHaveLength(RESULT_IMAGES_PER_TURN_CAP);
    // The console and the CLI: the same selection and identity, and an honest word that nothing is downloaded from here.
    const console_ = executeLeadTool({ ...base, selectEvidence }, "get_result_images", { task: "alpha", run });
    expect(console_).toMatchObject({ ok: true, body: { run, imageCount: RESULT_IMAGES_PER_TURN_CAP + 1, sendCount: 0, delivery: "This surface does not send image files. Name the result so the operator can open it." } });
    expect(executeLeadTool(base, "get_result_images", { task: "alpha" })).toMatchObject({ ok: true, body: { run, delivery: "This surface does not send image files. Name the result so the operator can open it." } });
    expect(executeLeadTool(base, "get_result_images", { task: "nope" })).toEqual({ ok: false, message: "That task is not in your projects." });
    // A malformed call is refused by the tool's schema, by path, before the handler reads anything.
    expect(executeLeadTool(base, "get_result_images", { task: "alpha", run: 0 })).toEqual({ ok: false, message: "run: at least 1" });
    // A failed turn keeps nothing: the selection is deleted with the drafts, and a turn that is not running records nothing.
    expect(store.finalizeLeadTurn(opened.id, started.generation, { state: "failed", settledMicrousd: 0, tokensIn: 1, tokensOut: 1, failureReason: "provider-error" }, T0)).toBe(true);
    expect(store.listLeadTurnEvidence(opened.id)).toEqual([]);
    expect(selectEvidence([{ taskId: "alpha", taskRef: alpha, run, artifact: shots[0]!, sha256: "a".repeat(64), format: "png", bytes: 1, caption: "x" }])).toEqual([]);
  });

  test("the remaining and specific images of a result are one more ask away: a later turn selects the next page by offset or exact ids, bounded, in evidence order, and never an id outside this result (review 508)", () => {
    const alpha = task("alpha", repos.a);
    const run = finished("alpha", alpha, "l-alpha");
    diff(run, "alpha");
    const shots = Array.from({ length: RESULT_IMAGES_PER_TURN_CAP + 1 }, (_, index) => artifact(run, "screenshot", `screenshot-${index}.png`, Buffer.concat([PNG, Buffer.from([index])])));
    const beta = task("beta", repos.b);
    const betaRun = finished("beta", beta, "l-beta");
    const betaShot = artifact(betaRun, "screenshot", "screenshot-b.png", PNG);
    const me = who([repos.a, repos.b]);
    const credentialKey = subscriptionCredentialKey("claude-subscription");
    const session = store.mintLeadSession({ approver: "alex", approverGeneration: me.generation, credentialKey, ceilingMicrousd: 0, ceilingDigest: me.ceilingDigest, termsDigest: "t".repeat(64) }, T0);
    const thread = store.openLeadThread("alex", me.ceilingDigest, T0).thread;
    const base = { store, who: me, now: T0, evidenceRoot, step: 1, readDecisions: new Map<number, number>(), draft: () => null, mediaDelivery: "documents" as const };
    /** One independent turn: what the tool answered and what it recorded for delivery. */
    const ask = (args: Record<string, unknown> | Record<string, unknown>[]) => {
      const opened = store.openLeadTurn({ approver: "alex", session, thread: thread.id, credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000 }, T0);
      if (!opened.ok) throw new Error(opened.reason);
      const started = store.startLeadTurn(opened.id, T0);
      if (!started.ok) throw new Error("start");
      const context = { ...base, selectEvidence: (rows: Parameters<Store["recordLeadTurnEvidence"]>[1]) => {
        store.recordLeadTurnEvidence(opened.id, rows, RESULT_IMAGES_PER_TURN_CAP, T0);
        return store.getLeadTurn(opened.id)?.state === "running" ? store.listLeadTurnEvidence(opened.id).map(one => one.artifact) : [];
      } };
      const answers = (Array.isArray(args) ? args : [args]).map(one => executeLeadTool(context, "get_result_images", one));
      const answer = answers.at(-1)!;
      const recorded = store.listLeadTurnEvidence(opened.id).map(one => one.artifact);
      store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 1, tokensOut: 1 }, T0);
      return { answer, answers, recorded };
    };
    // Two identical asks select the same first page — deterministic — and each says exactly what remains and how to ask for it.
    const first = ask({ task: "alpha", run });
    const again = ask({ task: "alpha", run });
    expect(first.recorded).toEqual(shots.slice(0, RESULT_IMAGES_PER_TURN_CAP));
    expect(again.recorded).toEqual(first.recorded);
    expect(first.answer).toMatchObject({ ok: true, body: { selectedCount: RESULT_IMAGES_PER_TURN_CAP, sendCount: RESULT_IMAGES_PER_TURN_CAP, nextImageOffset: RESULT_IMAGES_PER_TURN_CAP, imageCount: RESULT_IMAGES_PER_TURN_CAP + 1 } });
    // The rest, by offset: the ninth image alone, with no continuation left.
    const rest = ask({ task: "alpha", run, offset: RESULT_IMAGES_PER_TURN_CAP });
    expect(rest.recorded).toEqual([shots[RESULT_IMAGES_PER_TURN_CAP]]);
    expect(rest.answer).toMatchObject({ ok: true, body: {
      selected: [shots[RESULT_IMAGES_PER_TURN_CAP]], selectedCount: 1, sendCount: 1, nextImageOffset: null, imageCount: RESULT_IMAGES_PER_TURN_CAP + 1,
      delivery: `1 of ${RESULT_IMAGES_PER_TURN_CAP + 1} image file(s) (screenshot ${RESULT_IMAGES_PER_TURN_CAP + 1}) will be sent to this chat after your reply. Say they follow; do not say they were delivered.`,
    } });
    expect([...first.recorded, ...rest.recorded]).toEqual(shots);
    // Specific images by id: in evidence order whatever order they were named in; the positions are the result's, not the page's.
    const chosen = ask({ task: "alpha", run, images: [shots[8], shots[2]] });
    expect(chosen.recorded).toEqual([shots[2], shots[8]]);
    expect(chosen.answer).toMatchObject({ ok: true, body: {
      selected: [shots[2], shots[8]], selectedCount: 2, sendCount: 2, nextImageOffset: null,
      delivery: `2 of ${RESULT_IMAGES_PER_TURN_CAP + 1} image file(s) (screenshots 3, 9) will be sent to this chat after your reply. Say they follow; do not say they were delivered.`,
    } });
    expect((chosen.answer as { body: { images: { id: number; selected: boolean }[] } }).body.images.filter(one => one.selected).map(one => one.id)).toEqual([shots[2], shots[8]]);
    // An earlier selection consumes one slot. The next page reports only
    // the seven actually reserved, and continuation names the missing eighth
    // rather than skipping it or requesting the already-reserved ninth.
    const partial = ask([{ task: "alpha", run, images: [shots[8]] }, { task: "alpha", run }]);
    expect(partial.recorded).toEqual([shots[8], ...shots.slice(0, 7)]);
    expect(partial.answer).toMatchObject({ ok: true, body: {
      selected: shots.slice(0, 7), selectedCount: 7, sendCount: 7,
      nextImageOffset: 7, nextImageIds: [shots[7]],
      delivery: `7 of 9 image file(s) (screenshots 1–7) will be sent to this chat after your reply. Say they follow; do not say they were delivered. 1 more remain: ask in a new reply for image ids ${shots[7]}.`,
    } });
    expect((partial.answer as { body: { images: { id: number; selected: boolean }[] } }).body.images.filter(one => one.selected).map(one => one.id)).toEqual(shots.slice(0, 7));
    const last = ask({ task: "alpha", run, images: [shots[7]] });
    expect(last.recorded).toEqual([shots[7]]);
    expect(new Set([...partial.recorded, ...last.recorded])).toEqual(new Set(shots));
    // The cap is shared across projects, not reset by another result read.
    const crossProject = ask([{ task: "beta", run: betaRun }, { task: "alpha", run }]);
    expect(crossProject.recorded).toEqual([betaShot, ...shots.slice(0, 7)]);
    expect(crossProject.answer).toMatchObject({ ok: true, body: { selected: shots.slice(0, 7), selectedCount: 7, sendCount: 7, nextImageOffset: 7, nextImageIds: shots.slice(7) } });
    // A middle page: its positions and its continuation.
    expect(ask({ task: "alpha", run, offset: 3 }).answer).toMatchObject({ ok: true, body: { selected: shots.slice(3, 3 + RESULT_IMAGES_PER_TURN_CAP), selectedCount: 6, nextImageOffset: null } });
    // Never another task's image, a fabricated id, both roads at once, too many, a repeat, or an offset past the end.
    expect(ask({ task: "alpha", run, images: [betaShot] }).answer).toEqual({ ok: false, message: "Choose image ids from this result's list of deliverable images." });
    expect(ask({ task: "alpha", run, images: [shots[0], 9_999] }).answer).toEqual({ ok: false, message: "Choose image ids from this result's list of deliverable images." });
    expect(ask({ task: "alpha", run, images: [shots[0]], offset: 1 }).answer).toEqual({ ok: false, message: "Choose image ids or an offset, not both." });
    expect(ask({ task: "alpha", run, images: shots }).answer).toEqual({ ok: false, message: `images: at most ${RESULT_IMAGES_PER_TURN_CAP} items` });
    expect(ask({ task: "alpha", run, images: [shots[0], shots[0]] }).answer).toEqual({ ok: false, message: "Each image id once." });
    expect(ask({ task: "alpha", run, images: [] }).answer).toEqual({ ok: false, message: "images: at least 1 item" });
    expect(ask({ task: "alpha", run, images: ["x"] }).answer).toEqual({ ok: false, message: "images[0]: must be a number (got a string)" });
    expect(ask({ task: "alpha", run, offset: RESULT_IMAGES_PER_TURN_CAP + 1 }).answer).toEqual({ ok: false, message: `Choose an image offset below ${RESULT_IMAGES_PER_TURN_CAP + 1}.` });
    expect(ask({ task: "alpha", run, offset: -1 }).answer).toEqual({ ok: false, message: "offset: at least 0" });
    expect(ask({ task: "beta", run: betaRun, offset: 0 }).answer).toMatchObject({ ok: true, body: { selected: [betaShot], nextImageOffset: null, delivery: "1 image file(s) will be sent to this chat after your reply. Say they follow; do not say they were delivered." } });
    // The same roads read from the shared selection directly, for every surface.
    expect(selectResultImages(store, me, evidenceRoot, "alpha", run, { offset: RESULT_IMAGES_PER_TURN_CAP })).toMatchObject({ ok: true, selection: { selected: [expect.objectContaining({ artifact: shots[RESULT_IMAGES_PER_TURN_CAP], ordinal: RESULT_IMAGES_PER_TURN_CAP + 1, total: RESULT_IMAGES_PER_TURN_CAP + 1 })], nextOffset: null } });
    expect(selectResultImages(store, me, evidenceRoot, "alpha", run, { images: [betaShot] })).toEqual({ ok: false, message: "Choose image ids from this result's list of deliverable images." });
  });

  test("a credential-shaped task id never reaches a caption or file name: the display label is opaque and stable while the exact identity stays bound, and a persisted caption is checked again before it is sent (review 507)", () => {
    // A valid task id by every rule at the tool boundary — and the shape of an AWS access key.
    const tokenShaped = "AKIAABCDEFGHIJKLMNOP";
    const ref = task(tokenShaped, repos.a);
    const run = finished(tokenShaped, ref, "l-token");
    diff(run, tokenShaped);
    const shot = artifact(run, "screenshot", "screenshot-home.png", PNG);
    const me = who([repos.a]);
    const label = resultTaskLabel(tokenShaped);
    expect(label).toMatch(/^task-[0-9a-f]{12}$/);
    expect(label).toBe(resultTaskLabel(tokenShaped));
    expect(resultTaskLabel("alpha")).toBe("alpha");
    expect(resultTaskLabel("12345:ABCDEFGHIJKLMNOPQRSTUV")).toMatch(/^task-[0-9a-f]{12}$/);
    expect(resultTaskLabel("xoxb-1234567890-abcdefghijk")).toMatch(/^task-[0-9a-f]{12}$/);
    expect(resultTaskLabel("has space")).toMatch(/^task-[0-9a-f]{12}$/);
    expect(resultImageCaption(tokenShaped, run, 1, 1, true)).toBe(`${label} · result #${run} · screenshot 1 of 1`);
    expect(resultImageFileName(tokenShaped, run, shot, "png")).toBe(`${label}-result-${run}-${shot}.png`);
    const selected = selectResultImages(store, me, evidenceRoot, tokenShaped, run);
    if (!selected.ok) throw new Error(selected.message);
    // The exact identity is kept where it binds; only the words shown carry the label.
    expect(selected.selection).toMatchObject({ task: tokenShaped, label, run, images: [{ artifact: shot, caption: `${label} · result #${run} · screenshot 1 of 1`, fileName: `${label}-result-${run}-${shot}.png` }] });
    expect(JSON.stringify([selected.selection.images, selected.selection.label])).not.toContain(tokenShaped);
    const tool = executeLeadTool({ store, who: me, now: T0, evidenceRoot, step: 1, readDecisions: new Map<number, number>(), draft: () => null, mediaDelivery: "documents", selectEvidence: () => [shot] }, "get_result_images", { task: tokenShaped, run });
    expect(tool).toMatchObject({ ok: true, body: { task: tokenShaped, label, images: [{ id: shot, caption: `${label} · result #${run} · screenshot 1 of 1` }] } });
    // A caption persisted before this rule, or edited by hand, is rebuilt from the typed identity at send time; a clean one is sent as it is.
    expect(safeResultImageCaption(`${tokenShaped} · result #${run} · screenshot 1 of 1`, tokenShaped, run)).toBe(`${label} · result #${run} · screenshot`);
    expect(safeResultImageCaption(`alpha · result #${run} · screenshot 1 of 1`, "alpha", run)).toBe(`alpha · result #${run} · screenshot 1 of 1`);
    expect(safeResultImageCaption("bot 123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ here", "alpha", run)).toBe(`alpha · result #${run} · screenshot`);
    expect(safeResultImageCaption("line\u0000break", "alpha", run)).toBe(`alpha · result #${run} · screenshot`);
    expect(safeResultImageCaption("x".repeat(1_025), "alpha", run)).toBe(`alpha · result #${run} · screenshot`);
    expect(safeResultImageCaption("", "alpha", run)).toBe(`alpha · result #${run} · screenshot`);
  });
});
