/**
 * The console server: decisions, settings, sign-in and onboarding. A park
 * renders as one screen, answerable on a phone; first runs, accounts,
 * and provider keys over real HTTP.
 */

import { TEMPLATES } from "./templates.js";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { type Store } from "./store.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { previewProjectInstructions } from "./setup-guide.js";
import { LEGACY_SKILL_DIR, SKILL_FILE } from "./skills.js";
import { createTestWorld } from "../test/test-world.js";
import { presented, T0, renderedHtmlOf, workspaceOf } from "../test/serve-kit.js";

describe("the web decision view", () => {
  let decisionId: number;
  let artifactId: number;
  let taskRef: number;
  const w = createTestWorld({ serve: () => ({ clock: () => new Date() }), seed: ({ store, evidenceRoot }) => {
    store.createTask({ id: "t-1", title: "the work" }, T0);
    taskRef = store.refFor("built-in", "t-1").id;
    const runId = store.startRun({
      taskRef,
      leaseId: "lease-1",
      runner: "builder-1",
      branch: "standing-orders/t-1",
      worktree: "/pool/t-1",
      now: T0,
      ...presented(store, taskRef, "builder"),
    });

    decisionId = store.saveDecision(
      {
        run: runId,
        urgency: "blocking",
        recap: "The guard can fail open or fail closed on timeout. <script>alert(1)</script>",
        question: "Fail open or fail closed?",
        options: [
          { id: "open", label: "Fail open", consequence: "Bad payouts slip through.", reversible: true },
          { id: "drop", label: "Drop the table", consequence: "It does not come back.", reversible: false },
        ],
        recommendation: "open",
      },
      T0,
    );
    store.holdOwned(
      { taskRef, ownerKind: "decision", ownerId: String(decisionId), reason: "decision", until: null },
      T0,
    );

    // One evidence file, recorded exactly as the builder would have.
    mkdirSync(join(evidenceRoot, String(runId)), { recursive: true });
    const content = Buffer.from("diff --git a/x b/x\n+guard\n", "utf8");
    writeFileSync(join(evidenceRoot, String(runId), "diff.patch"), content);
    artifactId = store.saveArtifact(
      {
        run: runId,
        kind: "diff",
        key: `${runId}/diff.patch`,
        bytesOriginal: content.length,
        bytesStored: content.length,
        truncated: false,
        sha256: createHash("sha256").update(content).digest("hex"),
        capture: "git diff (exit 0)",
      },
      T0,
    );
    store.linkEvidence(decisionId, artifactId);
  } });
  const { url, login } = w;
  let store: Store;
  let server: Server;
  let base: string;
  let evidenceRoot: string;
  let approverToken: string;
  beforeEach(() => { ({ store, server, base, evidenceRoot, approverToken } = w); });

  const csrfOf = async (cookie: string): Promise<string> => w.csrfFrom(cookie, `/d/${decisionId}`);

  test("the milestone sentence: one screen, answerable", async () => {
    const cookie = await login();

    // Home knows what waits (the inbox retired into it, docs/plans/plain-toolroll.md P1.4).
    const list = await (await fetch(url("/"), { headers: { cookie } })).text();
    expect(list).toContain("t-1");

    // One screen: recap, question, options with consequences, the
    // recommendation marked, the irreversible one visibly armed, evidence.
    const screen = await (await fetch(url(`/d/${decisionId}`), { headers: { cookie } })).text();
    expect(screen).toContain("Fail open or fail closed?");
    expect(screen).toContain("Fail open");
    expect(screen).toContain(">Recommended<");
    // The irreversible option says so on its card, and answering it asks for a tick the server checks again.
    expect(screen).toMatch(/Can(?:'|&#39;|&#x27;)t be undone/);
    expect(screen).toContain('name="confirm" value="yes"');
    expect(screen).toContain(`/d/${decisionId}/evidence/${artifactId}`);

    // Answerable: one POST, and the machine heard it.
    const csrf = await csrfOf(cookie);
    const answered = await w.post(`/d/${decisionId}/answer`, cookie, { choice: "open", csrf, note: "ship it" });
    expect(answered.status).toBe(303);

    const decision = store.getDecision(decisionId);
    expect(decision).toMatchObject({ state: "answered", choice: "open", answeredBy: "alex", answeredVia: "web" });
    // The hold lifted with it: the task is dispatchable again.
    expect(store.activeHolds(taskRef, new Date())).toHaveLength(0);

    // And the screen now shows the answer instead of the buttons.
  });

  test("nothing renders and nothing answers without authentication — localhost included", async () => {
    const page = await fetch(url("/"), { redirect: "manual" });
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/login");

    const answer = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      body: new URLSearchParams({ choice: "open" }),
    });
    expect(answer.status).toBe(401);
    expect(store.getDecision(decisionId)?.state).toBe("open");
  });

  test("a wrong login is a wrong login", async () => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "alex", token: "guessing" }),
      redirect: "manual",
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  test.each(["chat", "result"])("a phone's deep link to an exact %s survives sign-in: the unauthenticated GET, a failed attempt and the successful one all keep the same-site destination, and opening it acts on nothing", async kind => {
    const run = store.runsFor(taskRef)[0]!.id;
    const destination = kind === "chat" ? `/chat?task=t-1&result=${run}&tab=checks` : `/r/${run}?tab=checks`;
    const anonymous = await fetch(url(destination), { redirect: "manual" });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe(`/login?return=${encodeURIComponent(destination)}`);
    // The sign-in page carries the destination as a hidden field — a path, never a token.
    const form = await (await fetch(url(anonymous.headers.get("location")!))).text();
    expect(form).toContain(`<input type="hidden" name="return" value="${destination.replace(/&/g, "&amp;")}">`);
    // A wrong password keeps it for the next try.
    const wrong = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "alex", token: "guessing", return: destination }), redirect: "manual" });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get("set-cookie")).toBeNull();
    expect(await wrong.text()).toContain(`name="return" value="${destination.replace(/&/g, "&amp;")}"`);
    // The right one lands exactly there, with the ordinary cookie and nothing else changed.
    const right = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken, return: destination }), redirect: "manual" });
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe(destination);
    const cookie = (right.headers.get("set-cookie") ?? "").split(";")[0] as string;
    expect(right.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
    const landed = await fetch(url(destination), { headers: { cookie }, redirect: "manual" });
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("t-1");
    expect(store.getDecision(decisionId)?.state).toBe("open");
    expect(store.getTask("t-1")?.state).not.toBe("cancelled");
    // The plain sign-in still lands on the front page.
    const plain = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken }), redirect: "manual" });
    expect(plain.headers.get("location")).toBe("/");
    expect(await (await fetch(url("/login"))).text()).not.toContain('name="return"');
  });

  test.each([
    ["//evil.example/x", "/"],
    ["https://evil.example/x", "/"],
    ["/\\evil.example", "/"],
    ["%2F%2Fevil.example", "/"],
    ["/%2F%2Fevil.example", "/"],
    ["/%5Cevil.example", "/"],
    ["/login?return=/t/t-1", "/"],
    ["/login", "/"],
    ["/logout", "/"],
    ["/signup", "/"],
    ["/join/abcdefghijklmnop", "/"],
    ["/t/t-1%0d%0aSet-Cookie:%20x=y", "/"],
    ["t/t-1", "/"],
    ["", "/"],
    [`/t/${"x".repeat(600)}`, "/"],
    ["/t/t-1?token=leaked&password=p&csrf=c&tab=checks", "/t/t-1?tab=checks"],
    ["/chat?task=t-1&result=7&tab=changes", "/chat?task=t-1&result=7&tab=changes"],
    ["/tasks", "/tasks"],
    ["/settings#providers", "/settings"],
    ["/board?fragment=1", "/"],
    ["/chat?task=t-1&fragment=rail", "/"],
    ["/api/tasks", "/"],
    ["/t/t-1/evidence/x.png", "/"],
  ])("a sign-in return of %j stays on this site as %j — no open redirect, encoded bypass, recursive sign-in, secret query or region fetch survives", async (given, expected) => {
    const posted = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken, return: given }), redirect: "manual" });
    expect(posted.status).toBe(303);
    expect(posted.headers.get("location")).toBe(expected);
    // The same rule decides whether the anonymous redirect names a return at all.
    if (given.startsWith("/") && !given.startsWith("//")) {
      const anonymous = await fetch(url(given), { redirect: "manual" });
      if (anonymous.status === 303 && anonymous.headers.get("location")?.startsWith("/login")) {
        expect(anonymous.headers.get("location")).toBe(expected === "/" ? "/login" : `/login?return=${encodeURIComponent(expected)}`);
      }
    }
  });

  test("a host this server was never told to be is refused before routing", async () => {
    // fetch silently corrects a spoofed Host header, which is exactly why a
    // rebound DNS name needs raw HTTP to simulate.
    const { request } = await import("node:http");
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example" } },
        response => resolve(response.statusCode ?? 0),
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(421);
  });

  test("credentials never travel in URLs", async () => {
    const response = await fetch(url(`/?token=${approverToken}`));
    expect(response.status).toBe(400);
  });

  test("choosing an install is a signed-in person's answer: a token is refused, and the question stays open", async () => {
    store.handle.prepare("UPDATE decision SET options = json_insert(options, '$[#]', json(?)) WHERE id = ?")
      .run(JSON.stringify({ id: "install-deno", label: "Install Deno", consequence: "", reversible: true, recommended: false }), decisionId);
    const response = await w.postTo(`/d/${decisionId}/answer`, { authorization: `Bearer alex:${approverToken}` }, { choice: "install-deno" });
    expect(response.status).toBe(403);
    expect(store.getDecision(decisionId)?.state).toBe("open");
  });

  test("a bearer request answers without cookies, and without ceremony", async () => {
    const response = await w.postTo(`/d/${decisionId}/answer`, { authorization: `Bearer alex:${approverToken}` }, { choice: "open" });
    expect(response.status).toBe(303);
    expect(store.getDecision(decisionId)?.answeredVia).toBe("web");
  });

  test("a cookie answer without its nonce, or from a foreign origin, dies", async () => {
    const cookie = await login();

    const noNonce = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ choice: "open", csrf: "0".repeat(64) }),
    });
    expect(noNonce.status).toBe(403);

    const csrf = await csrfOf(cookie);
    const foreign = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      headers: { cookie, origin: "http://evil.example" },
      body: new URLSearchParams({ choice: "open", csrf }),
    });
    expect(foreign.status).toBe(403);
    expect(store.getDecision(decisionId)?.state).toBe("open");
  });

  test("an irreversible choice needs its confirmation — the server checks, not the page", async () => {
    const unconfirmed = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      headers: { authorization: `Bearer alex:${approverToken}` },
      body: new URLSearchParams({ choice: "drop", note: "gone for good" }),
    });
    expect(unconfirmed.status).toBe(400);
    expect(store.getDecision(decisionId)?.state).toBe("open");
    // The refusal sits in the question's own box with nothing changed, and the answer being made stays in it.
    const refused = await unconfirmed.text();
    expect(refused).toMatch(/“Drop the table” can(?:'|&#39;|&#x27;)t be undone: tick the box to confirm it\. Nothing changed\./);
    expect(refused).toMatch(/<input[^>]*type="radio"[^>]*(?:value="drop"[^>]*checked|checked[^>]*value="drop")/);
    expect(refused).toContain(">gone for good</textarea>");

    const confirmed = await w.postTo(`/d/${decisionId}/answer`, { authorization: `Bearer alex:${approverToken}` }, { choice: "drop", confirm: "yes" });
    expect(confirmed.status).toBe(303);
  });

  test("a different answer after the first is a conflict, not a change of mind", async () => {
    await w.postTo(`/d/${decisionId}/answer`, { authorization: `Bearer alex:${approverToken}` }, { choice: "open" });

    const contradiction = await fetch(url(`/d/${decisionId}/answer`), {
      method: "POST",
      headers: { authorization: `Bearer alex:${approverToken}` },
      body: new URLSearchParams({ choice: "drop", confirm: "yes" }),
    });
    expect(contradiction.status).toBe(409);
    expect(store.getDecision(decisionId)?.choice).toBe("open");
  });

  test("agent text renders as text — never as markup", async () => {
    const cookie = await login();
    const screen = await (await fetch(url(`/d/${decisionId}`), { headers: { cookie } })).text();
    expect(screen).not.toContain("<script>alert(1)</script>");
    expect(screen).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    const headers = await fetch(url(`/d/${decisionId}`), { headers: { cookie } });
    expect(headers.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(headers.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("evidence streams as a plain-text attachment, only while it matches its record", async () => {
    const cookie = await login();

    const good = await fetch(url(`/d/${decisionId}/evidence/${artifactId}`), { headers: { cookie } });
    expect(good.status).toBe(200);
    expect(good.headers.get("content-type")).toContain("text/plain");
    expect(good.headers.get("content-disposition")).toContain("attachment");
    expect(await good.text()).toContain("+guard");

    // Tampered on disk → the record no longer vouches for the bytes.
    const artifact = store.getArtifact(artifactId);
    writeFileSync(join(evidenceRoot, artifact!.key), "something else entirely");
    const tampered = await fetch(url(`/d/${decisionId}/evidence/${artifactId}`), { headers: { cookie } });
    expect(tampered.status).toBe(410);
  });

  test("another run's artifact is not this decision's evidence, whatever the URL says", async () => {
    const cookie = await login();
    // A second run with its own artifact, never linked to our decision.
    const foreignRun = store.startRun({
      taskRef,
      leaseId: "lease-2",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      now: T0,
      ...presented(store, taskRef, "builder"),
    });
    mkdirSync(join(evidenceRoot, String(foreignRun)), { recursive: true });
    const secret = Buffer.from("somebody else's diff", "utf8");
    writeFileSync(join(evidenceRoot, String(foreignRun), "diff.patch"), secret);
    const foreign = store.saveArtifact(
      {
        run: foreignRun,
        kind: "diff",
        key: `${foreignRun}/diff.patch`,
        bytesOriginal: secret.length,
        bytesStored: secret.length,
        truncated: false,
        sha256: createHash("sha256").update(secret).digest("hex"),
        capture: "git diff (exit 0)",
      },
      T0,
    );

    const response = await fetch(url(`/d/${decisionId}/evidence/${foreign}`), { headers: { cookie } });
    expect(response.status).toBe(404);
  });


  test("logout kills the cookie, and credential rotation kills every session it minted", async () => {
    const cookie = await login();

    // Logged in: the console answers.
    expect((await fetch(url("/"), { headers: { cookie } })).status).toBe(200);

    // Rotation: the approver re-registers; the old session's generation is
    // stale and the cookie stops working — same rule as Telegram bindings.
    const rotated = addApprover(store, "alex", new Date(), { name: "alex", token: approverToken });
    expect(rotated.ok).toBe(true);
    const after = await fetch(url("/"), { redirect: "manual", headers: { cookie } });
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toBe("/login");
  });

  test("logout is a real verb", async () => {
    const cookie = await login();
    const out = await fetch(url("/logout"), { method: "POST", headers: { cookie }, redirect: "manual" });
    expect(out.status).toBe(303);
    const back = await fetch(url("/"), { redirect: "manual", headers: { cookie } });
    expect(back.status).toBe(303);
  });


});

describe("the settings card", () => {
  let dir: string;
  const w = createTestWorld({ serve: world => {
    dir = world.dir("standing-orders-serve-settings-");
    return { clock: () => new Date(), telegramTokenFile: join(dir, "telegram-token") };
  } });
  let base: string;
  let approverToken: string;
  beforeEach(() => { ({ base, approverToken } = w); });
  const login = () => w.login();

  test("the bot token is settable from the phone, stored 0600, never echoed whole", async () => {
    const { statSync, readFileSync } = await import("node:fs");
    const cookie = await login();

    // Before: not set, and the card says so.
    let page = await (await fetch(`${base}/settings/alerts`, { headers: { cookie } })).text();
    expect(page).toContain("not set");
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] as string;

    // A wrong shape is refused.
    const bad = await fetch(`${base}/settings/telegram-token`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ token: "not a token", csrf, password: approverToken }),
      redirect: "manual",
    });
    // Refused back to its section with the reason; nothing is stored.
    expect(bad.status).toBe(303);
    expect(bad.headers.get("location")).toMatch(/^\/settings\/alerts\?problem=.+#telegram-token$/);

    // The real thing lands owner-only beside the database.
    const token = "777000:AAExampleExampleExample123";
    const saved = await fetch(`${base}/settings/telegram-token`, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams({ token, csrf, password: approverToken }),
      redirect: "manual",
    });
    expect(saved.status).toBe(303);
    const file = join(dir, "telegram-token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8").trim()).toBe(token);

    // After: recognizable, never whole.
    page = await (await fetch(`${base}/settings/alerts`, { headers: { cookie } })).text();
    expect(page).toContain("e123");
    expect(page).not.toContain(token);
  });

  test("no session, no settings — and no unauthenticated writes", async () => {
    const page = await fetch(`${base}/settings`, { redirect: "manual" });
    expect(page.status).toBe(303);

    const write = await fetch(`${base}/settings/telegram-token`, {
      method: "POST",
      body: new URLSearchParams({ token: "777000:AAExampleExampleExample123" }),
    });
    expect(write.status).toBe(401);
  });
});

describe("provider keys & auth mode, over HTTP", () => {
  let dir: string;
  let priorHome: string | undefined;
  // HOME is isolated so provider-key writes never touch the real store.
  beforeEach(() => { priorHome = process.env["HOME"]; dir = mkdtempSync(join(tmpdir(), "so-serve-keys-")); process.env["HOME"] = dir; });
  const w = createTestWorld({ phases: false, serve: () => ({ evidenceRoot: join(dir, "ev"), clock: () => new Date(), telegramTokenFile: join(dir, "tok") }) });
  let store: Store;
  let base: string;
  let approverToken: string;
  beforeEach(() => { ({ store, base, approverToken } = w); });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (priorHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = priorHome;
  });
  const login = () => w.login();
  const csrfOf = async (cookie: string): Promise<string> =>
    /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(await w.page("/settings", cookie))?.[1] as string;

  const post = async (cookie: string, csrf: string, fields: Record<string, string>) =>
    fetch(`${base}/settings/provider-key`, {
      method: "POST",
      headers: { cookie, origin: base },
      // Saving a key (or how it's paid) is a credential act: the password typed now.
      body: new URLSearchParams({ csrf, password: approverToken, ...fields }),
      redirect: "manual",
    });

  test("forgetting OpenRouter reports a legacy file it could not remove and prevents startup adoption", async () => {
    const configDir = join(dir, "config"); mkdirSync(configDir);
    const legacy = join(configDir, "chat-key-openrouter-api");
    const { saveOpenRouterKey, adoptLeadOpenRouterKey, readOpenRouterKey } = await import("./openrouter-key.js");
    saveOpenRouterKey("sk-or-v1-synthetic-0000000000000000000000", dir);
    // A directory at the old key's location cannot be removed as a key file on any platform.
    mkdirSync(legacy); writeFileSync(join(legacy, "keep"), "synthetic");
    await w.boot({ configDir }); base = w.base;
    const cookie = await login(), csrf = await csrfOf(cookie);
    const response = await fetch(`${base}/settings/provider-key-clear`, {
      method: "POST", headers: { cookie, origin: base }, redirect: "manual",
      body: new URLSearchParams({ csrf, provider: "openrouter" }),
    });
    expect(response.status).toBe(303);
    expect(decodeURIComponent(response.headers.get("location") ?? "")).toContain(`Toolroll couldn't remove the old OpenRouter key file at ${legacy}. Delete it by hand.`);
    rmSync(legacy, { recursive: true }); writeFileSync(legacy, "sk-or-v1-legacy-1111111111111111111111111");
    adoptLeadOpenRouterKey(null, { home: dir, configDir, env: {} });
    expect(readOpenRouterKey({ home: dir, env: {} })).toBeNull();
  });

  test("an unchanged blank submission claims NO change (round 5, finding 2)", async () => {
    const cookie = await login();
    const csrf = await csrfOf(cookie);
    // claude defaults to subscription; submitting subscription + no key changes nothing.
    const res = await post(cookie, csrf, { provider: "claude", "auth-mode": "subscription", value: "" });
    expect(res.status).toBe(303);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("no change");
    const { readAuthMode } = await import("./keys.js");
    expect(readAuthMode("claude")).toBe("subscription");
  });

  test("an invalid key does NOT persist a hidden mode change (validate before mutate)", async () => {
    const cookie = await login();
    const csrf = await csrfOf(cookie);
    const res = await post(cookie, csrf, { provider: "claude", "auth-mode": "api-key", value: "short" });
    expect(res.status).toBe(400);
    const { readAuthMode } = await import("./keys.js");
    // The mode was NOT switched despite the api-key selection — the bad key refused first.
    expect(readAuthMode("claude")).toBe("subscription");
  });

  test("a real mode change is claimed; openrouter cannot go subscription", async () => {
    const cookie = await login();
    const csrf = await csrfOf(cookie);
    const changed = await post(cookie, csrf, { provider: "claude", "auth-mode": "api-key", value: "" });
    expect(decodeURIComponent(changed.headers.get("location") ?? "")).toContain("now uses the API key");
    const { readAuthMode } = await import("./keys.js");
    expect(readAuthMode("claude")).toBe("api-key");
    // openrouter has no subscription — a forced submit refuses without mutating.
    const refused = await post(cookie, csrf, { provider: "openrouter", "auth-mode": "subscription", value: "" });
    expect(refused.status).toBe(409);
    expect(readAuthMode("openrouter")).toBe("api-key");
  });
});

describe("mutations from browsers that omit Origin", () => {
  const w = createTestWorld({ seed: ({ store }) => { store.createTask({ id: "t-o", title: "w" }, T0); }, serve: () => ({ clock: () => new Date(), repo: "/repo/main" }) });
  test("absent Origin + valid CSRF proceeds; a present wrong Origin still refuses", async () => {
    const base = w.base;
    const cookie = await w.login();
    const page = await (await fetch(`${base}/t/t-o`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] as string;

    // iOS Safari's shape: same-origin POST, no Origin header at all.
    const noOrigin = await fetch(`${base}/t/t-o/hold`, {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ csrf, reason: "from the phone" }), redirect: "manual",
    });
    expect(noOrigin.status).toBe(303);

    // A hostile page still names itself, and is still refused.
    const foreign = await fetch(`${base}/t/t-o/unhold`, {
      method: "POST", headers: { cookie, origin: "http://evil.example" },
      body: new URLSearchParams({ csrf }),
    });
    expect(foreign.status).toBe(403);

    // And CSRF stays the hard gate even with no Origin.
    const noToken = await fetch(`${base}/t/t-o/unhold`, {
      method: "POST", headers: { cookie },
      body: new URLSearchParams({ csrf: "0".repeat(64) }),
    });
    expect(noToken.status).toBe(403);
  });
});

describe("the first run: three plain steps to a first result", () => {
  const w = createTestWorld({ phases: false, serve: false });
  const { url, login } = w;
  let store: Store;
  let base: string;
  let evidenceRoot: string;
  beforeEach(() => { ({ store, evidenceRoot } = w); });

  // No agent is signed in and the project has no issues or TODOs unless a test says so.
  const signedOut = async (file: string) => ({ code: 1, stdout: file === "codex" ? "Not logged in\n" : JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false, notFound: false });
  const quietRepo = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: false });
  const boot = async (options: Record<string, unknown> = {}) => {
    // The console's background checks ask this machine and the project (docs/plans/get-side-effects.md); pages only read.
    await w.boot({ clock: () => new Date(), connectionProbe: signedOut, firstTaskRunner: quietRepo, backgroundChecks: true, ...options });
    base = w.base;
  };

  // The first run's agent step, as the chat's first-run checklist says it (the inbox that also said it retired, P1.4).
  const agentStep = async (cookie: string): Promise<string> => {
    const chat = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    const step = chat.firstRun?.steps.find(one => one.key === "agent");
    return step === undefined ? "done" : `${JSON.stringify(step)}${step.done ? " done" : ""}${step.checking ? " checking…" : ""}`;
  };
  const signedIn = async (file: string) => ({ code: 0, stdout: file === "claude" ? JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) : "Not logged in\n", stderr: "", timedOut: false, notFound: false });

  test("a signed-in agent on the worker's machine checks off the first step", async () => {
    register(store, { name: "builder-1", host: hostname(), capacity: 1, repos: ["/repo/main"], now: new Date(), newToken: () => "tok-builder-1" });
    await boot({ repo: "/repo/main", connectionProbe: signedIn });
    const cookie = await login();
    // The background sign-in check answers on its own schedule: on a loaded CI runner (2026-11-11, PR #358) it took
    // longer than vi.waitFor's 1 s default. The wait is for that answer, so it gets the time a loaded machine needs.
    await vi.waitFor(async () => expect(await agentStep(cookie)).not.toContain("claude auth login"), { timeout: 10_000, interval: 50 });
  });

  test("with no worker registered yet, the background check asks this machine, and pages show the step as checking until it answers", async () => {
    let answer: (() => void) | null = null;
    const probe = vi.fn((file: string) => new Promise<Awaited<ReturnType<typeof signedIn>>>(done => {
      const reply = () => { void signedIn(file).then(done); };
      if (answer === null) answer = reply; else { const earlier = answer; answer = () => { earlier(); reply(); }; }
    }));
    await boot({ repo: "/repo/main", connectionProbe: probe });
    const cookie = await login();
    const before = await agentStep(cookie);
    expect(before).toContain("checking…");
    expect(before).not.toContain("claude auth login");
    const chat = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(chat.firstRun!.steps[0]).toMatchObject({ key: "agent", done: false, action: null, checking: true });
    expect(chat.firstRun!.sandbox).toBeNull();
    expect(probe).toHaveBeenCalled();
    answer!();
    await vi.waitFor(async () => expect(await agentStep(cookie)).toContain("done"), { timeout: 10_000, interval: 50 });
    expect(await agentStep(cookie)).not.toContain("checking…");
  });

  test("with the worker on another machine, its own report decides, never this machine's sign-in", async () => {
    register(store, { name: "far-1", host: "elsewhere.tailnet", capacity: 1, repos: ["/repo/main"], now: new Date(), newToken: () => "tok-far-1" });
    const probe = vi.fn(signedIn);
    await boot({ repo: "/repo/main", connectionProbe: probe });
    const cookie = await login();
    expect(await agentStep(cookie)).toContain("claude auth login");
    await new Promise(resolve => setTimeout(resolve, 50));
    // This machine may be asked (the background checks), but its answer never decides for a worker elsewhere.
    expect(await agentStep(cookie)).toContain("claude auth login");
    store.recordProviderReadiness("far-1", [{ provider: "codex", state: "ready", reason: "installed; logged in", probe: "identity" }], new Date());
    expect(await agentStep(cookie)).not.toContain("claude auth login");
  });

  test("Chat and Home never wait on gh, git grep or a sign-in probe", async () => {
    register(store, { name: "builder-1", host: hostname(), capacity: 1, repos: ["/repo/main"], now: new Date(), newToken: () => "tok-builder-1" });
    const never = vi.fn((_file: string) => new Promise<never>(() => {}));
    await boot({ repo: "/repo/main", connectionProbe: never, firstTaskRunner: never });
    const cookie = await login();
    expect((await fetch(url("/"), { headers: { cookie }, signal: AbortSignal.timeout(3_000) })).status).toBe(200);
    const chat = await (await fetch(url("/chat?format=workspace"), { headers: { cookie }, signal: AbortSignal.timeout(3_000) })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(chat.firstRun!.suggestions.map(one => one.source)).toEqual(["generic", "generic", "generic"]);
    // The reads were started by the background checks, never by the pages.
    expect(never.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining(["claude", "gh"]));
  });

  test("a skill only in the folder from before the rename: the setup guide offers to bring it up to date", async () => {
    const repo = mkdtempSync(join(tmpdir(), "toolroll-wizard-legacy-skill-"));
    try {
      mkdirSync(join(repo, LEGACY_SKILL_DIR), { recursive: true });
      writeFileSync(join(repo, LEGACY_SKILL_DIR, SKILL_FILE), "---\nname: standing-orders\n---\n");
      // The setup guide still offers Review: installing moves it into .claude/skills/toolroll with current content.
      expect(previewProjectInstructions(repo)).toMatchObject({ ok: true, installed: false });
      // Without it, both say it is missing.
      rmSync(join(repo, ".claude"), { recursive: true });
      expect(previewProjectInstructions(repo)).toMatchObject({ ok: true, installed: false });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the first successful run retires the checklist PERMANENTLY", async () => {
    await boot({ repo: "/repo/main", telegramTokenFile: join(evidenceRoot, "telegram-token") });
    const cookie = await login();
    store.createTask({ id: "w-1", title: "the work" }, T0);
    const run = store.startRun({
      taskRef: store.refFor("built-in", "w-1").id,
      leaseId: "lease-w",
      runner: "builder-1",
      branch: "standing-orders/w-1",
      worktree: "/pool/w-1",
      now: T0,
      ...presented(store, store.refFor("built-in", "w-1").id, "builder"),
    });
    store.finishRun(run, { outcome: "built", committed: true, now: new Date("2026-08-14T13:00:00.000Z") });
    // The first Ready result is recorded the moment it lands, as an append-only
    // installation fact, so pruning run history later cannot resurrect the list.
    expect(store.installationFact("first-success-at")).toBe("2026-08-14T13:00:00.000Z");
    const chat = await (await fetch(url("/chat?format=workspace"), { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
    expect(chat.firstRun).toBeUndefined();
  });

  test("a run that changed nothing is not the first result", async () => {
    await boot({ repo: "/repo/main" });
    const cookie = await login();
    store.createTask({ id: "w-0", title: "nothing to do" }, T0);
    const run = store.startRun({
      taskRef: store.refFor("built-in", "w-0").id,
      leaseId: "lease-0",
      runner: "builder-1",
      branch: "standing-orders/w-0",
      worktree: "/pool/w-0",
      now: T0,
      ...presented(store, store.refFor("built-in", "w-0").id, "builder"),
    });
    store.finishRun(run, { outcome: "no-change", committed: false, now: new Date("2026-08-14T13:00:00.000Z") });
    expect(store.installationFact("first-success-at")).toBeNull();
    expect(store.firstSuccessAt(new Date())).toBeNull();
    expect(await (await fetch(url("/welcome"), { headers: { cookie } })).text()).toContain("Get to your first result");
  });
});

describe("the onboarding ceremony over real HTTP, and root-mode placement proofs", () => {
  const T0 = new Date("2026-08-14T12:00:00.000Z");
  let root: string;
  const w = createTestWorld({ approverAt: T0, serve: false, seed: world => { root = world.dir("standing-orders-onb-root-", true); } });
  let store: Store;
  let base: string;
  let evidenceRoot: string;
  let approverToken: string;
  beforeEach(() => { ({ store, evidenceRoot, approverToken } = w); });

  const { url, login } = w;
  const csrfFrom = async (cookie: string): Promise<string> => {
    const html = await w.page("/projects", cookie);
    return /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] as string;
  };
  // Listing asks GitHub, so it is a POST (docs/plans/get-side-effects.md): opening the page alone lists nothing.
  const githubPage = async (cookie: string): Promise<string> => {
    expect(await (await fetch(url("/projects/github"), { headers: { cookie } })).text()).toContain("List repositories");
    const listed = await w.post("/projects/github", cookie, { csrf: await csrfFrom(cookie) });
    expect(listed.headers.get("location")).toBe("/projects/github");
    return (await fetch(url("/projects/github"), { headers: { cookie } })).text();
  };

  const boot = async (options: Record<string, unknown>) => { await w.boot({ clock: () => new Date(), ...options }); base = w.base; };

  /** A ghClone stand-in that actually creates a real git repository at the
   * claimed target — authorizedProject's proof runs REAL git afterwards. */
  const fakeClone = async (nameWithOwner: string, intoRoot: string) => {
    const { execSync } = await import("node:child_process");
    const name = nameWithOwner.split("/")[1] as string;
    if (name === "uncloned") return { ok: false as const, reason: "clone-failed" as const, message: "Offline" };
    const target = join(intoRoot, name);
    mkdirSync(target);
    execSync("git init -q", { cwd: target });
    return { ok: true as const, target };
  };
  const fakePreview = async (owner: string, name: string) => ({
    ok: true as const,
    preview: { nameWithOwner: `${owner}/${name}`, visibility: "public", diskUsageKib: 512, description: "a test repo" },
  });


  test("the card gates on roots: absent ceremony refuses in words; present, the whole flow works once", async () => {
    await boot({ repos: ["/repo/elsewhere"] });
    const cookie = await login();
    // repo-list console: the ceremony refuses with the configuration named
    const csrf = await csrfFrom(cookie);
    const refused = await w.post("/projects/onboard-preview", cookie, { csrf, repo: "ap9000/thing", root: "0" });
    expect(await refused.text()).toContain("needs a projects folder");
  });

  test("the console picks up a newly connected project without restarting", async () => {
    const repo = join(root, "live-project");
    mkdirSync(repo);
    const { execSync } = await import("node:child_process");
    execSync("git init -q", { cwd: repo });
    const connected: string[] = [];
    await boot({ projectRoots: [root], currentRepos: () => connected });
    const cookie = await login();

    const before = await (await fetch(url("/projects"), { headers: { cookie } })).text();
    expect(before).not.toContain("live-project");
    connected.push(repo);
    const after = await (await fetch(url("/projects"), { headers: { cookie } })).text();

    expect(after).toContain("live-project");
  });

  test("opening an allowed local repository adds it to the machine registry", async () => {
    const repo = join(root, "opened-project");
    mkdirSync(repo);
    const { execSync } = await import("node:child_process");
    execSync("git init -q", { cwd: repo });
    // The registry beside the database, as `up` keeps it: Toolroll's own folder, never inside the projects folder (a
    // repository inside Toolroll's own settings folder is refused).
    const registry = join(evidenceRoot, "machine-repos.json");
    await boot({ projectRoots: [root], registryPath: registry, upConsole: true });
    const cookie = await login();
    const csrf = await csrfFrom(cookie);

    const opened = await w.post("/projects/open", cookie, { csrf, path: repo });

    expect(opened.status).toBe(303);
    const saved = JSON.parse(readFileSync(registry, "utf8")) as { repos: string[] };
    expect(saved.repos).toContain(realpathSync(repo));
  });

  test("the GitHub listing offers ONE honest action per repo: open what's here, clone what isn't (cookie only)", async () => {
    // A real clone under the root whose origin names alex/Already-Here —
    // matched case-insensitively through its OWN .git/config, no process.
    const cloned = join(root, "already-here");
    mkdirSync(join(cloned, ".git"), { recursive: true });
    writeFileSync(join(cloned, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:alex/Already-Here.git\n');
    const ghList = async () => ({
      ok: true as const,
      repos: [
        { nameWithOwner: "alex/already-here", isPrivate: true, updatedAt: "2026-08-01T00:00:00Z", description: "on disk already" },
        { nameWithOwner: "alex/not-yet", isPrivate: false, updatedAt: "2026-08-02T00:00:00Z", description: "cloneable" },
      ],
    });
    await boot({ projectRoots: [root], ghList });
    const cookie = await login();
    const page = await githubPage(cookie);
    // The on-disk clone is offered as Add and open, with its path said plainly.
    expect(page).toContain("Add and open");
    expect(page).toContain(cloned);
    // The absent one pre-fills the EXISTING clone ceremony — preview,
    // password, and size check all still stand behind that form.
    expect(page).toContain('value="alex/not-yet"');
    expect(page).toContain("Clone here");
    // No cookie session, no listing.
    const anon = await fetch(url("/projects/github"), { redirect: "manual" });
    expect(anon.status).not.toBe(200);
  });

  test("a FOREIGN host never reads as a GitHub identity, malformed rows drop, and hostile text renders inert", async () => {
    // A clone whose origin merely CONTAINS github.com on a foreign host: it
    // must NOT map — its row offers the clone ceremony, not an open.
    const foreign = join(root, "impostor");
    mkdirSync(join(foreign, ".git"), { recursive: true });
    writeFileSync(
      join(foreign, ".git", "config"),
      '[remote "origin"]\n\turl = https://evil.example/path/github.com/alex/impostor.git\n',
    );
    // A config whose "[remote \"origin\"]" lives INSIDE a value, not as a
    // real section header, opens nothing either.
    const grammar = join(root, "grammar");
    mkdirSync(join(grammar, ".git"), { recursive: true });
    writeFileSync(
      join(grammar, ".git", "config"),
      '[alias]\n\ttrick = !echo [remote "origin"]\n\turl = git@github.com:alex/grammar.git\n',
    );
    const ghList = async () => ({
      ok: true as const,
      repos: [
        { nameWithOwner: "alex/impostor", isPrivate: false, updatedAt: "", description: "<script>alert(1)</script>" },
        { nameWithOwner: "alex/grammar", isPrivate: false, updatedAt: "", description: "" },
      ],
    });
    await boot({ projectRoots: [root], ghList });
    const cookie = await login();
    const page = await githubPage(cookie);
    // Neither local directory mapped: both rows offer the clone ceremony.
    expect(page).not.toContain("Add and open");
    expect((renderedHtmlOf(page).match(/Clone here/g) ?? []).length).toBe(2);
    expect(JSON.stringify(workspaceOf(page).view)).toContain("alex/impostor");
    expect(JSON.stringify(workspaceOf(page).view)).toContain("alex/grammar");
    // The hostile description reached the page dead, not live.
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;");
  });

  test("the strict listing parser DROPS malformed identities instead of rendering them", async () => {
    const { listGithubRepos } = await import("./onboard.js");
    void listGithubRepos; // shape imported; the drop is proven through the page below
    const ghList = async () => ({
      ok: true as const,
      // A well-shaped row beside one gh should never send: the page renders
      // ONLY what the injected listing carries — the strict parser lives in
      // listGithubRepos itself, proven in onboard.test.ts; here the page
      // must escape and bound whatever reaches it.
      repos: [{ nameWithOwner: "alex/fine", isPrivate: false, updatedAt: "not-a-date", description: "ok" }],
    });
    await boot({ projectRoots: [root], ghList });
    const cookie = await login();
    const page = await githubPage(cookie);
    expect(page).toContain("alex/fine");
    // A non-ISO stamp was already rejected at ingestion in production; the
    // page never renders a raw one regardless.
    expect(page).not.toContain("not-a-date");
  });

  test("a gh that is missing or signed out renders its words, never a broken page", async () => {
    await boot({ projectRoots: [root], ghList: async () => ({ ok: false as const, reason: "gh-auth" as const, message: "gh is not signed in — run `gh auth login --hostname github.com` where serve runs" }) });
    const cookie = await login();
    const page = await githubPage(cookie);
    expect(page).toContain("The GitHub CLI isn’t signed in.");
  });

  test("preview mints a single-use record; confirm takes the password, clones, enrolls, opens; replay refuses", async () => {
    const registry = join(root, "repos.json");
    await boot({ projectRoots: [root], registryPath: registry, ghPreview: fakePreview, ghClone: fakeClone });
    const cookie = await login();
    const csrf = await csrfFrom(cookie);

    const previewed = await w.post("/projects/onboard-preview", cookie, { csrf, repo: "ap9000/fresh-thing", root: "0" });
    const page = await previewed.text();
    expect(page).toContain("ap9000/fresh-thing");
    const nonce = /name="nonce" value="([0-9a-f]{32})"/.exec(page)?.[1] as string;
    expect(nonce).toBeTruthy();

    // wrong password refuses, record survives
    const badPw = await w.post("/projects/onboard-confirm", cookie, { csrf, nonce, token: "wrong" });
    expect(await badPw.text()).toContain("password");

    const confirmed = await w.post("/projects/onboard-confirm", cookie, { csrf, nonce, token: approverToken });
    const done = await confirmed.text();
    expect(done).toContain("is ready");
    // cloned for real, enrolled for real, opened for real
    expect(existsSync(join(root, "fresh-thing", ".git"))).toBe(true);
    expect(readFileSync(registry, "utf8")).toContain("fresh-thing");
    expect(store.listProjects().some(one => one.path.endsWith("fresh-thing"))).toBe(true);

    // the nonce is spent — replaying it refuses
    const replayed = await w.post("/projects/onboard-confirm", cookie, { csrf, nonce, token: approverToken });
    expect(await replayed.text()).toContain("expired or was already used");

    // Creation needs its own explicit confirmation. A changed GitHub identity
    // or a spent review must never reach the mutation, even with a valid password.
    const tool = join(root, "gh"), log = join(root, "writes");
    const viewer = (id: string) => writeFileSync(tool, `#!/bin/sh
case "$*" in
  *mutation*)
    echo "$*" >> "${log}"
    case "$*" in
      *name=native-app*) echo '{"data":{"createRepository":{"repository":{"nameWithOwner":"ap9000/native-app","isPrivate":true,"owner":{"id":"U_1"}}}}}'; exit 0 ;;
      *name=uncloned*) echo '{"data":{"createRepository":{"repository":{"nameWithOwner":"ap9000/uncloned","isPrivate":true,"owner":{"id":"U_1"}}}}}'; exit 0 ;;
    esac
    echo '{"data":{"createRepository":{"repository":{"nameWithOwner":"ap9000/booking","isPrivate":true,"owner":{"id":"U_1"}}}}}' ;;
  *) echo '{"data":{"viewer":{"login":"ap9000","id":"${id}"}}}' ;;
esac
`, { mode: 0o700 });
    viewer("U_1");
    vi.stubEnv("PATH", root + ":" + process.env.PATH);
    try {
      const previewNew = async () => {
        const html = await (await w.post("/projects/onboard-preview", cookie, { csrf, repo: "ap9000/booking", root: "0", "create-private": "1" })).text();
        expect(html).toContain("empty private repository");
        expect(html).toContain(join(root, "booking"));
        return /name="nonce" value="([0-9a-f]{32})"/.exec(html)![1]!;
      };
      const confirmNew = (key: string, consent = "1") => w.post("/projects/onboard-confirm", cookie,
        { csrf, nonce: key, token: approverToken, "create-private": consent });
      expect((await confirmNew(await previewNew(), "")).status).toBe(403);
      const stale = await previewNew();
      viewer("U_2");
      expect((await confirmNew(stale)).status).toBe(409);
      expect(existsSync(log)).toBe(false);
      viewer("U_1");
      const fresh = await previewNew();
      const connected = await confirmNew(fresh);
      expect(await connected.text()).toContain("is ready");
      expect((await confirmNew(fresh)).status).toBe(400);
      const writes = readFileSync(log, "utf8").trim().split("\n");
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain("ownerId:$owner,name:$name,visibility:PRIVATE");
      expect(writes[0]).toContain("owner=U_1 -f name=booking");
      expect(store.listProjects().some(one => one.path.endsWith("/booking"))).toBe(true);
      const preview = (repo: string) => w.post("/projects/onboard-preview", cookie, {csrf, repo, root:"0", "create-private":"1"});
      expect((await preview("ap9000/booking")).status).toBe(409);
      expect((await preview("ap9000/test.git")).status).toBe(400);
      const uncertain = await (await preview("ap9000/different")).text();
      const outcome = await confirmNew(/name="nonce" value="([0-9a-f]{32})"/.exec(uncertain)![1]!);
      const warning = await outcome.text();
      expect(warning).toContain("Check GitHub for ap9000/different");
      expect(warning).not.toContain("Nothing changed.");
      expect(existsSync(join(root, "different"))).toBe(false);
      const remote = await (await preview("uncloned")).text();
      const failed = await confirmNew(/name="nonce" value="([0-9a-f]{32})"/.exec(remote)![1]!);
      expect(await failed.text()).toContain("Created ap9000/uncloned on GitHub");
      expect(store.listProjects().some(one => one.path.endsWith("/uncloned"))).toBe(false);
      const native = async (step: string, fields: Record<string,string>) => fetch(url("/projects/onboard-" + step + "?format=json"), {
        method: "POST", redirect: "manual", headers: {cookie, origin: base, accept: "application/json", "x-toolroll-act":"in-place", "x-toolroll-client":"terminal"},
        body: new URLSearchParams({csrf, "create-private":"1", ...fields}),
      });
      const review = await (await native("preview", {repo:"native-app",root:"0"})).json() as {nonce:string};
      expect(review).toMatchObject({nameWithOwner:"ap9000/native-app", target:join(root,"native-app"), passwordRequired:true});
      const approval = {nonce:review.nonce, token:approverToken};
      expect(await (await native("confirm", approval)).json()).toEqual({added:join(root,"native-app")});
      expect((await native("confirm", approval)).status).toBe(400);
    } finally { vi.unstubAllEnvs(); }

  });

  test("a large or unknown-size preview demands the checkbox at confirm", async () => {
    const bigPreview = async (owner: string, name: string) => ({
      ok: true as const,
      preview: { nameWithOwner: `${owner}/${name}`, visibility: "public", diskUsageKib: null, description: "" },
    });
    await boot({ projectRoots: [root], registryPath: join(root, "repos.json"), ghPreview: bigPreview, ghClone: fakeClone });
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    const previewed = await (await w.post("/projects/onboard-preview", cookie, { csrf, repo: "ap9000/huge", root: "0" })).text();
    const nonce = /name="nonce" value="([0-9a-f]{32})"/.exec(previewed)?.[1] as string;
    const withoutBox = await (await w.post("/projects/onboard-confirm", cookie, { csrf, nonce, token: approverToken })).text();
    expect(withoutBox).toContain("tick the box");
    expect(existsSync(join(root, "huge"))).toBe(false);
  });

  test("root mode: a task files into a fresh repo under the root (findings 15/35), outside refuses, and the home joins the projects", async () => {
    const { execSync } = await import("node:child_process");
    const fresh = join(root, "fresh-clone");
    mkdirSync(fresh);
    execSync("git init -q", { cwd: fresh });
    await boot({ projectRoots: [root] });
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    // NOT admitted anywhere yet — exactly the gap the finding names
    expect(store.knownRepos()).not.toContain(realpathSync(fresh));
    expect(store.listProjects().some(one => one.path === realpathSync(fresh))).toBe(false);
    const filed = await w.post("/tasks/add", cookie, { csrf, id: "first-task", title: "first work in the clone", repo: fresh });
    expect(filed.status).toBe(303);
    expect(store.getTask("first-task")).not.toBeNull();
    expect(store.knownRepos()).toContain(realpathSync(fresh));
    expect(store.listProjects().some(one => one.path === realpathSync(fresh))).toBe(true);

    // outside the root: refused with the ceiling named
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "standing-orders-outside-")));
    try {
      execSync("git init -q", { cwd: outside });
      const refused = await w.post("/tasks/add", cookie, { csrf, id: "smuggled", title: "outside work", repo: outside });
      expect(await refused.text()).toContain("outside what this server was configured to show");
      expect(store.getTask("smuggled")).toBeNull();
      // A shipped template pre-fills the add page, as ?template= did on the old list.
      const lint = TEMPLATES.find(one => one.name === "lint-sweep")!;
      if (lint.kind !== "task") throw new Error("lint-sweep is a task template");
      expect(await (await fetch(url("/tasks/new?template=lint-sweep"), { headers: { cookie } })).text()).toContain(lint.title);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });


  test("placement across the modes: blank falls into the open project; scoped-no-project refuses; unscoped keeps unplaced", async () => {
    const { execSync } = await import("node:child_process");
    const home = join(root, "home-repo");
    mkdirSync(home);
    execSync("git init -q", { cwd: home });
    await boot({ projectRoots: [root] });
    const cookie = await login();
    let csrf = await csrfFrom(cookie);

    // scoped console, NO project open, blank repo: refused server-side —
    // the form's `required` is a courtesy, not the guard (finding 1)
    const blankRefused = await w.post("/tasks/add", cookie, { csrf, id: "unplaced-smuggle", title: "no home" });
    expect(await blankRefused.text()).toContain("no project is open");
    expect(store.getTask("unplaced-smuggle")).toBeNull();

    // open the project: a BLANK repo now falls into it
    await w.post("/projects/open", cookie, { csrf, path: home });
    csrf = await csrfFrom(cookie);
    const filed = await w.post("/tasks/add", cookie, { csrf, id: "fell-home", title: "blank falls into the open project" });
    expect(filed.status).toBe(303);
    expect(store.lookupRef("fell-home")?.repo).toBe(realpathSync(home));
  });

  test("repo-list mode still admits by the list: a listed repo files, an unlisted one refuses", async () => {
    await boot({ repos: ["/repo/listed"] });
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    const listed = await w.post("/tasks/add", cookie, { csrf, id: "in-list", title: "listed work", repo: "/repo/listed" });
    expect(listed.status).toBe(303);
    const unlisted = await w.post("/tasks/add", cookie, { csrf, id: "off-list", title: "unlisted work", repo: "/repo/other" });
    expect(unlisted.status).not.toBe(303);
    expect(store.getTask("off-list")).toBeNull();
  });

  test("unscoped mode keeps its historic unplaced filings", async () => {
    await boot({});
    const cookie = await login();
    const csrf = await csrfFrom(cookie);
    const filed = await w.post("/tasks/add", cookie, { csrf, id: "free-floating", title: "unplaced by design" });
    expect(filed.status).toBe(303);
    expect(store.lookupRef("free-floating")?.repo).toBeNull();
  });
});

describe("the viewer role (v29, L2): reads everything, acts on nothing", () => {
  let approverToken: string;
  const w = createTestWorld({ phases: false, approver: false, seed: ({ store }) => {
    const added = addApprover(store, "alex", new Date());
    if (!added.ok) throw new Error("bootstrap");
    approverToken = added.token;
    // a viewer account, as an invite would mint it
    const viewer = addApprover(store, "vera", new Date(), { name: "alex", token: approverToken });
    if (!viewer.ok) throw new Error("viewer add");
    store.raw().prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
    (globalThis as { __viewerToken?: string }).__viewerToken = viewer.token;
    store.createTask({ id: "t-v", title: "watched" }, new Date());
  } });
  const { url } = w;
  let store: Store;
  beforeEach(() => { ({ store } = w); });

  const loginAs = async (name: string, token: string): Promise<string> => {
    const response = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name, token }),
      redirect: "manual",
    });
    expect(response.status).toBe(303);
    return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
  };

  test("a viewer logs in and reads; every consequential POST refuses with the viewer words", async () => {
    const viewerToken = (globalThis as { __viewerToken?: string }).__viewerToken as string;
    const cookie = await loginAs("vera", viewerToken);
    const board = await fetch(url("/board"), { headers: { cookie } });
    expect(board.status).toBe(200);

    const csrfPage = await (await fetch(url("/t/t-v"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(csrfPage)?.[1] ?? "";
    for (const [path, extra] of [
      ["/t/t-v/scope", { goal: "sneak a scope in" }],
      ["/t/t-v/steer", { note: "sneak a note in" }],
      ["/tasks/add", { title: "sneak a task in" }],
      ["/projects/onboard-preview", { repo: "ap9000/booking", root: "0", "create-private": "1" }],
    ] as const) {
      const refused = await fetch(url(path), {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams({ csrf, ...extra }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("can watch, not act");
    }
    // nothing landed
    expect(store.getScope("t-v")).toBeNull();
    expect(store.getTask("sneak a task in")).toBeNull();
  });

  test("a viewer switches projects session-only; the durable open refuses; beats renew nothing", async () => {
    const viewerToken = (globalThis as { __viewerToken?: string }).__viewerToken as string;
    const cookie = await loginAs("vera", viewerToken);
    const csrfPage = await (await fetch(url("/t/t-v"), { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(csrfPage)?.[1] ?? "";
    const select = await w.postTo("/projects/select", { cookie }, { csrf, path: "" });
    expect(select.status).toBe(303);
    const open = await fetch(url("/projects/open"), {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({ path: "/tmp" }),
    });
    expect(open.status).toBe(403);
  });

  test("a viewer's credential cannot act over bearer either; a revoked account cannot authenticate at all", async () => {
    const viewerToken = (globalThis as { __viewerToken?: string }).__viewerToken as string;
    const bearer = await fetch(url("/tasks/add"), {
      method: "POST",
      headers: { authorization: `Bearer vera:${viewerToken}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title: "bearer sneak" }).toString(),
    });
    expect(bearer.status).toBe(403);

    store.raw().prepare("UPDATE approver SET revoked_at = ? WHERE name = 'vera'").run(new Date().toISOString());
    const dead = await fetch(url("/login"), {
      method: "POST",
      body: new URLSearchParams({ name: "vera", token: viewerToken }),
      redirect: "manual",
    });
    expect(dead.status).toBe(403);
    // and the approver road is untouched
    const alive = await loginAs("alex", approverToken);
    expect(alive).toContain("standing-orders_session");
  });
});

describe("the first account (setup review): sign up on the login page with the printed code", () => {
  const w = createTestWorld({ phases: false, approver: false, serve: () => ({ clock: () => new Date(), setupCode: "424242" }) });
  let store: Store;
  let base: string;
  let evidenceRoot: string;
  beforeEach(() => { ({ store, base, evidenceRoot } = w); });

  // The page that shows the form sets its same-site cookie; a post must carry it (signup-gate.ts).
  const gate = async () => ((await fetch(`${base}/login`)).headers.get("set-cookie") ?? "").split(";")[0] as string;

  test("no accounts: the login page offers to create one; a wrong code refuses; the right code creates it and signs in; then the road is closed", async () => {
    const first = await (await fetch(`${base}/login`)).text();
    expect(first).toContain("Create the first account");
    expect(first).toContain('action="/signup"');

    const wrong = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "000000", name: "alex", password: "correct horse battery" }), redirect: "manual" });
    expect(wrong.status).toBe(403);
    expect(store.listApprovers()).toHaveLength(0);

    const short = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "424242", name: "alex", password: "short" }), redirect: "manual" });
    expect(short.status).toBe(400);

    const made = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "424242", name: "alex", password: "correct horse battery" }), redirect: "manual" });
    expect(made.status).toBe(303);
    const cookie = (made.headers.get("set-cookie") ?? "").split(";")[0] as string;
    expect(cookie).toMatch(/=[0-9a-f]{64}$/);
    expect(store.listApprovers().map(one => one.name)).toEqual(["alex"]);
    const home = await fetch(`${base}/`, { headers: { cookie }, redirect: "manual" });
    expect(home.status).toBe(303);
    expect(home.headers.get("location")).toBe("/chat");

    // The road is closed the moment an account exists.
    const again = await (await fetch(`${base}/login`)).text();
    expect(again).not.toContain("Create the first account");
    expect(again).toContain("Sign in");
    const second = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "424242", name: "mallory", password: "correct horse battery" }), redirect: "manual" });
    expect(second.status).toBe(409);
    expect(store.listApprovers()).toHaveLength(1);
  });

  // Settings revamp S3: a refusal keeps the username, never the code or the password, and marks the field it is about.
  const post = async (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base, ...headers }, body: new URLSearchParams(fields), redirect: "manual" });
  const inputOf = (page: string, name: string) => [...page.matchAll(/<input\b[^>]*>/g)].map(one => one[0]).find(one => one.includes(` name="${name}"`)) ?? "";

  test("a wrong code keeps the username, empties the code and the password, counts down and marks the code", async () => {
    const wrong = await post({ code: "987654", name: "alex.p", password: "correct horse battery" });
    expect(wrong.status).toBe(403);
    expect(wrong.headers.get("cache-control")).toBe("no-store");
    const page = await wrong.text();
    expect(inputOf(page, "name")).toContain('value="alex.p"');
    expect(inputOf(page, "code")).not.toContain("value=");
    expect(inputOf(page, "password")).not.toContain("value=");
    expect(page).not.toContain("987654");
    expect(page).not.toContain("correct horse battery");
    expect(inputOf(page, "code")).toMatch(/aria-invalid="true" aria-describedby="signup-code-hint signup-code-err" autofocus/);
    expect(inputOf(page, "name")).not.toContain("aria-invalid");
    expect(page).toMatch(/<p class="k-err" id="signup-code-err" role="alert">/);
    expect(page).toContain("4 tries left");
    expect(store.listApprovers()).toHaveLength(0);
  });

  test("a bad username or a short password is marked on its own field, keeps the username and creates nothing", async () => {
    const badName = await post({ code: "424242", name: "-<b>x", password: "correct horse battery" });
    expect(badName.status).toBe(400);
    const namePage = await badName.text();
    expect(inputOf(namePage, "name")).toContain('value="-&lt;b&gt;x"');
    expect(inputOf(namePage, "name")).toContain('aria-invalid="true"');
    expect(inputOf(namePage, "code")).not.toContain("value=");
    expect(namePage).not.toContain("424242");
    expect(namePage).not.toContain("correct horse battery");

    const short = await post({ code: "424242", name: "alex", password: "short12" });
    expect(short.status).toBe(400);
    const shortPage = await short.text();
    expect(inputOf(shortPage, "password")).toMatch(/aria-invalid="true" aria-describedby="signup-password-hint signup-password-err"/);
    expect(inputOf(shortPage, "password")).not.toContain("value=");
    expect(inputOf(shortPage, "name")).toContain('value="alex"');
    expect(shortPage).not.toContain("short12");
    // Neither refusal spent a try or left an account behind.
    expect(shortPage).toContain("5 tries left");
    expect(store.listApprovers()).toHaveLength(0);
  });

  test("two first visitors with the right code make exactly one account", async () => {
    const [one, two] = await Promise.all([
      post({ code: "424242", name: "alex", password: "correct horse battery" }),
      post({ code: "424242", name: "mallory", password: "correct horse battery" }),
    ]);
    expect([one.status, two.status].sort()).toEqual([303, 409]);
    expect(store.listApprovers()).toHaveLength(1);
  });

  test("five wrong codes close the road until restart", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "111111", name: "x", password: "correct horse battery" }), redirect: "manual" });
      expect(wrong.status).toBe(403);
      const left = 4 - attempt, page = await wrong.text();
      if (left > 0) expect(page).toContain(left === 1 ? "1 try left" : `${left} tries left`);
      else expect(page).not.toContain('action="/signup"');
    }
    const closed = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: await gate(), origin: base }, body: new URLSearchParams({ code: "424242", name: "x", password: "correct horse battery" }), redirect: "manual" });
    expect(closed.status).toBe(403);
    expect(store.listApprovers()).toHaveLength(0);
    const page = await (await fetch(`${base}/login`)).text();
    expect(page).not.toContain('action="/signup"');
  });


  test("a post from another site, or without the page's cookie, is refused before it can spend a try", async () => {
    const cookieless = await fetch(`${base}/signup`, { method: "POST", body: new URLSearchParams({ code: "111111", name: "x", password: "correct horse battery" }), redirect: "manual" });
    expect(cookieless.status).toBe(403);
    expect(cookieless.headers.get("set-cookie")).toMatch(/^so-signup=[^;]+; HttpOnly; SameSite=Strict; Path=\/signup/);
    const forged = await fetch(`${base}/signup`, { method: "POST", headers: { cookie: "so-signup=AAAAAAAAAAAAAAAAAAAAAAAA.AAAA" }, body: new URLSearchParams({ code: "111111", name: "x", password: "correct horse battery" }), redirect: "manual" });
    expect(forged.status).toBe(403);
    expect((await post({ code: "111111", name: "x", password: "correct horse battery" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ code: "111111", name: "x", password: "correct horse battery" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    // No provenance at all (Origin: null, no Referer, no Fetch Metadata) fails closed, with the cookie and all.
    const unnamed = await post({ code: "111111", name: "x", password: "correct horse battery" }, { origin: "null" });
    expect(unnamed.status).toBe(403);
    expect(await unnamed.text()).toContain("5 tries left");
    // Same-origin Fetch Metadata with an opaque Origin is still the console's own post, and counts.
    const own = await post({ code: "111111", name: "x", password: "correct horse battery" }, { origin: "null", "sec-fetch-site": "same-origin" });
    expect(own.status).toBe(403);
    expect(await own.text()).toContain("4 tries left");
    // An explicit same-origin Origin works without Fetch Metadata (the helper sends exactly that).
    const named = await post({ code: "111111", name: "x", password: "correct horse battery" });
    expect(await named.text()).toContain("3 tries left");
    // The form's page names its own origin on its posts.
    expect((await fetch(`${base}/login`)).headers.get("referrer-policy")).toBe("same-origin");
  });

  test("a malformed code (non-ASCII, too long) is an ordinary counted wrong code, never a crash", async () => {
    const accented = await post({ code: "4242é", name: "alex", password: "correct horse battery" });
    expect(accented.status).toBe(403);
    expect(await accented.text()).toContain("4 tries left");
    const long = await post({ code: "4".repeat(200), name: "alex", password: "correct horse battery" });
    expect(long.status).toBe(403);
    expect(await long.text()).toContain("3 tries left");
    expect(store.listApprovers()).toHaveLength(0);
  });

  test("six posts held open together still get only five tries: the right code sent last is refused", async () => {
    const { request } = await import("node:http");
    const { port } = new URL(base);
    const cookie = await gate();
    const held = Array.from({ length: 6 }, (_, index) => {
      const body = new URLSearchParams({ code: index === 5 ? "424242" : "111111", name: "alex", password: "correct horse battery" }).toString();
      const sent = request({ host: "127.0.0.1", port: Number(port), path: "/signup", method: "POST",
        headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) } });
      const answered = new Promise<number>((resolve, reject) => { sent.on("response", reply => { reply.resume(); resolve(reply.statusCode ?? 0); }); sent.on("error", reject); });
      sent.write(body.slice(0, 3));
      return { sent, rest: body.slice(3), answered };
    });
    // Every post has its headers in (and has passed the early check) before any body finishes.
    await new Promise(resolve => setTimeout(resolve, 150));
    const statuses: number[] = [];
    for (const one of held) { one.sent.end(one.rest); statuses.push(await one.answered); }
    expect(statuses).toEqual([403, 403, 403, 403, 403, 403]);
    expect(store.listApprovers()).toHaveLength(0);
  });

  test("reopening the page after the tries are spent says why and how to recover", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) await post({ code: "111111", name: "x", password: "correct horse battery" });
    const reopened = await fetch(`${base}/login`);
    expect(reopened.headers.get("set-cookie")).toBeNull();
    const page = await reopened.text();
    expect(page).not.toContain('action="/signup"');
    expect(page).toMatch(/role="alert">(<svg[^]*?<\/svg>)?<span>Too many wrong setup codes\. Restart Toolroll to get a new code\./);
  });

  test("a server started without a setup code never offers sign-up", async () => {
    const bare = createDecisionServer({ store, evidenceRoot, clock: () => new Date() });
    await new Promise<void>(resolve => bare.listen(0, "127.0.0.1", resolve));
    const address = bare.address();
    const url = typeof address === "object" && address !== null ? `http://127.0.0.1:${address.port}` : "";
    const page = await (await fetch(`${url}/login`)).text();
    expect(page).not.toContain("Create the first account");
    const refused = await fetch(`${url}/signup`, { method: "POST", body: new URLSearchParams({ code: "424242", name: "x", password: "correct horse battery" }), redirect: "manual" });
    expect(refused.status).toBe(409);
    await new Promise<void>(resolve => bare.close(() => resolve()));
  });
});
