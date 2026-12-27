/** Settings → Project → Check access (check-access.ts): what the console shows, and who may change it how. */
import { listenLocal } from "../test/test-world.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";

let dir: string, repo: string, store: Store, server: Server, base: string;
const tokens: Record<string, string> = {};
const windows = process.platform === "win32";
const NOW = new Date();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "so-check-access-ui-"));
  repo = join(dir, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  store = openStore(join(dir, "orders.db"));
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("alex");
  tokens["alex"] = alex.token;
  const sam = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
  if (!sam.ok) throw new Error("sam");
  tokens["sam"] = sam.token;
  expect(store.setAccountProjects("sam", [repo], "alex", NOW)).toEqual({ ok: true });
  const made = store.createConsoleTask({ title: "known", repo, filedVia: "console", filedBy: { name: "alex", kind: "person" } }, NOW);
  if (!made.ok) throw new Error(made.reason);
  await serveAs("darwin");
});
/** The console as it runs on `platform`. */
async function serveAs(platform: NodeJS.Platform, fenceAvailable: () => boolean = () => true): Promise<void> {
  if (server !== undefined && server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, platform, fenceAvailable });
  base = await listenLocal(server);
}
afterEach(async () => {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const signIn = async (name: string) => (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token: tokens[name]! }), redirect: "manual" }))
  .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
const page = async (cookie: string) => (await fetch(`${base}/settings/project?repo=${encodeURIComponent(repo)}`, { headers: { cookie } })).text();
const save = async (cookie: string, fields: Record<string, string>) => {
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(await page(cookie))![1]!;
  const answer = await fetch(`${base}/settings/project/check-access`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, repo, ...fields }), redirect: "manual" });
  return { status: answer.status, said: decodeURIComponent(answer.headers.get("location") ?? "") || ((text: string) => text.slice(text.indexOf("Request refused</h1>") + 20).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200))(await answer.text()) };
};

test("the section says the level and shows each wider level's warning before anyone chooses it", async () => {
  const html = await page(await signIn("alex"));
  expect(html, html.slice(-3000)).toContain(`id="check-access"`);
  if (!windows) {
    expect(html).toContain('id="check-access-h">Extra sign-ins for project checks<span class="k-ssec-state"> · Off</span>');
    expect(html).toContain("Checks can use this computer and the network, so they can read sign-in files in your home folder even when this is off. Turning it on also hands them your model and GitHub sign-ins directly.");
    expect(html).toContain('name="level" value="sign-ins"');
    expect(html).toContain("I understand checks could send my sign-ins to any website.");
    expect(html).not.toContain('value="unsandboxed"');
    expect(html).not.toContain("Flow script steps always run sandboxed.");
    return;
  }
  expect(html).toContain('id="check-access-h">Check access<span class="k-ssec-state"> · Sandboxed</span>');
  expect(html).toMatch(/<input type="radio" name="level" value="sign-ins"[^>]*\/><span><b>Sandboxed, with model and GitHub sign-ins<\/b>/);
  expect(html).toContain('data-check-access-warning="sign-ins"');
  expect(html).toMatch(/data-check-access-warning="unsandboxed">This project(?:'|&#x27;|&#39;)s checks get your full access/);
  expect(html).toContain("Flow script steps always run sandboxed. Tasks already approved keep their level.");
});

test("an instance operator widens it with a password typed now; a wrong one changes nothing", async () => {
  const alex = await signIn("alex");
  if (!windows) {
    for (const password of ["wrong", tokens["alex"]!]) {
      expect(await save(alex, { level: "unsandboxed", password })).toEqual({
        status: 303, said: `/settings/project?repo=${repo}&problem=Toolroll no longer uses this setting.#check-access`,
      });
      expect(store.projectCheckAccess(repo)).toBe("sandboxed");
      expect(store.projectCheckAccessChange(repo)).toBeNull();
    }
  }
  const level = windows ? "unsandboxed" : "sign-ins";
  expect((await save(alex, { level, "confirm-open": "yes", password: "wrong" })).said).toMatch(/Enter your Toolroll password/);
  expect(store.projectCheckAccess(repo)).toBe("sandboxed");
  expect((await save(alex, { level, "confirm-open": "yes", password: tokens["alex"]! })).said).toMatch(/Saved/);
  expect(store.projectCheckAccess(repo)).toBe(level);
});

test("an approver limited to this project can't change it here (the settings area needs instance access): nothing changes", async () => {
  const sam = await signIn("sam");
  const widened = await save(sam, { level: "unsandboxed", password: tokens["sam"]! });
  expect(widened.status).toBe(403);
  expect(widened.said).toMatch(/requires instance access/);
  expect(store.projectCheckAccess(repo)).toBe("sandboxed");
  // (Narrowing is theirs through the CLI, project check-access: check-access.test.ts.)
});

test("with an open network, sign-ins asks for a second, explicit yes", async () => {
  store.setProjectNetwork(repo, { mode: "open", hosts: [], loopback: "proxy-only" }, "alex", NOW);
  expect(await page(await signIn("alex"))).toContain('name="confirm-open"');
});

test("widening takes a password typed now on both roads: an identity-provider re-check never widens", async () => {
  // A live re-check needs a provider session; the rule is pinned where each road decides (as passwordless-credentials does).
  const { readFileSync } = await import("node:fs");
  const settings = readFileSync("src/server/settings.ts", "utf8");
  const cli = readFileSync("src/operate.ts", "utf8");
  expect(settings).toMatch(/if \(widening && \(proved\.method !== "password-now" \|\| !store\.isInstanceOperator\(who\.name\)\)\)/);
  expect(cli).toMatch(/proved\.method !== "password-now" \|\| !context\.store\.isInstanceOperator\(acting\.name\)/);
  // And the write itself refuses a widening by anyone but an instance operator, whatever was claimed.
  expect(store.setProjectCheckAccess(repo, "unsandboxed", "sam", NOW, { may: "widen" })).toBeNull();
});

test("only Windows shows the warning about running without a sandbox", async () => {
  const { ProjectSettingsPageView } = await import("./browser/views/settings-pages-view.js");
  expect(typeof ProjectSettingsPageView).toBe("function");
  // The words the section shows when no OS sandbox exists (rendered in the page; the flag comes from serve.ts).
  const ui = (await import("node:fs")).readFileSync("src/browser/views/windows-project-access.tsx", "utf8");
  expect(ui).toContain("This machine can't sandbox checks, so they run without a sandbox whatever is chosen here.");
  expect((await import("node:fs")).readFileSync("src/serve.ts", "utf8")).toMatch(/unconfinedHere: !\(options\.fenceAvailable\?\.\(\) \?\? fenceHere\) && store\.unfencedAgentsAllowed\(\)/);
  // Asked once as the console starts, never by a page (docs/plans/get-side-effects.md).
  expect((await import("node:fs")).readFileSync("src/serve.ts", "utf8")).toMatch(/const fenceHere = options\.fenceAvailable === undefined \? macosFenceAvailable\(\) \|\| linuxFenceAvailable\(\) : false;/);
});

test("an operator confirms open access before sharing sign-ins and the page shows the saved state", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    await serveAs(platform);
    const alex = await signIn("alex");
    if (windows) store.setProjectNetwork(repo, { mode: "allowlist", hosts: [], loopback: "proxy-only" }, "alex", NOW);
    const fields = { level: "sign-ins", password: tokens["alex"]! };
    if (!windows) {
      expect((await save(alex, fields)).said).toContain("This project's network is open: confirm that its checks could send your sign-ins to any host. Nothing changed.");
      expect(store.projectCheckAccess(repo)).toBe("sandboxed");
    }
    expect((await save(alex, { ...fields, "confirm-open": "yes" })).said).toMatch(/Saved/);
    expect(store.projectCheckAccess(repo)).toBe("sign-ins");
    const html = await page(alex);
    if (windows) {
      expect(html).toContain('id="check-access-h">Check access<span class="k-ssec-state"> · Sandboxed, with model and GitHub sign-ins</span>');
      expect(html).toContain("data-sign-in-hosts");
    } else {
      expect(html).toContain('id="check-access-h">Extra sign-ins for project checks<span class="k-ssec-state"> · On</span>');
      expect(html).not.toContain("data-sign-in-hosts");
      expect(html).not.toContain('name="confirm-open"');
    }
    store.setProjectCheckAccess(repo, "sandboxed", "alex", NOW, { may: "narrow" });
  }
});

test("when protection is unavailable the old unconfined option only changes the Windows page", async () => {
  store.setProjectCheckAccess(repo, "sign-ins", "alex", NOW, { may: "widen" });
  store.setUnfencedAgentsAllowed(true, "alex", NOW);
  await serveAs("linux", () => false);
  const html = await page(await signIn("alex"));
  if (windows) {
    expect(html).toContain('id="check-access-h">Check access<span class="k-ssec-state"> · Not sandboxed</span>');
    expect(html).toContain('<p class="k-note" data-saved-level="">Saved as Sandboxed, with model and GitHub sign-ins.</p>');
    expect(html).toContain("data-unconfined-here");
  } else {
    expect(html).toContain('id="check-access-h">Extra sign-ins for project checks<span class="k-ssec-state"> · On</span>');
    expect(html).not.toContain("data-unconfined-here");
    expect(html).not.toContain("data-saved-level");
  }
  expect(html).not.toContain("data-sign-ins-unavailable");
  expect(html).not.toMatch(/checks run sandboxed/);
});
