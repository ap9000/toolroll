/** Existing Settings route, CSRF/local-owner policy and shared selection, without opening a listener. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionServer } from "../serve.js";
import { initLocalMode, openStore } from "../store.js";
import { serverRequest } from "../../test/server-request.js";
import { pluginSkill, writePlugin } from "../../test/plugin-fixtures.js";
import { addApprover } from "../scope.js";
import { listSkillBundles, currentLibrary } from "../skill-library.js";
import { enabledLibrarySkills } from "../skill-library.js";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-settings-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project"), source = join(root, "source"); writePlugin(repo, { "README.md": "Fixture project" }); writePlugin(source, { "SKILL.md": pluginSkill() });
  const store = openStore(join(root, "state", "orders.db"), { createdBy: "laptop" }); cleanups.push(() => store.close());
  const now = new Date(); expect(initLocalMode(store, { owner: "owner", fenceAvailable: true, now }).ok).toBe(true);
  const server = createDecisionServer({ allowedHosts: ["127.0.0.1:4180"], store, repo, repos: [repo], clock: () => now, evidenceRoot: join(root, "evidence") }); cleanups.push(() => { server.close(); });
  const link = server.mintLocalLink(); if (!link) throw Error("local link");
  const login = await serverRequest(server, link);
  const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const page = await serverRequest(server, "/settings/skills", { cookie }); expect(page.status).toBe(200);
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(page.body)?.[1]; if (!csrf) throw Error("csrf");
  const post = (fields: Record<string, string>, token = csrf) => serverRequest(server, "/settings/skills/library", {
    cookie, origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded",
  }, { method: "POST", body: new URLSearchParams({ csrf: token, ...fields }).toString() });
  return { store, source, repo, post, server, cookie };
}
test("a local owner installs a folder, sees it through chat data, updates controls, and removes it with retained history", async () => {
  const { store, source, repo, post, server, cookie } = await fixture();
  expect((await post({ action: "import-bundle", url: source, autoUpdate: "1" })).status).toBe(303);
  const bundle = listSkillBundles(store)[0]!; expect(bundle.sourceKind).toBe("local");
  expect(enabledLibrarySkills(store, repo).packages.map(skill => skill.name)).toEqual(["notes"]);
  expect((await serverRequest(server, "/settings/skills", { cookie })).status).toBe(200);
  expect((await post({ action: "bundle-auto-update", bundle: bundle.id, pin: bundle.pinnedCommit, autoUpdate: "0" })).status).toBe(303);
  expect(listSkillBundles(store)[0]?.autoUpdate).toBe(false);
  const before = currentLibrary(store).revision;
  for (const action of ["remove-bundle", "rollback-bundle", "dismiss-held", "bundle-auto-update", "sweep-bundle", "apply-held"]) {
    expect((await post({ action, bundle: bundle.id })).headers.get("location")).toContain("problem=");
    expect(listSkillBundles(store)[0]?.pinnedCommit).toBe(bundle.pinnedCommit);
  }
  const refused = await post({ action: "remove-bundle", bundle: bundle.id, pin: "stale" }); expect(refused.headers.get("location")).toContain("problem="); expect(listSkillBundles(store)).toHaveLength(1);
  expect((await post({ action: "remove-bundle", bundle: bundle.id, pin: bundle.pinnedCommit })).status).toBe(303);
  expect(listSkillBundles(store)).toEqual([]); expect(currentLibrary(store).revision).toBe(before + 1);
});
test("CSRF failure makes no install and malformed local sources leave a recoverable form", async () => {
  const { store, post, source } = await fixture();
  expect((await post({ action: "import-bundle", url: source }, "wrong")).status).toBe(403); expect(listSkillBundles(store)).toEqual([]);
  writePlugin(source, { ".claude-plugin/plugin.json": "{" });
  expect((await post({ action: "import-bundle", url: source })).status).toBe(409); expect(currentLibrary(store).revision).toBe(0);
});

test("project-limited approvers can opt their own project out, while global changes and other projects are refused", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-access-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project"), other = join(root, "other"); writePlugin(repo, { "README.md": "project" }); writePlugin(other, { "README.md": "other" });
  const store = openStore(":memory:"); cleanups.push(() => store.close());
  const now = new Date(), owner = addApprover(store, "operator", now); if (!owner.ok) throw Error("operator fixture");
  const limited = addApprover(store, "limited", now, { name: "operator", token: owner.token }); if (!limited.ok) throw Error("limited fixture");
  expect(store.setAccountProjects("limited", [repo], "operator", now)).toEqual({ ok: true });
  const server = createDecisionServer({ allowedHosts: ["127.0.0.1:4180"], store, repo, repos: [repo, other], evidenceRoot: join(root, "evidence") }); cleanups.push(() => { server.close(); });
  const login = await serverRequest(server, "/login", { "content-type": "application/x-www-form-urlencoded", origin: "http://127.0.0.1:4180" }, { method: "POST", body: new URLSearchParams({ name: "limited", token: limited.token }).toString() });
  expect(login.status).toBe(303);
  const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const page = await serverRequest(server, `/settings/skills?repo=${encodeURIComponent(repo)}`, { cookie });
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(page.body)?.[1]; if (!csrf) throw Error("csrf fixture");
  const post = (fields: Record<string, string>) => serverRequest(server, "/settings/skills/library", { cookie, origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
  expect((await post({ action: "project-opt-out", repo, optedOut: "1" })).headers.get("location")).toContain("said=");
  expect(store.handle.prepare("SELECT skill_name FROM skill_project_opt_out WHERE repo=?").all(repo)).toEqual([{ skill_name: "*" }]);
  expect((await post({ action: "project-opt-out", repo: other, optedOut: "1" })).status).toBe(403);
  expect((await post({ action: "bundle-auto-update", bundle: "missing", pin: "x" })).headers.get("location")).toContain("problem=");
});
