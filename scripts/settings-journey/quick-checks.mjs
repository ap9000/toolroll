/** Scripted, synthetic add through Projects. The runner gives each width its own installation. */
import assert from "node:assert/strict";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OWNER } from "./fixture.mjs";

export const about = "Add a project, skip suggestions, then edit and approve a quick check";

export const actions = [{
  name: "add-quick-check",
  async run({ page, fixture, goto, probes, shot, width }) {
    const { kitSave } = await import("../e2e-kit.mjs");
    const repo = join(fixture.paths.projects, "delivery-notifications");
    cpSync(fixture.repo, repo, { recursive: true });
    const scripts = { "check:quick": "touch ran", typecheck: "tsc --noEmit", lint: "eslint .", test: "node --test" };
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts }));
    const saved = () => fixture.store.liveVerifyCommand("quick:" + repo);
    await page.emulateMedia({ colorScheme: width <= 600 ? "dark" : "light" });
    async function addProject(path) {
      await goto("/projects?return=/projects");
      await page.getByRole("button", { name: "Add project", exact: true }).first().click();
      const add = page.locator('form[action="/projects/open"]:has(input[name=via])');
      await add.locator("input[name=path]").fill(path);
      await add.getByRole("button", { name: "Add and open" }).click();
    }
    // No recognised checks. An unreadable manifest mustn't block opening the project.
    const docs = join(fixture.paths.projects, "documentation");
    cpSync(fixture.repo, docs, { recursive: true });
    writeFileSync(join(docs, "package.json"), "{");
    await addProject(docs);
    await page.waitForURL(fixture.base + "/projects");
    assert.equal(fixture.store.liveVerifyCommand("quick:" + docs), null);
    await goto("/settings/checks?repo=" + encodeURIComponent(docs) + "#quick-check");
    await page.locator("#quick-form-command").waitFor();
    assert.equal(await page.locator("#quick-form-command").inputValue(), "");
    await shot("empty");

    await addProject(repo);
    const form = page.locator("#quick-form");
    const command = form.locator("textarea[name=command]");
    await command.waitFor();
    assert.equal(await command.inputValue(), "");
    assert.equal(await form.getByRole("button", { name: /npm run/ }).count(), 3);
    await form.getByRole("button", { name: /check:quick .*best/i }).waitFor();
    assert.equal(saved(), null);
    const findings = await probes.noOverflow(page);
    if (width <= 600) findings.push(...await probes.targets(page));
    await shot("suggestions");
    await page.getByRole("link", { name: "Skip", exact: true }).click();
    await page.waitForURL(fixture.base + "/projects");
    assert.equal(saved(), null);

    await goto("/settings/checks?repo=" + encodeURIComponent(repo) + "#quick-check");
    await form.getByRole("button", { name: "npm run typecheck" }).press("Enter");
    assert.equal(await command.inputValue(), "npm run typecheck");
    assert.equal(saved(), null);
    const edited = "npm run typecheck -- --pretty false";
    const long = edited + " --project " + "packages/".repeat(230) + "tsconfig.json";
    await command.fill(long);
    await assert.rejects(kitSave(page, form, { password: OWNER.password }), /was refused/);
    assert.equal(saved(), null);
    assert.equal(await command.inputValue(), long);
    findings.push(...await probes.noOverflow(page));
    await shot("refused");
    await command.fill(edited);
    await kitSave(page, form, { password: OWNER.password });
    await page.locator("#quick-check").getByText(edited, { exact: true }).waitFor();
    assert.equal(saved()?.command, edited);
    assert.equal(fixture.store.liveVerifyCommand(repo), null);
    assert.equal(existsSync(join(repo, "ran")), false);
    await shot("approved");
    return findings;
  },
}];
