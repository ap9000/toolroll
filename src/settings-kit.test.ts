/**
 * The settings kit and its proof inventory (docs/plans/settings-revamp.md §4, S2), as contract tables:
 * - every inventory row agrees with its form contract (console-api.ts) and the route table (role, step-up scope), and
 *   every settings step-up route has a row;
 * - React <StepUpField> / stepUpReady renders each row's own proof field — named as its handler reads it — and
 *   nothing for a CSRF-only row; Passwordless leaves only a step-up field out; SSO keeps typed-only proof fields;
 * - over HTTP, one row of each kind: Passwordless stands in for a step-up only, never for a credential or typed act.
 */
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FastOwnerActsContext, FormToken, LocalStepUpContext, Passwordless, ReauthProof, StepUpContext, StepUpField, isTypedOnlyProof, stepUpReady } from "./browser/ui/post-form.js";
import { CONSOLE_FORMS } from "./contracts/console-api.js";
import { FAST_OWNER_ACTS, setOwnerMode } from "./owner-mode.js";
import { passwordlessOn } from "./passwordless.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { matchRoute, ROUTES } from "./server/route-table.js";
import { PROOF_INVENTORY, proofRow } from "./settings-proofs.js";
import { openStore, type Store } from "./store.js";
import { serverRequest } from "../test/server-request.js";
import { T0 } from "../test/serve-kit.js";

const GUARD = CONSOLE_FORMS.mutationGuard.fields;

function renderProofField(id: string, options: { passwordless?: boolean; fastActs?: ReadonlySet<string>; stepUp?: { label: string; fresh: boolean; confirmHref: string }; localStepUp?: string } = {}): string {
  const row = proofRow(id);
  if (row.field === null) return "";
  return renderToStaticMarkup(
    createElement(FormToken.Provider, { value: "c-1" },
      createElement(Passwordless.Provider, { value: options.passwordless === true },
        createElement(FastOwnerActsContext.Provider, { value: options.fastActs ?? new Set() },
          createElement(StepUpContext.Provider, { value: options.stepUp },
            createElement(LocalStepUpContext.Provider, { value: options.localStepUp },
              createElement(StepUpField, { proof: id, value: "", onChange: () => {}, id: `f-${id}`, label: "Your password" }),
            ),
          ),
        ),
      ),
    ),
  );
}

describe("the proof inventory agrees with the handlers' contracts", () => {
  test.each(PROOF_INVENTORY.map(row => [row.id, row] as const))("%s", (_id, row) => {
    const fields = CONSOLE_FORMS[row.form].fields;
    if (row.field !== null) expect(fields).toContain(row.field);
    expect(row.proof === "none").toBe(row.field === null);
    for (const secret of row.secrets) expect(fields).toContain(secret);
    for (const term of row.terms) expect([...fields, ...GUARD]).toContain(term);
    expect(row.passwordless).toBe(row.proof === "none" ? "n/a" : row.proof === "step-up" ? "accepted" : "refused");
    expect(row.sso).toBe(row.proof === "none" ? "n/a" : row.proof === "step-up" || row.proof === "credential" ? "accepted" : "refused");
    for (const path of row.routes) {
      const route = matchRoute("POST", path, "console");
      expect(route, path).not.toBeNull();
      expect(route!.role, path).toBe(row.role);
      expect(route!.callers).toContain("cookie");
      if (row.proof !== "none" && row.when === undefined) expect(route!.scope, path).toBe("step-up");
    }
  });

  test("rows that share a route are exact variants; every settings step-up route has a row", () => {
    const routes = [...new Set(PROOF_INVENTORY.flatMap(row => row.routes))];
    for (const route of routes) {
      const variants = PROOF_INVENTORY.filter(row => row.routes.includes(route));
      expect(variants.filter(row => row.select === undefined && row.explicit === undefined).length, route).toBeLessThanOrEqual(1);
      const selects = variants.flatMap(row => row.select === undefined ? [] : [`${row.select.field}=${row.select.value}`]);
      expect(new Set(selects).size, route).toBe(selects.length);
      for (const row of variants) if (row.select !== undefined) expect(row.terms, row.id).toContain(row.select.field);
    }
    const elsewhere = new Set(["/settings/telegram/retry", "/mode/confirm", "/settings/project/concurrency"]);
    const stepUps = ROUTES.filter(one => one.method === "POST" && one.stage === "console" && one.scope === "step-up"
      && /^\^\\\/(settings|people|mode|control|spend|push|chat\\\/config)/.test(one.pattern)).map(one => one.sample);
    expect(stepUps.length).toBeGreaterThan(40);
    const missing = stepUps.filter(path => !routes.includes(path) && !elsewhere.has(path));
    expect(missing).toEqual([]);
  });

  const HANDLER_PINS: Record<string, { file: string; pins: RegExp[] }> = {
    "mode-sign": { file: "server/settings.ts", pins: [/if \(!\(body\.get\("chat-approve"\) === "1" \|\| body\.get\("repair-auto"\) === "1" \? authenticateCredential\(who, token\) : authenticateApprover\(who, token\)\)\.ok\)/, /const fixedExpiry = body\.get\("expiry"\)/, /consumeApprovalNonce\(nonce, who\.name, "mode-sign", `\$\{project\}:\$\{body\.get\("digest"\) \?\? ""\}`\)/] },
    "project-check-access-widen": { file: "server/settings.ts", pins: [/if \(widening && \(proved\.method !== "password-now" \|\| !store\.isInstanceOperator\(who\.name\)\)\)/] },
    "storage-clean": { file: "server/settings.ts", pins: [/if \(body\.get\("preview"\) !== previewDigest\(plan\)\)/] },
    "pull-requests-on": { file: "server/settings.ts", pins: [/if \(checked\.plan\.githubRepo !== body\.get\("github"\) \|\| checked\.plan\.base !== body\.get\("base"\)\)/] },
    "project-setup": { file: "server/settings.ts", pins: [/consumeApprovalNonce\(body\.get\("nonce"\) \?\? "", who\.name, nonceKey, body\.get\("fingerprint"\) \?\? ""\)\) return refuse\(response, who, 409, "This setup preview expired/, /provider: body\.get\("provider"\) \?\? "", model: body\.get\("model"\) \?\? "", command: body\.get\("command"\) \?\? "", seconds: body\.get\("seconds"\)/] },
    "chat-approval-save": { file: "server/settings.ts", pins: [/consumeApprovalNonce\(body\.get\("nonce"\) \?\? "", who\.name, "chat-approval", body\.get\("digest"\) \?\? ""\)/, /const proved = authenticateAccount\(store, who\.name, body\.get\("token"\) \?\? ""\);/] },
    "telegram-pair": { file: "server/settings.ts", pins: [/const pairingIdentity = authenticateAccount\(store, who\.name, body\.get\("password"\) \?\? ""\);/] },
    "push-subscribe": { file: "server/chat.ts", pins: [/const password = body\.get\("token"\) \?\? "";\n\s*if \(password === "" \|\| !authenticateApprover\(who, password\)\.ok\)/] },
    "lead-config": { file: "server/chat.ts", pins: [/const password = body\.get\("token"\) \?\? "";\n\s*if \(password === "" \|\| !authenticateApprover\(who, password\)\.ok\)/] },
    "models-apply": { file: "server/settings.ts", pins: [/expected: \{ state: body\.get\("digest"\) \?\? "", change: body\.get\("change"\) \?\? "" \}/] },
    "tools-connect": { file: "server/settings.ts", pins: [/const shown = body\.get\("shown"\) \?\? "";\n\s*if \(shown !== repo\)/] },
    "project-live-view": { file: "server/settings.ts", pins: [/consumeApprovalNonce\(body\.get\("nonce"\) \?\? "", who\.name, LIVE_VIEW_CONSENT/] },
  };
  test.each(Object.entries(HANDLER_PINS))("%s: its handler decides what the row says", (id, { file, pins }) => {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    for (const pin of pins) expect(source).toMatch(pin);
    expect(proofRow(id).id).toBe(id);
  });

  test("every term a settings handler checks a post against is required by some row", () => {
    const source = ["server/settings.ts", "server/people-tokens.ts"].map(file => readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");
    const checked = new Set([...source.matchAll(/consumeApprovalNonce\(body\.get\("([a-z-]+)"\)[^\n]*?body\.get\("([a-z-]+)"\)|!== body\.get\("([a-z-]+)"\)|body\.get\("([a-z-]+)"\)(?: \?\? "")?\)? !==/g)]
      .flatMap(m => [m[1], m[2], m[3], m[4]]).filter((one): one is string => one !== undefined));
    for (const choice of ["confirm-open", "pings", "repo"]) checked.delete(choice);
    for (const own of ["csrf", "again"]) checked.delete(own);
    const required = new Set(PROOF_INVENTORY.flatMap(row => row.terms));
    expect([...checked].filter(field => !required.has(field))).toEqual([]);
    expect(checked).toContain("preview");
    expect(checked).toContain("github");
  });
});

describe("React StepUpField enforces each proof row's contract", () => {
  test.each(PROOF_INVENTORY.map(row => [row.id, row] as const))("%s", (_id, row) => {
    const rendered = renderProofField(row.id);
    if (row.field === null) {
      expect(rendered).toBe("");
    } else {
      expect(rendered).toContain(`name="${row.field}"`);
      expect(rendered).toContain('type="password"');
      expect(rendered).toMatch(/autocomplete="current-password"/i);
      expect(rendered).not.toMatch(/value="[^"]+"/);
      const passwordless = renderProofField(row.id, { passwordless: true });
      expect(passwordless.includes(`name="${row.field}"`)).toBe(row.proof !== "step-up");
      const sso = renderProofField(row.id, { stepUp: { label: "Okta", fresh: false, confirmHref: "/login/sso?reauth=1" } });
      if (isTypedOnlyProof(row)) {
        expect(sso).toContain(`name="${row.field}"`);
        expect(sso).toContain('type="password"');
      } else {
        expect(sso).toContain('data-sso-step-up="confirm"');
        expect(sso).not.toContain('type="password"');
      }
    }
  });

  test("stepUpReady refuses empty passwords for credential/typed acts even with Passwordless or SSO", () => {
    expect(stepUpReady("mode-sign", "", { passwordless: true })).toBe(true);
    expect(stepUpReady("mode-sign-chat-approve", "", { passwordless: true })).toBe(false);
    expect(stepUpReady("mode-sign-repair", "", { passwordless: true })).toBe(false);
    expect(stepUpReady("project-check-access-widen", "", { passwordless: true })).toBe(false);
    expect(stepUpReady("project-check-access-widen", "", { stepUp: { label: "Okta", fresh: true, confirmHref: "/login/sso?reauth=1" } })).toBe(false);
    expect(stepUpReady("project-check-access-widen", "pw", { passwordless: true })).toBe(true);
  });

  test("Finding 9: in Fast mode, allowed FAST_OWNER_ACTS forms render no password field; excluded acts still prompt; Secure mode prompts for all", () => {
    const allFastActs = new Set<string>(FAST_OWNER_ACTS);
    const allowedIds = [
      "mode-sign",
      "models-agent", "models-rules", "models-apply",
    ];
    for (const id of allowedIds) {
      const fastHtml = renderProofField(id, { passwordless: true, fastActs: allFastActs });
      expect(fastHtml, `${id} in Fast mode`).not.toContain('type="password"');
      expect(stepUpReady(id, "", { passwordless: true, fastActs: allFastActs }), `${id} ready in Fast`).toBe(true);
      // In Secure mode (empty fastActs, passwordless false), every proof row renders its password input.
      const secureHtml = renderProofField(id, { passwordless: false, fastActs: new Set() });
      expect(secureHtml, `${id} in Secure mode`).toContain('type="password"');
      expect(stepUpReady(id, "", { passwordless: false, fastActs: new Set() }), `${id} blocked in Secure`).toBe(false);
    }

    // Excluded proof-gated acts ALWAYS render a password input even in Fast mode!
    const excludedIds = [
      "push-subscribe", "lead-config",
      "mode-sign-chat-approve", "mode-sign-repair",
      "project-network", "project-sandbox", "project-check-access", "project-check-access-widen", "project-lead-plans",
      "phone-access-off", "phone-terminal", "phone-approvals", "phone-remove", "phone-pair", "phone-passkey-enable", "phone-passkey-revoke", "phone-passkey-window",
      "chat-approval-save", "people-close", "project-delete", "fast-approvals", "owner-mode-fast", "people-invite", "people-projects", "sessions-token", "phone-access", "release-approval"];
    for (const id of excludedIds) {
      const fastHtml = renderProofField(id, { passwordless: true, fastActs: allFastActs });
      expect(fastHtml, `${id} stays password-gated in Fast mode`).toContain('type="password"');
      expect(stepUpReady(id, "", { passwordless: true, fastActs: allFastActs }), `${id} needs password in Fast mode`).toBe(false);
    }

    // PR merge is routine in Fast. Granting permission to approve from chat always requires proof.
    for (const act of ["pr-merge", "chat-approval"] as const) {
      const fastWrap = renderToStaticMarkup(
        createElement(FastOwnerActsContext.Provider, { value: allFastActs },
          createElement(ReauthProof, {
            kind: "typed-password",
            field: "password",
            fastAct: act,
            children: createElement("input", { type: "password", name: "password" }),
          }),
        ),
      );
      if (act === "pr-merge") expect(fastWrap).toBe("");
      else expect(fastWrap).toContain('type="password"');
      const secureWrap = renderToStaticMarkup(
        createElement(FastOwnerActsContext.Provider, { value: new Set<string>() },
          createElement(ReauthProof, {
            kind: "typed-password",
            field: "password",
            fastAct: act,
            children: createElement("input", { type: "password", name: "password" }),
          }),
        ),
      );
      expect(secureWrap, `ReauthProof(${act}) in Secure`).toContain('type="password"');
    }
  });

  test("Finding 9 over HTTP: loopback Fast mode sends fastActs to the browser; Secure mode and public HTTPS send none", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-settings-fast-ui-")));
    const store = openStore(":memory:");
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    setOwnerMode(store, "fast", "alex", T0);
    const server = createDecisionServer({
      store,
      evidenceRoot: dir,
      repos: [dir],
      terminalHost: null,
      configDir: dir,
      publicUrl: "https://console.example.com",
      allowedHosts: ["127.0.0.1:4180", "console.example.com"],
    } as Parameters<typeof createDecisionServer>[0]);
    try {
      const login = await serverRequest(server, "/login", { origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" }, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: added.token }).toString(),
      });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const fastPhone = (await serverRequest(server, "/settings/phone", { cookie })).body;
      expect(fastPhone).toContain('"fastActs":[');
      expect(fastPhone).toContain('"models"');
      expect(fastPhone).not.toContain('"phone-settings"');
      // Over public HTTPS, fastActs is empty so browser forms prompt for passwords!
      const publicPhone = (await serverRequest(server, "/settings/phone", { cookie, host: "console.example.com", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.10" })).body;
      expect(publicPhone).not.toContain('"fastActs":[');
      // In Secure mode on loopback, fastActs is also absent.
      setOwnerMode(store, "secure", "alex", T0);
      const securePhone = (await serverRequest(server, "/settings/phone", { cookie })).body;
      expect(securePhone).not.toContain('"fastActs":[');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("over HTTP: Passwordless stands in for a step-up only", () => {
  let home: string, store: Store, server: Server, base: string, password: string;
  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "so-settings-kit-")));
    store = openStore(":memory:");
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    password = added.token;
    server = createDecisionServer({ store, evidenceRoot: home, repos: [home], terminalHost: null, configDir: home } as Parameters<typeof createDecisionServer>[0]);
    base = await listenLocal(server);
  });
  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const post = async (cookie: string, path: string, fields: Record<string, string>) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams(fields), redirect: "manual" });
    return { status: response.status, location: decodeURIComponent(response.headers.get("location") ?? "") };
  };

  test("one row of each kind: Fast mode admits step-up and FAST_OWNER_ACTS while refusing excluded acts; Secure mode refuses typed-password acts", async () => {
    const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }), redirect: "manual" });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(`${base}/settings/passwordless`, { headers: { cookie } })).text())?.[1] ?? "";
    expect((await post(cookie, "/settings/passwordless", { csrf, action: "on", password })).location).toMatch(/Passwordless is on/);
    expect(passwordlessOn(store)).toBe(true);
    expect(proofRow("retention").proof).toBe("credential");
    expect((await post(cookie, "/settings/retention", { csrf })).location).toMatch(/problem=.*password/);
    expect(proofRow("people-invite").proof).toBe("credential");
    expect((await post(cookie, "/people/invite", { csrf, role: "viewer", token: "" })).status).toBe(403);
    expect(store.openInvites(new Date())).toEqual([]);
    // In Secure mode, lead-config and push-subscribe refuse empty passwords even with Passwordless on.
    setOwnerMode(store, "secure", "alex", T0);
    expect(proofRow("lead-config").proof).toBe("typed-password");
    expect((await post(cookie, "/chat/config", { csrf, token: "", off: "1" })).location).toMatch(/takes your password, typed again/);
    expect((await post(cookie, "/push/subscribe", { csrf, token: "" })).location).toMatch(/takes your password, typed again/);
  });
});

describe("over HTTP: the stronger variants are what their handlers need", () => {
  let dir: string, repo: string, store: Store, server: Server, base: string, password: string, cookie: string, csrf: string;
  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-settings-kit-variants-")));
    repo = join(dir, "shop");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    store = openStore(join(dir, "orders.db"));
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    password = added.token;
    server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, platform: "darwin", fenceAvailable: () => true } as Parameters<typeof createDecisionServer>[0]);
    base = await listenLocal(server);
    const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: password }), redirect: "manual" });
    cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(await (await fetch(`${base}/settings/passwordless`, { headers: { cookie } })).text())![1]!;
    const on = await fetch(`${base}/settings/passwordless`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, action: "on", password }), redirect: "manual" });
    expect(on.status).toBe(303);
    expect(passwordlessOn(store)).toBe(true);
  });
  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = async (path: string, fields: Record<string, string>) => {
    const answer = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, ...fields }), redirect: "manual" });
    return { status: answer.status, location: decodeURIComponent(answer.headers.get("location") ?? ""), text: await answer.text() };
  };
  const confirmed = async (fields: Record<string, string>) => {
    const page = (await post("/mode/confirm", { name: "standard", days: "1", ...fields })).text;
    const form = page.slice(page.indexOf('action="/mode/sign"'));
    return Object.fromEntries([...form.slice(0, form.indexOf("</form>")).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\s*\/?>/g)].map(m => [m[1]!, m[2]!.replace(/&amp;/g, "&")]).filter(([name]) => name !== "csrf"));
  };

  test("an ordinary mode signs in Fast mode; in Secure mode one that lets chat approve refuses an empty password", async () => {
    const plain = await confirmed({});
    expect(plain["nonce"]).toBeTruthy();
    expect(proofRow("mode-sign").passwordless).toBe("accepted");
    expect((await post("/mode/sign", { ...plain, token: "" })).status).toBe(303);
    expect(store.activeMode(repo, new Date())).not.toBeNull();
    expect(store.revokeMode(repo, "alex", "test", new Date())).toBe(true);
    setOwnerMode(store, "secure", "alex", T0);
    const chat = await confirmed({ "chat-approve": "1" });
    expect(chat["chat-approve"]).toBe("1");
    expect(proofRow("mode-sign-chat-approve").passwordless).toBe("refused");
    const refused = await post("/mode/sign", { ...chat, token: "" });
    expect(refused.status).toBe(403);
    expect(refused.text).toMatch(/signing a mode takes your password, typed again/);
  });

  test("widening check access in Secure mode refuses an empty password; a password typed now by an operator widens", async () => {
    setOwnerMode(store, "secure", "alex", T0);
    expect(proofRow("project-check-access-widen").passwordless).toBe("refused");
    const level = process.platform === "win32" ? "unsandboxed" : "sign-ins";
    const fields = { repo, level, "confirm-open": "yes" };
    if (process.platform !== "win32") {
      for (const proof of ["", password]) {
        const stale = await post("/settings/project/check-access", { repo, level: "unsandboxed", password: proof });
        expect(stale.location).toBe(`/settings/project?repo=${repo}&problem=Toolroll no longer uses this setting.#check-access`);
        expect(store.projectCheckAccess(repo)).toBe("sandboxed");
      }
    }
    expect((await post("/settings/project/check-access", { ...fields, password: "" })).location).toMatch(/Enter your Toolroll password/);
    expect(store.projectCheckAccess(repo)).toBe("sandboxed");
    expect((await post("/settings/project/check-access", { ...fields, password })).location).toMatch(/Saved/);
    expect(store.projectCheckAccess(repo)).toBe(level);
  });
});
