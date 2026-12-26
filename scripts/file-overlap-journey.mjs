/** Synthetic desktop and phone journey. Run after building dist, with Playwright and Chromium installed. */
import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { ROOT, assertFixtureSafe, isolateEnvironment } from "./settings-journey/fixture.mjs";
import { checkedEnv, ownRoot } from "./e2e-kit.mjs";
import { chromiumLaunchOptions } from "./chrome-launch.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const executablePath = chromium.executablePath();
const output = join(ROOT, "evidence", "file-overlap");
mkdirSync(output, { recursive: true });
const isolated = isolateEnvironment();
ownRoot(isolated.root);
process.env.TMPDIR = join(isolated.root, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });

async function journey(browser, width, height, colorScheme) {
  const { createDemoSandbox } = await import("../dist/demo.js");
  const { createDecisionServer } = await import("../dist/serve.js");
  const { pulseAgentBoard } = await import("../dist/agent-pulse.js");
  const { attemptKeyOf, recordAgentTurn } = await import("../dist/agent-board.js");
  const now = new Date();
  const { store, sandbox, evidenceRoot, lead, seed } = createDemoSandbox(now);
  const server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), repos: seed.repos, demoLead: lead });
  const page = await browser.newPage({ viewport: { width, height }, colorScheme });
  try {
    await new Promise((ready, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ready); });
    const { port } = server.address();
    assertFixtureSafe({ root: isolated.root, liveDb: isolated.liveDb, port, paths: { sandbox, evidenceRoot } });
    const base = `http://127.0.0.1:${port}`;
    const id = "harden-webhook-retries", peer = "retry-interval";
    const ref = store.lookupRef(id);
    const run = store.runsFor(ref.id).find(one => one.role === "builder" && !one.outcome);
    store.createTask({ id: peer, title: "Adjust the retry interval" }, now);
    const taskRef = store.lookupRef(peer).id;
    store.placeTask(taskRef, ref.repo);
    const other = store.startRun({ taskRef, branch: "demo/retry", worktree: join(sandbox, peer), leaseId: peer, runner: run.runner, now,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
    const file = "webhook-delivery-retry-interval-for-temporarily-unavailable-consumers.test.ts";
    async function pulse(run, worktree) {
      const state = { run, attemptKey: attemptKeyOf(store, run), root: evidenceRoot, worktree, status: null, base: [], looking: false };
      recordAgentTurn(store, { run, attemptKey: state.attemptKey, state: "busy", at: new Date() });
      pulseAgentBoard(store, state, new Date());
      while (state.looking) await setImmediate();
    }
    await page.goto(base + server.mintSignInLink(seed.login.name));
    await page.goto(base + "/?view=all");
    const row = page.locator(`[data-row="${id}"]`);
    await row.waitFor();
    assert.equal(await row.locator("[data-file-overlap]").count(), 0);
    for (const [name, number] of [[id, run.id], [peer, other]]) {
      const tree = join(sandbox, name);
      mkdirSync(tree);
      writeFileSync(join(tree, file), name);
      await pulse(number, tree);
    }
    async function inspect(selector, surface) {
      const line = page.locator(selector + " [data-file-overlap]:visible").filter({ hasText: file }).first();
      await line.waitFor();
      assert.match(await line.innerText(), /Adjust the retry interval/);
      await line.scrollIntoViewIfNeeded();
      assert(await line.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight;
      }), surface + " clips the shared filename");
      await page.screenshot({ path: join(output, `synthetic-${width}-${surface}.png`) });
    }
    await page.reload();
    await inspect(`[data-row="${id}"]`, "work");
    await page.goto(base + "/agents?run=" + run.id);
    await inspect("body", "agents");
    await page.goto(base + "/agents?view=live");
    await inspect(`[data-live-tile="${run.id}"]`, "fleet");
    await page.goto(base + "/t/" + id);
    await inspect("[data-task-page]", "task");
    renameSync(join(sandbox, peer), join(sandbox, "missing"));
    await pulse(other, join(sandbox, peer));
    await page.reload();
    await page.locator("[data-task-page]").waitFor();
    assert.equal(await page.locator("[data-task-page] [data-file-overlap]").count(), 0);

    const ready = "fix-payout-rounding";
    const result = store.runsFor(store.lookupRef(ready).id).find(one => one.role === "builder");
    await page.goto(`${base}/t/${ready}?tab=result&run=${result.id}`);
    await page.locator('a[data-result-tab="changes"]').click();
    const diff = page.locator('[data-result-view="changes"] details.diff-file').first();
    if (!await diff.evaluate(el => el.open)) await diff.locator("summary").click();
    await diff.locator("[data-diff-file]").first().waitFor();
    await page.locator('a[href="#request-changes"]:visible').first().click();
    await page.locator('#comment-form textarea[name="note"]').fill("Please add a refund example to the half-cent rounding tests.");
    const immediate = page.locator("#comment-form [data-build-now]");
    if (await immediate.count()) await immediate.uncheck();
    await Promise.all([page.waitForNavigation(), page.locator("button[data-request-changes]").click()]);
    assert.equal(store.lookupRef(ready + "-v2")?.revisionOf, ready);
  } finally {
    await page.close();
    lead.stop();
    await new Promise(done => server.close(done));
    store.close();
  }
}

let browser;
try {
  browser = await chromium.launch(chromiumLaunchOptions({ executablePath, headless: true, env: checkedEnv() }, { ephemeral: true }));
  await journey(browser, 1440, 900, "light");
  await journey(browser, 390, 844, "dark");
} finally {
  await browser?.close();
  isolated.restore();
}
