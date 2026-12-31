/**
 * Slice B item 8: Billing choice (subscription or metered) in Check agent (`POST /engine/agents/attest` and
 * Settings -> Models) plus budget-refusal recovery in the console.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { GEMINI_NEON } from "./model-choices.js";
import { setOwnerMode } from "./owner-mode.js";
import { hashPassword } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { serverRequest } from "../test/server-request.js";

const NOW = new Date("2026-12-04T16:00:00.000Z");

let dir = "";
let repo = "";
let store: Store;
const password = "owner-password-1";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-billing-ui-")));
  repo = join(dir, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# shop\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  store = openStore(join(dir, "orders.db"));
  expect(store.bootstrapApproverIfNone("alex", hashPassword(password), NOW)).toEqual({ ok: true });
  store.upsertProject(repo, "shop", NOW);
  store.saveRunner(
    {
      name: "laptop",
      host: "here",
      capacity: 2,
      repos: [repo],
      agents: [],
      registeredAt: NOW.toISOString(),
      heartbeatAt: NOW.toISOString(),
      retiredAt: null,
    },
    "0".repeat(64),
  );
  setOwnerMode(store, "fast", "alex", NOW);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function startConsole(opts: { browserKey?: boolean } = {}) {
  const server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    repos: [repo],
    localRunner: "laptop",
    configDir: join(dir, "config"),
    ...(opts.browserKey === true ? { browserKey: true } : { allowedHosts: ["127.0.0.1:4180"] }),
  } as Parameters<typeof createDecisionServer>[0]);
  if (opts.browserKey === true) {
    server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 4180 });
  }
  const login = await serverRequest(
    server,
    "/login",
    { origin: "http://127.0.0.1:4180", host: "127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" },
    { method: "POST", body: new URLSearchParams({ name: "alex", token: password }).toString() },
  );
  const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  const deliveredMatch = /var d=(\{.*?\});try/.exec(login.body)?.[1];
  const delivered = deliveredMatch === undefined ? null : (JSON.parse((JSON.parse(deliveredMatch) as { value: string }).value) as { epoch: string; key: string });
  const modelsPage = await serverRequest(server, "/settings/models", { host: "127.0.0.1:4180", cookie });
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(modelsPage.body)![1]!;
  return {
    server,
    cookie,
    csrf,
    mutationKey: delivered?.key ?? null,
    modelsPage,
    postAttest: (fields: Record<string, string>, extraHeaders: Record<string, string> = {}) =>
      serverRequest(
        server,
        "/engine/agents/attest",
        { origin: "http://127.0.0.1:4180", host: "127.0.0.1:4180", cookie, "content-type": "application/x-www-form-urlencoded", ...extraHeaders },
        { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() },
      ),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

describe("Billing in Check agent (B8)", () => {
  test("Settings -> Models exposes Check agent with Subscription/Metered choice and no password in fast mode", async () => {
    const app = await startConsole();
    try {
      expect(app.modelsPage.status).toBe(200);
      expect(app.modelsPage.body).toContain("Check agent");
      expect(app.modelsPage.body).toContain("Subscription");
      expect(app.modelsPage.body).toContain("No dollar cap needed");
      expect(app.modelsPage.body).toContain("Metered");
      expect(app.modelsPage.body).toContain('"needsPassword":false');
    } finally {
      await app.close();
    }
  });

  test("metered check refuses under a per-run dollar cap with console recovery; switching to Subscription needs no dollar cap and succeeds", async () => {
    store.setSpendDefaults({ buildPerRunMicrousd: 5_000_000 }, "alex", NOW);
    const app = await startConsole();
    try {
      const refused = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "metered",
      });
      expect(refused.status).toBe(409);
      const body = JSON.parse(refused.body) as { ok: boolean; error: string; recovery: { switchBilling: string; spendHref: string } };
      expect(body).toMatchObject({
        ok: false,
        error: expect.stringContaining("per-run dollar cap"),
        recovery: { switchBilling: "subscription", spendHref: "/spend" },
      });
      expect(store.acpCheck(1)).toBeNull();

      // Recovery: switch the same model to Subscription -> needs no dollar cap and queues the check.
      const ok = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "subscription",
      });
      expect(ok.status).toBe(200);
      const okBody = JSON.parse(ok.body) as { ok: boolean; id: number; billing: string };
      expect(okBody).toMatchObject({ ok: true, billing: "subscription" });
      expect(store.agentFor("antigravity", GEMINI_NEON, "laptop").billing).toBe("subscription");
      expect(store.acpCheck(okBody.id)).toMatchObject({ provider: "antigravity", model: GEMINI_NEON, runner: "laptop", repo, state: "pending" });
      const repeat = await app.postAttest({ provider: "antigravity", model: GEMINI_NEON, runner: "laptop", repo, billing: "metered" });
      expect(repeat.status).toBe(409);
      expect(JSON.parse(repeat.body).error).toContain("already in progress");
      expect(store.agentFor("antigravity", GEMINI_NEON, "laptop").billing).toBe("subscription");
      expect(store.acpChecksFor("antigravity")).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  test("hard monthly budget holds metered check with recovery, while Subscription check passes under the same budget", async () => {
    store.setBudget({ scope: "installation", key: "installation", limitMicrousd: 1_000_000, hardStop: true }, "alex", NOW);
    const app = await startConsole();
    try {
      const refused = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "metered",
      });
      expect(refused.status).toBe(409);
      expect(JSON.parse(refused.body)).toMatchObject({
        ok: false,
        error: expect.stringContaining("monthly budget"),
        recovery: { switchBilling: "subscription", spendHref: "/spend" },
      });

      const ok = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "subscription",
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toMatchObject({ ok: true, billing: "subscription" });
    } finally {
      await app.close();
    }
  });

  test("secure mode still requires password for Check agent and marks needsPassword=true", async () => {
    setOwnerMode(store, "secure", "alex", NOW);
    const app = await startConsole();
    try {
      expect(app.modelsPage.body).toContain('"needsPassword":true');
      const denied = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "subscription",
        password: "",
      });
      expect(denied.status).toBe(403);
      expect(store.agentFor("antigravity", GEMINI_NEON, "laptop").billing).toBe("api-key");

      const allowed = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "subscription",
        password,
      });
      expect(allowed.status).toBe(200);
      expect(store.agentFor("antigravity", GEMINI_NEON, "laptop").billing).toBe("subscription");
    } finally {
      await app.close();
    }
  });

  test("Finding 10: Check agent uses keyed(...) helper and succeeds with mutation key on protected local install (including subscription recovery)", async () => {
    // Source contract: CheckAgentSection uses keyed(...) for both normal Check agent and subscription recovery.
    const viewSource = readFileSync(new URL("./browser/views/settings-pages-view.tsx", import.meta.url), "utf8");
    const checkSection = viewSource.slice(viewSource.indexOf("function CheckAgentSection"));
    expect(checkSection).toContain('headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" })');

    store.setSpendDefaults({ buildPerRunMicrousd: 5_000_000 }, "alex", NOW);
    const app = await startConsole({ browserKey: true });
    try {
      const mutationKey = app.mutationKey ?? "";
      expect(mutationKey).not.toBe("");

      // Without x-toolroll-key header, the browser mutation gate rejects with 403!
      const unkeyed = await app.postAttest({
        provider: "antigravity",
        model: GEMINI_NEON,
        runner: "laptop",
        repo,
        billing: "subscription",
      });
      expect(unkeyed.status).toBe(403);

      // With x-toolroll-key (as keyed(...) sends), metered hits 409 recovery, and Subscription recovery succeeds (200)!
      const metered = await app.postAttest(
        { provider: "antigravity", model: GEMINI_NEON, runner: "laptop", repo, billing: "metered" },
        { "x-toolroll-key": mutationKey },
      );
      expect(metered.status).toBe(409);
      const recovered = await app.postAttest(
        { provider: "antigravity", model: GEMINI_NEON, runner: "laptop", repo, billing: "subscription" },
        { "x-toolroll-key": mutationKey },
      );
      expect(recovered.status).toBe(200);
      expect(JSON.parse(recovered.body)).toMatchObject({ ok: true, billing: "subscription" });
    } finally {
      await app.close();
    }
  });
});
