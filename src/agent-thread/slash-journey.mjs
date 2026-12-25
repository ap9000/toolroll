/** Scripted Direct Chat journey. Run after building dist. The fixture has no worker or agent. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { chromiumLaunchOptions } from "../../scripts/chrome-launch.mjs";
import { assertNoHorizontalOverflow, checkedEnv, loadPlaywright, ownRoot, saveShot } from "../../scripts/e2e-kit.mjs";
import { isolateEnvironment, OWNER, startFixture } from "../../scripts/settings-journey/fixture.mjs";

const { chromium } = await loadPlaywright();
const executablePath = chromium.executablePath();
const world = isolateEnvironment();
ownRoot(world.root);
const out = resolve("evidence/slash-journey");
let browser;
try {
  mkdirSync(out, { recursive: true });
  browser = await chromium.launch(chromiumLaunchOptions({ executablePath, env: checkedEnv() }, { ephemeral: true }));
  const { DirectChatHost } = await import("../../dist/agent-thread/direct-host.js");
  const { capabilityDirectory, discoverFromTurnLine, cacheDiscoveredCapabilities } = await import("../../dist/agent-thread/provider-capabilities.js");
  const { verifyApproverStanding } = await import("../../dist/principal.js");
  const { subscriptionCredentialKey } = await import("../../dist/converse.js");
  for (const [width, height, colorScheme] of [[1440, 900, "light"], [390, 844, "dark"]]) {
    const fixture = await startFixture({ ...world, kind: "models" });
    const { repo, paths, store, base } = fixture;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme, hasTouch: width === 390, reducedMotion: "reduce" });
    const shot = async name => {
      await assertNoHorizontalOverflow(page, name);
      await saveShot(page, `synthetic-${width}-${name}`, out, null);
    };
    try {
      await page.context().addCookies([await fixture.cookieFor(OWNER)]);
      const now = new Date(), owner = OWNER.name, generation = store.accountOf(owner).generation;
      const host = new DirectChatHost(store, {
        stateRoot: paths.dir, locateBinary: () => "unused",
        prepareClone: ({ gitDir }) => ({ gitDir, baseSha: "a".repeat(40), configSha256: "b".repeat(64), mainDirtyFiles: [] }),
      });
      const made = await host.createThread({ owner, localGeneration: null, accountGeneration: generation, repo,
        requestId: "1".repeat(32), provider: "claude", modelId: "opus", prompt: "/model" });
      host.close();
      assert(made.ok, made.error);
      const id = made.thread.id, url = base + "/direct-chats/" + id;
      const box = page.locator("#direct-chat-reply");
      const send = async text => {
        await box.fill(text);
        await Promise.all([page.waitForNavigation(), width === 390 ? page.getByRole("button", { name: "Send", exact: true }).tap() : box.press("Enter")]);
      };
      await page.goto(url);
      await send("/goal Document discount rounding");
      await page.locator("[data-turn]").last().getByText(/No approval card was made/).waitFor();
      await shot("no-lead");
      assert.equal(store.handle.prepare("SELECT count(*) AS n FROM lead_proposal").get().n, 0);

      const { who } = verifyApproverStanding(store, owner, generation, [repo], "personal");
      store.setChatConfig({ provider: "claude-subscription", model: "opus", dailyTurns: 10, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, owner, now);
      for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "claude-opus-5-5", owner, now);
      store.mintLeadSession({ approver: owner, approverGeneration: generation, credentialKey: subscriptionCredentialKey("claude-subscription"),
        ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "synthetic" }, now);
      store.openLeadThread(owner, who, now);
      const init = { type: "system", subtype: "init", slash_commands: ["review", "usage", "loop"] };
      cacheDiscoveredCapabilities(capabilityDirectory(paths.dir, id), "claude", discoverFromTurnLine(JSON.stringify(init), "claude"), now);
      const response = await page.request.get(base + "/engine/direct-chats/" + id);
      assert.equal(response.status(), 200);
      const detail = await response.json();
      assert.deepEqual(detail.providerCapabilities.commands.map(command => command.name), init.slash_commands);
      assert.equal(detail.slashCommands.find(command => command.name === "loop").kind, "builtin");
      const count = table => store.handle.prepare("SELECT count(*) AS n FROM " + table).get().n;
      const work = () => ["task", "flow", "lead_sweep", "chat_turn"].map(count);
      const before = work();
      for (const [name, args, operation] of [
        ["swarm", "Check discount rounding | Check the subtotal | Check the receipt", "sweep_file"],
        ["loop", "daily 09:00 | Check for changes to the return policy", "flow_create"],
        ["goal", "Explain how to apply discounts to an order with multiple shipments. Include a worked example for a partial return, show where rounding happens, and keep the instructions short enough to print on one page.", "direct_chat_promote"],
      ]) {
        await page.goto(url);
        await box.fill("/");
        await page.locator('[data-slash-option="review"]').waitFor();
        assert.equal(await page.locator('[data-slash-option="loop"]').count(), 1);
        if (name === "swarm") await shot("commands");
        await box.fill("/" + name);
        if (width === 390) await page.locator(`[data-slash-option="${name}"]`).tap();
        else await box.press("Tab");
        assert.equal(await box.inputValue(), "/" + name + " ");
        await send("/" + name + " " + args);
        const proposal = Number(new URL(page.url()).pathname.match(/^\/chat\/action\/(\d+)$/)?.[1]);
        assert(proposal, "Expected the review page");
        const form = page.locator(`form[action="/chat/proposal/${proposal}/confirm"]`);
        await form.waitFor();
        assert.equal(await form.locator('[name="confirm"]').isChecked(), false);
        assert.equal(store.getLeadProposal(proposal).state, "pending");
        assert.equal(store.getLeadProposal(proposal).payload.operation, operation);
        assert.deepEqual(work(), before);
        await shot(name);
        if (name === "goal") {
          await form.locator('[name="confirm"]').check();
          await Promise.all([page.waitForNavigation(), form.locator('button[type="submit"]').click()]);
          assert.equal(store.getLeadProposal(proposal).state, "confirmed");
          assert.equal(count("task"), before[0] + 1);
        }
      }
    } finally {
      await page.close();
      await fixture.close();
    }
  }
} finally {
  await browser?.close();
  world.restore();
}
