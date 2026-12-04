/** CLI JSON, exit codes and local-owner authority use the existing operations. */
import { afterEach, expect, test } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addApprover } from "./scope.js";
import { writeLoginFileDurably } from "./operate.js";
import { initLocalMode, openStore } from "./store.js";
import { runOperate } from "./operate.js";
import { pluginSkill, writePlugin } from "../test/plugin-fixtures.js";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(local = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-cli-"))); dirs.push(root);
  const file = join(root, "state", "orders.db"), source = join(root, "source"); writePlugin(source, { "SKILL.md": pluginSkill() });
  const store = openStore(file, { createdBy: "laptop" });
  if (local) expect(initLocalMode(store, { owner: "owner", fenceAvailable: true, now: new Date() }).ok).toBe(true); store.close();
  const run = async (args: string[], person = true) => {
    const output: string[] = [];
    const code = await runOperate("plugin", [...args, "--json"], line => output.push(line), { databaseFile: file, underAgent: !person });
    expect(output).toHaveLength(1);
    const envelope = JSON.parse(output[0]!); expect(envelope.envelopeVersion).toBe(1);
    return { code, envelope };
  };
  return { file, source, run };
}
test("validate is read-only; install, list, reload, rollback and remove share the saved bundle", async () => {
  const { file, source, run } = fixture();
  expect(await run(["validate", source])).toMatchObject({ code: 0, envelope: { ok: true, command: "plugin validate", skillCount: 1 } });
  expect((await run(["list"])).envelope.plugins).toEqual([]);
  const installed = await run(["install", source]); expect(installed).toMatchObject({ code: 0, envelope: { ok: true, command: "plugin install", importedCount: 1 } });
  const id = installed.envelope.bundle.id;
  expect((await run(["list"])).envelope.plugins[0].id).toBe(id);
  writePlugin(source, { "SKILL.md": pluginSkill("notes", "Write revised notes.") });
  expect(await run(["update", id])).toMatchObject({ code: 0, envelope: { results: [{ id, status: "updated" }] } });
  expect(await run(["rollback", id])).toMatchObject({ code: 0, envelope: { bundle: { pinnedCommit: installed.envelope.bundle.pinnedCommit } } });
  expect(await run(["remove", id])).toMatchObject({ code: 0, envelope: { ok: true } });
  expect((await run(["list"])).envelope.plugins).toEqual([]);
  const store = openStore(file); expect(store.handle.prepare("SELECT COUNT(*) AS n FROM skill_library_change").get()?.["n"]).toBe(4); store.close();
});
test("usage is 2, refusals are 3 and an agent cannot install through a local-owner command", async () => {
  const { source, run } = fixture();
  expect(await run(["install"])).toMatchObject({ code: 2, envelope: { ok: false, reason: "usage" } });
  expect(await run(["install", source], false)).toMatchObject({ code: 3, envelope: { ok: false, reason: "person-only" } });
  expect(await run(["update", "missing"])).toMatchObject({ code: 3, envelope: { ok: false, reason: "unknown-plugin" } });
});

test("validation on a new installation creates no state folder or database", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-validate-"))); dirs.push(root);
  const source = join(root, "source"), file = join(root, "new-state", "orders.db"); writePlugin(source, { "SKILL.md": pluginSkill() });
  const output: string[] = [];
  expect(await runOperate("plugin", ["validate", source, "--json"], line => output.push(line), { databaseFile: file })).toBe(0);
  expect(JSON.parse(output[0]!)).toMatchObject({ ok: true, command: "plugin validate", valid: true });
  expect(existsSync(join(root, "new-state"))).toBe(false);
});

test("all plugin mutations refuse an agent even with a password and remembered login", async () => {
  const { file, source, run } = fixture(false);
  const store = openStore(file);
  const added = addApprover(store, "person", new Date());
  if (!added.ok) throw Error("fixture approver");
  writeLoginFileDurably(join(file, "..", "up-login.txt"), "person", added.token);
  const before = store.handle.prepare("SELECT * FROM skill_bundle").all();
  for (const args of [["install", source], ["update"], ["remove", "missing"], ["rollback", "missing"]])
    expect(await run(args, false)).toMatchObject({ code: 3, envelope: { reason: "person-only" } });
  expect(store.handle.prepare("SELECT * FROM skill_bundle").all()).toEqual(before);
  expect(await run(["install", source])).toMatchObject({ code: 3 });
  expect(await run(["install", source, "--as", "person", "--token", added.token])).toMatchObject({ code: 0 });
  store.close();
});
