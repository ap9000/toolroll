/** Synthetic desktop and phone journey. Run after building dist, with Playwright and Chromium installed. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ROOT, assertFixtureSafe, isolateEnvironment } from "./settings-journey/fixture.mjs";
import { checkedEnv, ownRoot } from "./e2e-kit.mjs";
import { chromiumLaunchOptions } from "./chrome-launch.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const executablePath = chromium.executablePath();
const output = join(ROOT, "evidence", "saved-diff");
mkdirSync(output, { recursive: true });
const isolated = isolateEnvironment();
ownRoot(isolated.root);
process.env.TMPDIR = join(isolated.root, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });

async function journey(browser, width, height, colorScheme) {
  const { runAssignmentCommand } = await import("../dist/assignment-adapters.js");
  const { createDemoSandbox } = await import("../dist/demo.js");
  const { createDecisionServer } = await import("../dist/serve.js");
  const now = new Date();
  const { store, sandbox, evidenceRoot, lead, seed } = createDemoSandbox(now);
  const server = createDecisionServer({ store, evidenceRoot, clock: () => new Date(), repos: seed.repos, demoLead: lead });
  const page = await browser.newPage({ viewport: { width, height }, colorScheme });
  try {
    await new Promise((ready, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ready); });
    const { port } = server.address();
    assertFixtureSafe({ root: isolated.root, liveDb: isolated.liveDb, port, paths: { sandbox, evidenceRoot } });
    const base = `http://127.0.0.1:${port}`;
    // Model a verified, older capture that stripped only the opening line's content and sign.
    const ready = "fix-payout-rounding";
    const result = store.runsFor(store.lookupRef(ready).id).find(one => one.role === "builder");
    const artifact = store.artifactsFor(result.id).find(one => one.kind === "terminal-diff");
    const path = join(evidenceRoot, artifact.key);
    const body = "synthetic" + "Tail".repeat(7);
    const original = readFileSync(path, "utf8");
    const patch = original.slice(0, original.lastIndexOf("@@ -")) +
      "@@ -0,0 +1,9 @@\n[redacted: private-key detected on this line]\n" + "+" + body.repeat(1200) + "\n" + ("+" + body + "\n").repeat(7);
    writeFileSync(path, patch);
    store.handle.prepare("UPDATE artifact SET sha256=?, bytes_original=?, bytes_stored=?, redacted=1 WHERE id=?")
      .run(createHash("sha256").update(patch).digest("hex"), Buffer.byteLength(patch), Buffer.byteLength(patch), artifact.id);
    const output = [];
    assert.equal(runAssignmentCommand(["show", ready], new Map(), {
      store, now, evidenceRoot, json: false, write: line => output.push(line),
    }), 0);
    assert.match(output.join(""), /Math.round/);
    assert(!output.join("").includes(body));
    await page.goto(base + server.mintSignInLink(seed.login.name));
    await page.goto(`${base}/t/${ready}?tab=result&run=${result.id}`);
    await page.locator('a[data-result-tab="changes"]').click();
    const files = page.locator('[data-result-view="changes"] details.diff-file');
    for (const name of ["src/payout.ts", "src/payout.test.ts"]) {
      const file = files.filter({ hasText: name }).first();
      if (!await file.evaluate(el => el.open)) await file.locator("summary").click();
      await file.locator("[data-diff-file]").first().waitFor();
      assert(!(await file.innerText()).includes(body));
      assert.match(await file.innerText(), name.endsWith("test.ts") ? /hidden/ : /Math.round/);
    }
    assert(!(await page.content()).includes(body));
    const fragment = `${base}/r/${result.id}?fragment=diff-file&path=`;
    for (const suffix of ["", "&format=json"]) {
      const file = await page.request.get(fragment + "src/payout.test.ts" + suffix);
      assert.equal(file.status(), 200);
      const lines = await file.text();
      assert(!lines.includes(body) && lines.includes("hidden"));
    }
    assert.equal((await page.request.get(fragment + "missing")).status(), 404);
    const download = await page.request.get(`${base}/r/${result.id}/evidence/${artifact.id}`);
    assert.equal(download.status(), 200);
    const text = await download.text();
    assert(!text.includes(body) && text.includes("Math.round"));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await files.filter({ hasText: "src/payout.test.ts" }).first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `synthetic-changes-${width}.png`) });
    await page.locator('a[href="#request-changes"]:visible').first().click();
    await page.locator('#comment-form textarea[name="note"]').fill("Remove the private key from the test fixture and use a generated example.");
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
