/** Synthetic approval. The fixture has its own project and database at each width. */
import assert from "node:assert/strict";
import { OWNER } from "./fixture.mjs";

export const about = "Review check access before approval, recover from an invalid suite ID and save";

export const actions = [{
  name: "approve-review-check",
  async run({ page, fixture, goto, probes, shot, width }) {
    const { kitSave } = await import("../e2e-kit.mjs");
    const { listReviewChecks } = await import("../../dist/review-checks.js");
    const checks = () => listReviewChecks(fixture.store, fixture.repo);
    await page.emulateMedia({ colorScheme: width <= 600 ? "dark" : "light" });
    await goto("/settings/checks?repo=" + encodeURIComponent(fixture.repo) + "#review-checks");
    const section = page.locator("#review-checks");
    assert.equal(checks().length, 0);
    await shot("empty");
    await section.getByText("Approve review check", { exact: true }).first().press("Enter");
    const form = page.locator("#review-check-approve-form");
    await form.waitFor();
    assert.match(await section.innerText(), /read-only/i);
    assert.match(await section.innerText(), /network/i);
    assert.doesNotMatch(await section.innerText(), /offline|zero credentials|unavailable/i);
    const id = form.locator("input[name=command_id]");
    const command = form.locator("textarea[name=command]");
    await command.fill("npm test -- " + "packages/".repeat(50) + "orders.test.js");
    await id.fill("invalid id");
    const findings = await probes.noOverflow(page);
    if (width <= 600) findings.push(...await probes.targets(page));
    await shot("before-approval");
    await assert.rejects(kitSave(page, form, { password: OWNER.password }), /was refused/);
    assert.equal(checks().length, 0);
    await shot("refused");
    await id.fill("orders");
    await command.fill("npm test -- orders.test.js");
    await kitSave(page, form, { password: OWNER.password });
    await section.getByText(/orders.*orders.test.js/).first().waitFor();
    assert.equal(checks()[0]?.command, "npm test -- orders.test.js");
    await shot("approved");
    return findings;
  },
}];
