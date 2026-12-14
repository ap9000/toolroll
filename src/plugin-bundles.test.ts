/** Security and data integrity for Stage 1, through the real filesystem and existing Skill Library. */
import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, linkSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "./runner.js";
import { learningSha } from "./project-learning.js";
import { openStore, type Store } from "./store.js";
import { fetchLocalSkillBundle, localPluginRoot, PLUGIN_MANIFEST_BYTES, pluginLeftOutLines, safeBundlePath } from "./plugin-bundle-source.js";
import { RECOMMENDED_PLUGINS, recommendedPlugin } from "./recommended-plugins.js";
import { currentLibrary, enabledLibrarySkills, importLibrarySkill, fetchGithubSkillBundle, parseGithubBundleUrl, installSkillBundle, saveFetchedSkillBundle, dismissHeldBundleUpdate, LIBRARY_LIMITS, listSkillBundles, removeSkillBundle, rollbackSkillBundle, setBundleAutoUpdate, setProjectSkillOptOut, sweepSkillBundleUpdates } from "./skill-library.js";
import { SKILL_LIMITS } from "./project-skills.js";
import { pluginGithub, pluginSkill, writePlugin } from "../test/plugin-fixtures.js";

const dirs: string[] = [], stores: Store[] = [];
const folder = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "plugin-source-"))); dirs.push(dir); return dir; };
const db = () => { const store = openStore(":memory:"); stores.push(store); return store; };
afterEach(() => { vi.restoreAllMocks(); for (const store of stores.splice(0)) store.close(); for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });
const files = () => ({ ".claude-plugin/plugin.json": JSON.stringify({ name: "release-notes", version: "1.0.0", description: "Notes for each release" }), "skills/notes/SKILL.md": pluginSkill() });

describe("skills-only plug-ins", () => {
  test("GitHub metadata is blob-verified; ignored components and hidden skills never enter packages", async () => {
    const fixture = { ...files(), "hooks/SKILL.md": pluginSkill("hook"), "hooks/run.sh": "touch must-not-run", "commands/SKILL.md": pluginSkill("command"), "agents/writer.md": "subagent", ".mcp.json": '{"mcpServers":{}}', "skills/.hidden/SKILL.md": pluginSkill("hidden"), "skills/notes/.env": "inert-hidden" };
    const bundle = await fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture));
    expect(bundle.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(bundle.metadata).toMatchObject({ name: "release-notes", version: "1.0.0", ignoredParts: ["hooks", "agents", "commands", "mcp"] });
    expect(bundle.skills.map(skill => skill.name)).toEqual(["notes"]);
    expect(bundle.skills[0]!.files.map(file => file.path)).toEqual(["SKILL.md"]);
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(files(), { tamper: true }))).rejects.toThrow(/SHA-1/);
  });
  test.each(["{", '{"name":5}', '{"name":"notes","unknown":true}', JSON.stringify({ name: "notes", hooks: 5 }), '{"name":"notes","name":"other"}', " ".repeat(PLUGIN_MANIFEST_BYTES + 1)])("rejects malformed and oversized manifests (%#)", async manifest => {
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub({ ...files(), ".claude-plugin/plugin.json": manifest }))).rejects.toThrow(/manifest/);
    const root = folder(); writePlugin(root, { ...files(), ".claude-plugin/plugin.json": manifest });
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/manifest|size/);
  });
  test.each(["https://github.com/acme/notes/tree/main/../other", "https://github.com/acme/notes/tree/main/%2e%2e/other"])("refuses URL traversal before URL normalization: %s", url => {
    expect(() => parseGithubBundleUrl(url)).toThrow(/traversal/);
  });
  test("marketplace-only roots are refused on both source paths", async () => {
    const fixture = { ".claude-plugin/marketplace.json": "{}" };
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))).rejects.toThrow(/plug-in list/);
    const root = folder(); writePlugin(root, fixture);
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/plug-in list/);
  });
  test.each(["../SKILL.md", "/SKILL.md", "skills/../SKILL.md", "skills\\SKILL.md", "skills//SKILL.md"])("refuses traversal or unsafe tree paths: %s", async path => {
    expect(safeBundlePath(path)).toBe(false);
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub({ "SKILL.md": pluginSkill() }, { treePath: path }))).rejects.toThrow(/path/);
  });
  test("local sources refuse file and directory symlinks, state folders and recorded build worktrees", () => {
    const store = db(), root = folder(), outside = folder(); writePlugin(root, files()); writePlugin(outside, { "SKILL.md": pluginSkill() });
    for (const [target, link] of [[join(outside, "SKILL.md"), join(root, "link")], [outside, join(root, "linked-dir")]]) {
      symlinkSync(target!, link!); expect(() => fetchLocalSkillBundle(store, root)).toThrow(/symlink/); rmSync(link!);
    }
    const alias = join(folder(), "alias"); symlinkSync(root, alias); expect(() => localPluginRoot(store, alias)).toThrow(/symlink/);
    expect(() => localPluginRoot(store, `${root}/../${root.split("/").at(-1)}`)).toThrow(/traversal/);
    const state = folder(), stateStore = openStore(join(state, "orders.db")); stores.push(stateStore);
    writePlugin(join(state, "source"), files()); expect(() => fetchLocalSkillBundle(stateStore, join(state, "source"))).toThrow(/state/);
    const actualState = folder(), dbAlias = join(folder(), "state-alias.db");
    const actual = openStore(join(actualState, "orders.db")); actual.close();
    symlinkSync(join(actualState, "orders.db"), dbAlias);
    const aliasedStore = openStore(dbAlias); stores.push(aliasedStore); writePlugin(join(actualState, "source"), files());
    expect(() => fetchLocalSkillBundle(aliasedStore, join(actualState, "source"))).toThrow(/state/);
    register(store, { name: "fixture", host: "fixture", capacity: 1, now: new Date() });
    store.saveWorktree({ path: root, repo: outside, branch: "build", runner: "fixture", taskRef: null, createdAt: new Date().toISOString(), leasedAt: null, releasedAt: null, verified: false });
    expect(() => fetchLocalSkillBundle(store, root)).toThrow(/worktrees/);
    const clone = folder(); writePlugin(clone, files());
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
      VALUES ('plugin-clone', 'owner', 1, 'Synthetic chat', ?, ?, 'chat', ?, 'codex', 'default', ?, ?)`)
      .run(outside, clone, "a".repeat(40), new Date().toISOString(), new Date().toISOString());
    expect(() => fetchLocalSkillBundle(store, clone)).toThrow(/worktrees/);
  });
  test("local imports exclude hidden files and all ignored components, never run hooks, and pin content deterministically", () => {
    const root = folder(); writePlugin(root, { ...files(), "skills/notes/.env": "hidden", "hooks/SKILL.md": pluginSkill("hook"), "hooks/run.sh": "touch must-not-run", "agents/writer.md": "agent", "commands/cmd.md": "command", ".mcp.json": "{}" });
    const store = db(), first = fetchLocalSkillBundle(store, root), again = fetchLocalSkillBundle(store, root);
    expect(first.commit).toMatch(/^[a-f0-9]{64}$/); expect(again.commit).toBe(first.commit);
    expect(first.skills.map(skill => skill.name)).toEqual(["notes"]); expect(first.skills[0]!.files.map(file => file.path)).toEqual(["SKILL.md"]);
    expect(first.metadata.ignoredParts).toEqual(["hooks", "agents", "commands", "mcp"]);
    writeFileSync(join(root, "skills/notes/SKILL.md"), pluginSkill("notes", "New instructions.")); expect(fetchLocalSkillBundle(store, root).commit).not.toBe(first.commit);
  });
  test("rejects secrets, per-file overflow, skill count and total file count limits", () => {
    const store = db(), root = folder(); writePlugin(root, files());
    const key = `sk-${"test".repeat(12)}`;
    writeFileSync(join(root, "skills/notes/SKILL.md"), pluginSkill("notes", key)); expect(() => fetchLocalSkillBundle(store, root)).toThrow(/secret/i);
    writeFileSync(join(root, "skills/notes/SKILL.md"), "x".repeat(SKILL_LIMITS.fileBytes + 1)); expect(() => fetchLocalSkillBundle(store, root)).toThrow(/size/);
    writeFileSync(join(root, "skills/notes/SKILL.md"), pluginSkill());
    for (let i = 0; i < LIBRARY_LIMITS.maxSkills; i++) writePlugin(root, { [`skills/extra-${i}/SKILL.md`]: pluginSkill(`extra-${i}`) });
    expect(() => fetchLocalSkillBundle(store, root)).toThrow(/skill limit/);
    const many = folder(); for (let i = 0; i <= LIBRARY_LIMITS.maxBundleFiles; i++) writeFileSync(join(many, `file-${i}`), "");
    expect(() => fetchLocalSkillBundle(store, many)).toThrow(/file limit/);
  });
  test("reload shares holds, opt-outs, rollback metadata and immutable removal history", async () => {
    const store = db(), root = folder(); writePlugin(root, files());
    const first = await installSkillBundle(store, { url: root, actor: "owner" }); const id = first.bundle.id;
    setProjectSkillOptOut(store, { repo: "/fixture/project", skillName: "notes", optOut: true, actor: "owner" });
    expect(enabledLibrarySkills(store, "/fixture/project").packages).toEqual([]);
    writePlugin(root, { ".claude-plugin/plugin.json": JSON.stringify({ name: "release-notes", version: "2.0.0" }), "skills/notes/SKILL.md": pluginSkill("notes", "Write clear notes for readers.") });
    expect((await sweepSkillBundleUpdates(store, { actor: "owner", onlyBundleId: id, force: true }))[0]?.status).toBe("updated");
    expect(listSkillBundles(store)[0]?.metadata?.version).toBe("2.0.0");
    writePlugin(root, { "skills/notes/scripts/run.sh": "echo new script" });
    expect((await sweepSkillBundleUpdates(store, { actor: "owner", onlyBundleId: id, force: true }))[0]?.status).toBe("held");
    const beforeRollback = currentLibrary(store).revision;
    const rolled = rollbackSkillBundle(store, { id, actor: "owner" });
    expect(rolled.bundle.pinnedCommit).toBe(first.bundle.pinnedCommit); expect(rolled.bundle.metadata?.version).toBe("1.0.0"); expect(rolled.revision).toBe(beforeRollback + 1);
    const history = store.handle.prepare("SELECT * FROM skill_library_change").all(); const packages = store.handle.prepare("SELECT * FROM skill_package").all();
    removeSkillBundle(store, { id, actor: "owner" }); expect(listSkillBundles(store)).toEqual([]); expect(enabledLibrarySkills(store).packages).toEqual([]);
    expect(store.handle.prepare("SELECT * FROM skill_library_change WHERE revision <= ?").all(rolled.revision)).toEqual(history);
    expect(store.handle.prepare("SELECT * FROM skill_package").all()).toEqual(packages);
    expect(store.handle.prepare("SELECT removed_at FROM skill_bundle WHERE id=?").get(id)?.["removed_at"]).not.toBeNull();
    expect(() => rollbackSkillBundle(store, { id, actor: "owner" })).toThrow(/not found/);
  });
  test("refuses name collisions, dangling packages and stale held versions; auto-update can be paused", async () => {
    const store = db(), root = folder(), other = folder(); writePlugin(root, files()); writePlugin(other, files());
    const first = await installSkillBundle(store, { url: root, actor: "owner" });
    await expect(installSkillBundle(store, { url: other, actor: "owner" })).rejects.toThrow(/another source/);
    setBundleAutoUpdate(store, first.bundle.id, false); expect(await sweepSkillBundleUpdates(store, { actor: "owner", force: true })).toEqual([]);
    writePlugin(root, { "skills/notes/scripts/run.sh": "echo new" });
    await sweepSkillBundleUpdates(store, { actor: "owner", onlyBundleId: first.bundle.id, force: true });
    writePlugin(root, { "skills/notes/SKILL.md": pluginSkill("notes", "Changed after review") });
    expect((await sweepSkillBundleUpdates(store, { actor: "owner", onlyBundleId: first.bundle.id, force: true, allowSuspiciousForId: first.bundle.id, expectedPin: first.bundle.pinnedCommit, allowHeldPin: listSkillBundles(store)[0]!.heldCommit! }))[0]?.status).toBe("error");
    const current = currentLibrary(store);
    const payload = JSON.stringify({ notes: { sha: "0".repeat(64), enabled: true, sourceId: first.bundle.id } });
    store.handle.prepare("INSERT INTO skill_library_change (revision, actor, at, payload, sha, source) VALUES (?, 'fixture', ?, ?, ?, 'manual')").run(current.revision + 1, new Date().toISOString(), payload, learningSha(payload));
    expect(() => removeSkillBundle(store, { id: first.bundle.id, actor: "owner" })).toThrow(/verified/);
    expect(listSkillBundles(store)).toHaveLength(1);
  });
  test.each(["./.claude/skills/ui-ux-pro-max", ["./.claude/skills/ui-ux-pro-max"], ["./.claude/skills"]])("manifest skills locations add explicit hidden prefixes on both paths (%j)", async skills => {
    const fixture = { ...files(), ".claude-plugin/plugin.json": JSON.stringify({ name: "notes", skills }),
      ".claude/skills/ui-ux-pro-max/SKILL.md": pluginSkill("ui-ux-pro-max"),
      ".claude/skills/ui-ux-pro-max/references/guide.md": "Design guidance",
      ".claude/skills/ui-ux-pro-max/.env": "never read",
      ".claude/other/SKILL.md": pluginSkill("hidden") };
    const root = folder(); writePlugin(root, fixture);
    for (const bundle of [fetchLocalSkillBundle(db(), root), await fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))]) {
      expect(bundle.skills.map(skill => skill.name).sort()).toEqual(["notes", "ui-ux-pro-max"]);
      expect(bundle.skills.find(skill => skill.name === "ui-ux-pro-max")!.files.map(file => file.path).sort()).toEqual(["SKILL.md", "references/guide.md"]);
    }
  });
  test.each(["../outside", "./../outside", "/outside", "C:/outside", "./.claude/../outside", "./alias"])("manifest locations refuse unsafe or missing paths on both sources: %s", async skills => {
    const fixture = { ...files(), ".claude-plugin/plugin.json": JSON.stringify({ name: "notes", skills }) };
    const root = folder(); writePlugin(root, fixture);
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/path|skills/);
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))).rejects.toThrow(/path|skills/);
  });
  test("decoded manifest secrets and hard-linked bytes cannot enter a package; repository data stays unread", async () => {
    const manifest = '{"name":"notes","description":"\\u0073k-' + 'test'.repeat(12) + '"}';
    const fixture = { ...files(), ".claude-plugin/plugin.json": manifest };
    const root = folder(); writePlugin(root, fixture);
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/manifest/);
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))).rejects.toThrow(/manifest/);
    writePlugin(root, files());
    const outside = folder(); writePlugin(outside, { "private.md": "private" });
    linkSync(join(outside, "private.md"), join(root, "skills/notes/linked.md"));
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/hard link/);
    rmSync(join(root, "skills/notes/linked.md"));
    // A secret and oversized screenshot outside the skill must never be read or scanned.
    writePlugin(root, { "source-data.txt": `sk-${"test".repeat(12)}`, "screenshot.png": "x".repeat(SKILL_LIMITS.fileBytes + 1) });
    expect(fetchLocalSkillBundle(db(), root).skills).toHaveLength(1);
    expect(() => localPluginRoot(db(), "/")).toThrow(/root/);
    for (const legacy of [".toolroll", ".standing-orders"]) {
      const secrets = join(homedir(), legacy, "tool-secrets"); mkdirSync(secrets, { recursive: true });
      expect(() => localPluginRoot(db(), secrets)).toThrow(/state/);
    }
  });
  test.each(["unchanged", "changed", "fetch-error"])("sweep authorization fails inside the write and leaves every row unchanged: %s", async kind => {
    const store = db(), initial = await installSkillBundle(store, { url: "https://github.com/acme/notes", actor: "owner" }, new Date("2026-01-01"), pluginGithub(files()));
    const before = store.handle.prepare("SELECT * FROM skill_bundle").all();
    const fetcher = kind === "fetch-error" ? (async () => { throw Error("offline"); }) as typeof fetch
      : pluginGithub({ ...files(), "skills/notes/SKILL.md": pluginSkill("notes", "Refine notes.") }, { commit: (kind === "unchanged" ? "a" : "b").repeat(40) });
    await expect(sweepSkillBundleUpdates(store, { actor: "owner", force: true, fetcher, authorize: () => {
      expect((store.handle as unknown as { isTransaction: boolean }).isTransaction).toBe(true);
      throw Error("authorization expired");
    } })).rejects.toThrow(/authorization expired/);
    expect(store.handle.prepare("SELECT * FROM skill_bundle").all()).toEqual(before);
    expect(currentLibrary(store).revision).toBe(initial.revision);
  });
  test("unchanged GitHub pins use only the commit request; same-pin installs retain rollback and branch metadata", async () => {
    const store = db(), fetcher = pluginGithub(files());
    const first = await fetchGithubSkillBundle("https://github.com/acme/notes", fetcher);
    saveFetchedSkillBundle(store, first, { actor: "first" });
    const second = { ...first, commit: "b".repeat(40), branch: "release", repoUrl: "https://github.com/acme/notes/tree/release", skills: (await fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub({ ...files(), "skills/notes/SKILL.md": pluginSkill("notes", "Better notes.") }))).skills };
    const updated = saveFetchedSkillBundle(store, second, { actor: "second", source: "auto-update" });
    const repeated = saveFetchedSkillBundle(store, second, { actor: "third", autoUpdate: false });
    expect(repeated.revision).toBe(updated.revision);
    expect(repeated.bundle).toMatchObject({ previousCommit: first.commit, branch: "release", repoUrl: second.repoUrl, actor: "third", autoUpdate: false });
    expect(store.handle.prepare("SELECT source FROM skill_library_change WHERE revision=?").get(updated.revision)?.["source"]).toBe("auto-update");
    const requests: string[] = [];
    const onlyCommit = (async input => { requests.push(String(input)); return new Response(JSON.stringify({ sha: second.commit })); }) as typeof fetch;
    expect((await sweepSkillBundleUpdates(store, { actor: "owner", force: true, onlyBundleId: first.id, fetcher: onlyCommit }))[0]?.status).toBe("up-to-date");
    expect(requests).toEqual(["https://api.github.com/repos/acme/notes/commits/release"]);
    expect(rollbackSkillBundle(store, { id: first.id, actor: "owner" }).bundle.pinnedCommit).toBe(first.commit);
  });
  test("held consent and active pins are rechecked in the transaction, including a consent swap", async () => {
    const store = db(), root = folder(); writePlugin(root, files());
    const first = await installSkillBundle(store, { url: root, actor: "owner" });
    writePlugin(root, { "skills/notes/scripts/run.sh": "echo new" });
    await sweepSkillBundleUpdates(store, { actor: "owner", force: true });
    const held = listSkillBundles(store)[0]!, incoming = fetchLocalSkillBundle(store, root);
    const before = currentLibrary(store).revision;
    expect(() => saveFetchedSkillBundle(store, incoming, { actor: "owner", expectedPin: first.bundle.pinnedCommit, allowHeldPin: held.heldCommit!, authorize: () => {
      store.handle.prepare("UPDATE skill_bundle SET held_commit=? WHERE id=?").run("f".repeat(64), held.id);
    } })).toThrow(/held update changed/);
    expect(currentLibrary(store).revision).toBe(before);
    for (const action of [removeSkillBundle, rollbackSkillBundle]) expect(() => action(store, { id: held.id, actor: "owner", expectedPin: "stale" })).toThrow(/changed/);
    expect(() => dismissHeldBundleUpdate(store, "missing")).toThrow(/No held update/);
    const applied = await sweepSkillBundleUpdates(store, { actor: "owner", force: true, onlyBundleId: held.id, expectedPin: first.bundle.pinnedCommit, allowSuspiciousForId: held.id, allowHeldPin: held.heldCommit! });
    expect(applied[0]).toMatchObject({ status: "updated", commit: held.heldCommit });
  });

});

describe("pstack-shaped plug-ins", () => {
  const schema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
  const cursor = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "pstack", displayName: "pstack", version: "0.15.51", description: "Workflows",
    author: { name: "Lauren Tan" }, license: "MIT", logo: "assets/logo.png", category: "developer-tools", tags: ["workflow"], skills: "./skills/", agents: "./agents/", ...extra });
  /** Too many files for one skill package: skipped on its own, never read. */
  const oversized = () => Object.fromEntries(Array.from({ length: SKILL_LIMITS.files }, (_, i) => [`skills/statechart/scripts/test/corpus/case-${i}.json`, "{}"]));
  const pstack = (manifest: Record<string, string>) => ({ ...manifest, "skills/plan/SKILL.md": pluginSkill("plan"), "skills/review/SKILL.md": pluginSkill("review"),
    "skills/review/references/checklist.md": "Check the diff.", "skills/statechart/SKILL.md": pluginSkill("statechart"), ...oversized(),
    "agents/poteto-agent.md": "subagent", "docs/guide.md": "docs", "assets/logo.png": "png", "plugin.json": JSON.stringify({ name: "pstack" }) });

  test.each([
    ["Claude layout with $schema", { ".claude-plugin/plugin.json": JSON.stringify({ $schema: schema, name: "pstack", version: "0.15.51" }) }],
    ["Cursor layout", { ".cursor-plugin/plugin.json": cursor() }],
  ])("%s installs every skill that fits and says what it left out, on both sources", async (_, manifest) => {
    const fixture = pstack(manifest), root = folder(); writePlugin(root, fixture);
    const requests: string[] = [];
    const local = fetchLocalSkillBundle(db(), root), github = await fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture, { raw: true, requests }));
    for (const bundle of [local, github]) {
      expect(bundle.metadata).toMatchObject({ name: "pstack", version: "0.15.51" });
      expect(bundle.skills.map(skill => skill.name).sort()).toEqual(["plan", "review"]);
      expect(bundle.skipped).toEqual([{ folder: "skills/statechart", reason: "too large for a skill package" }]);
      expect(pluginLeftOutLines(bundle.skipped, bundle.metadata.ignoredParts)).toEqual(["Skipped statechart: too large for a skill package.", "Subagents in this plug-in don't run in Toolroll."]);
    }
    // The skipped skill's bytes are never fetched; files are fetched from the pinned commit and SHA-1 checked.
    expect(requests.some(url => url.includes("statechart"))).toBe(false);
    expect(requests.filter(url => url.startsWith("https://api.github.com/")).length).toBe(3);
    const store = db(), installed = await installSkillBundle(store, { url: root, actor: "owner" });
    expect(installed.importedCount).toBe(2);
    expect(installed.skipped).toHaveLength(1);
    expect(enabledLibrarySkills(store).packages.map(skill => skill.name).sort()).toEqual(["plan", "review"]);
  });
  test.each([
    ["$schema that is not https", { $schema: "http://agent-plugins.org/s.json" }],
    ["$schema over the length bound", { $schema: `https://agent-plugins.org/${"s".repeat(500)}` }],
    ["$schema with a control character", { $schema: "https://agent-plugins.org/\n" }],
    ["unknown key", { unknown: true }],
  ])("manifests stay strict apart from a bounded $schema: %s", async (_, extra) => {
    for (const manifest of [{ ".claude-plugin/plugin.json": JSON.stringify({ name: "pstack", ...extra }) }, { ".cursor-plugin/plugin.json": cursor(extra) }]) {
      const fixture = pstack(manifest), root = folder(); writePlugin(root, fixture);
      expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/manifest/);
      await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))).rejects.toThrow(/manifest/);
    }
  });
  test("a plug-in whose only skill is over the limits installs nothing; the bundle total still fails the whole plug-in", async () => {
    const fixture = { "skills/statechart/SKILL.md": pluginSkill("statechart"), ...oversized() }, root = folder(); writePlugin(root, fixture);
    expect(() => fetchLocalSkillBundle(db(), root)).toThrow(/No skill in this plug-in fits the skill size limits\. Skipped statechart/);
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(fixture))).rejects.toThrow(/No valid skills.*too large/);
    // Every skill fits on its own, but together they pass the bundle total.
    const big = folder(), each = "x".repeat(SKILL_LIMITS.fileBytes);
    for (let i = 0; i * SKILL_LIMITS.fileBytes <= LIBRARY_LIMITS.maxBundleBytes; i++) writePlugin(big, { [`skills/s${i}/SKILL.md`]: pluginSkill(`s${i}`), [`skills/s${i}/big.md`]: each });
    expect(() => fetchLocalSkillBundle(db(), big)).toThrow(/size limit/);
  });
  test("the global library never saves an enabled set a run would refuse for size", () => {
    const store = db(), home = folder(), chunk = Buffer.alloc(SKILL_LIMITS.fileBytes, "x").toString("base64");
    const big = (name: string) => [{ path: "SKILL.md", base64: Buffer.from(pluginSkill(name)).toString("base64") },
      ...Array.from({ length: Math.floor(SKILL_LIMITS.packageBytes / SKILL_LIMITS.fileBytes) - 1 }, (_, i) => ({ path: `part-${i}.md`, base64: chunk }))];
    let saved = 0;
    expect(() => { for (let i = 0; i < Math.ceil(LIBRARY_LIMITS.maxBundleBytes / SKILL_LIMITS.packageBytes) + 2; i++) { importLibrarySkill(store, { actor: "owner", files: big(`big-${i}`), source: "fixture", home, env: {} }); saved++; } }).toThrow(/would total more than/);
    expect(saved).toBeGreaterThan(0);
    expect(enabledLibrarySkills(store).packages).toHaveLength(saved);
  });
  test("raw files are SHA-1 checked against the pinned tree, and the API is the fallback", async () => {
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(files(), { raw: "tamper" }))).rejects.toThrow(/SHA-1/);
    const requests: string[] = [];
    expect((await fetchGithubSkillBundle("https://github.com/acme/notes", pluginGithub(files(), { requests }))).skills).toHaveLength(1);
    expect(requests.filter(url => url.includes("/git/blobs/"))).toHaveLength(2);
  });
  test("oversized raw answers count against the bundle budget before the API fallback", async () => {
    const fixture = { "skills/a/SKILL.md": pluginSkill("a"), ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`skills/a/r${i}.md`, `ref ${i}`])) };
    const api = pluginGithub(fixture);
    const fetcher = (async (input, init) => String(input).startsWith("https://raw.githubusercontent.com/")
      ? new Response(new Uint8Array(SKILL_LIMITS.fileBytes + 1)) : api(input, init)) as typeof fetch;
    await expect(fetchGithubSkillBundle("https://github.com/acme/notes", fetcher)).rejects.toThrow(/24 MB size limit/);
  });
  test("the recommended pstack installs from its upstream folder pinned to an exact commit", () => {
    const pstackEntry = recommendedPlugin("pstack")!;
    const parsed = parseGithubBundleUrl(pstackEntry.installUrl);
    expect(parsed).toMatchObject({ id: pstackEntry.bundleId, owner: "cursor", repoName: "plugins", subpath: "pstack" });
    expect(parsed.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(pstackEntry.license).toBe("MIT");
    for (const one of RECOMMENDED_PLUGINS) expect(parseGithubBundleUrl(one.installUrl).id).toBe(one.bundleId);
  });
});
