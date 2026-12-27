#!/usr/bin/env node
// Scripted only. Work a person approved sits behind a plan they haven't: Work, the phone's sheet, the waiting task's own
// page and the Lead's card must all name that plan, then follow it through its build, its result and a failure.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoHorizontalOverflow, option, saveShot, SCRIPTED, untilHydrated, waitFor, watchHydration, world } from "./e2e-kit.mjs";
import { openStore } from "../dist/store.js";

if (option("--journeys", null) !== SCRIPTED) throw Error("Run with --journeys scripted");
if (!option("--output", null)) process.argv.push("--output", "evidence/for-you");
/** `--today`: only take the pictures of these states, on a build without the groups. */
const today = process.argv.includes("--today");
/** `--reads`: also save what the Mac and iPhone apps read in each state, for their own pictures. */
const reads = process.argv.includes("--reads");
const w = await world("for-you");
await w.check("Linked tasks lead with what unblocks them, in every state", [], async () => {
  const { base, auth, cli, page, repo, until } = w;
  const phone = await w.signIn(auth[1], { width: 390, height: 844 });
  await page.setViewportSize({ width: 1280, height: 800 });
  const screens = [[page, "desktop"], [phone, "phone"]];
  const withStore = act => { const store = openStore(w.db); try { return act(store); } finally { store.close(); } };
  const add = (id, title, after = [], options = {}) => {
    cli(["task", "add", title, "--id", id, "--repo", repo, ...auth]);
    cli(["task", "scope", id, "--goal", `${title} works in the shop.`, "--acceptance", `${title} is covered by a test|check`, ...auth]);
    withStore(store => { for (const one of after) assert.deepEqual(store.addEdge(id, one, options), { ok: true }); });
  };
  const approve = id => {
    const shown = cli(["task", "show", id, ...auth]);
    cli(["task", "approve", id, "--yes", "--digest", shown.scope.digest, "--terms", shown.approvalTerms, ...auth]);
  };
  const pictures = async (name, only = screens) => {
    if (reads) for (const [read, path] of [["work", "/work/rows"], ["steps", "/t/service-listings/steps"], ["chat", "/engine/chat"]]) {
      const answer = await w.page.evaluate(async at => { const got = await fetch(at, { headers: { accept: "application/json" } }); return `${got.status}\n${await got.text()}`; }, path);
      writeFileSync(join(w.out, `${name}-${read}.json`), answer.slice(answer.indexOf("\n") + 1));
    }
    for (const [on, size] of only) for (const colorScheme of ["light", "dark"]) {
      await on.emulateMedia({ colorScheme });
      await assertNoHorizontalOverflow(on, name);
      await saveShot(on, `${today ? "today-" : ""}${name}-${size}-${colorScheme}`, w.out, null);
    }
    for (const [on] of only) await on.emulateMedia({ colorScheme: "light" });
  };
  const open = async path => { for (const [on] of screens) { await on.goto(base + path); await untilHydrated(on); } };
  /** Work on both screens shows this one group first: its words, act and rows, and the tab's number. */
  const shows = async (name, id, { words, act, rows, count }) => {
    await open("/?view=needs-you");
    if (!today) for (const [on, size] of screens) {
      const group = on.locator(`[data-for-you] [data-fy="${id}"]`);
      await waitFor(group, `${id} at the head of its group (${size})`, { seen: () => on.locator("[data-work]").innerText() });
      const text = (await group.innerText()).replace(/\s+/g, " ");
      for (const one of words) assert.ok(text.includes(one), `${size}: “${one}” is missing from “${text}”`);
      assert.equal(await group.locator(".so-fy-head .k-btn").innerText(), act);
      assert.deepEqual(await group.locator("[data-fy-row]:visible").evaluateAll(all => all.map(row => row.dataset.fyRow)), rows);
      assert.equal(await on.locator("[data-for-you]").getAttribute("data-for-you"), String(count));
      assert.equal(await on.locator(`[data-row="${id}"]`).count(), 0, "the head is listed once");
      if (size === "phone") for (const box of await group.locator(".so-fy-head .k-btn, .so-fy-row, summary").evaluateAll(all => all.filter(one => one.checkVisibility()).map(one => one.getBoundingClientRect().height))) assert.ok(box >= 44, `a ${box}px touch target`);
    }
    await pictures(name);
  };

  for (const [on] of screens) await watchHydration(on);
  // An open page gains its first group as the tasks are linked, without a reload.
  if (!today) await open("/?view=needs-you");
  add("listing-page", "Listing page and booking");
  add("service-listings", "Service listings", ["listing-page"]);
  add("offerings", "Offerings and checkout", ["service-listings"]);
  add("reminders", "Booking reminders", ["listing-page"]);
  add("receipts", "Emailed receipts");
  for (const id of ["service-listings", "reminders"]) approve(id);
  if (!today) for (const [on, size] of screens) {
    const group = on.locator('[data-fy="listing-page"]').filter({ hasText: "Unblocks 2 approved tasks and 1 more." });
    await waitFor(group, `the group on the open page (${size})`);
    assert.equal(await group.locator(".so-fy-head").evaluate(one => getComputedStyle(one).display), "grid", "its styles came with it");
  }
  await shows("approve", "listing-page", { words: ["Listing page and booking", "Unblocks 2 approved tasks and 1 more.", "Waiting on this", "Approved, starts next", "Needs approval, after Service listings"],
    act: "Review plan", rows: ["service-listings", "offerings", "reminders"], count: 2 });
  if (!today) {
    for (const [on] of screens) assert.equal(await on.locator(".so-card-index h2").first().innerText().then(text => text.replace(/\s*\d+$/, "")), "Other tasks");
    // The list opens and closes from the keyboard, and its row says which.
    const list = page.locator('[data-fy="listing-page"] summary');
    await list.focus();
    await page.keyboard.press("Enter");
    await waitFor(list.filter({ hasText: "Then Service listings and 2 more" }), "the closed list's words");
    // Any other task still opens in place, under the group, and then has the page's one main button.
    for (const [on] of screens) {
      const main = on.locator("[data-for-you] .k-btn-primary");
      assert.equal(await main.count(), 1);
      await on.locator('[data-row="receipts"] .k-row-t').click();
      await waitFor(on.locator('[data-card="receipts"] .k-btn-primary').first(), "the chosen task's own act");
      assert.ok(await on.locator("[data-for-you]").isVisible());
      assert.equal(await main.count(), 0);
    }
    await pictures("other-task");
    // One tap from anywhere on a phone.
    await phone.goto(`${base}/library`);
    await untilHydrated(phone);
    await phone.locator(".k-dock-needs").first().click();
    await waitFor(phone.locator('[role=dialog] [data-fy="listing-page"]'), "the group in the phone's sheet");
    await pictures("sheet", [screens[1]]);
  }

  // The waiting task and the queue say what it waits for, by name, with a link.
  await open("/t/service-listings");
  if (!today) for (const [on] of screens) {
    const line = on.locator("[data-task-status] .so-waits");
    await waitFor(line, "what the task waits for");
    assert.equal(await line.innerText(), "Waits for Listing page and booking");
    assert.equal(await line.locator("a").getAttribute("href"), "/t/listing-page");
    assert.equal(await on.locator('[data-vital="blocked-by"]').count(), 0, "the page says it once");
  }
  await pictures("waiting-task");
  await open("/?view=queued");
  if (!today) for (const [on] of screens) {
    const link = on.locator('[data-row="service-listings"] .so-waits a');
    await waitFor(link, "the blocker's name in the queue");
    assert.equal(await link.innerText(), "Listing page and booking");
  }
  if (!today) {
    await page.locator('[data-row="service-listings"] .k-row-t').click();
    const state = page.locator('[data-work-task="service-listings"]').first();
    await waitFor(state.locator(".so-waits a"), "the blocker's name beside the queue");
    const text = await state.innerText();
    assert.doesNotMatch(text, /listing-page|Blocked by/);
    assert.equal(text.split("Listing page and booking").length, 2, "the panel says it once");
  }
  await pictures("queue");
  if (!today) {
    await phone.locator('[data-row="service-listings"] .so-waits a').click();
    await phone.waitForURL(/\/t\/listing-page$/);
  }

  // The Lead's work card.
  const spec = { root: "card", elements: { card: { type: "Card", props: {}, children: ["builders", "projects"] },
    builders: { type: "Table", props: { source: "builders" }, children: [] }, projects: { type: "Table", props: { source: "projects" }, children: [] } } };
  for (const [on, size] of screens) {
    w.script({ role: "lead", when: [new RegExp(`^Show the work on ${size}`)], answer: { steps: [
      { text: "", calls: [{ name: "find_tools", arguments: { query: "show a card" } }] },
      { text: "", calls: [{ name: "show_card", arguments: { spec } }] }, { text: "Here is the work.", calls: [] }] } });
    await on.goto(`${base}/chat`);
    await on.locator("[data-workspace-composer] textarea").fill(`Show the work on ${size}`);
    await on.keyboard.press("Enter");
    const card = on.locator(".tc-activity").last();
    await waitFor(card, "the Lead's work card", { timeoutMs: 60_000 });
    if (!today) {
      const text = await card.innerText();
      assert.match(text, /0 running/);
      assert.match(text, /1 approval unblocks 3 tasks/);
      assert.match(text, /Listing page and booking/);
      assert.doesNotMatch(text, /queued/);
      assert.match(await card.getByRole("link", { name: "Review plan" }).getAttribute("href"), /^\/t\/listing-page\?version=.*#approve$/);
    }
    await card.scrollIntoViewIfNeeded();
    await pictures("lead", [[on, size]]);
  }

  // Building: the next plan heads the group while no one is needed at the first.
  w.script({ role: "builder", when: [/listing page/i], answer: { stream: [{ hold: "listing-build" }],
    files: { "src/listing.js": "export const listing = id => ({ id });\n" }, conclusion: "Added the listing page." } },
    // What it frees starts building at once, and stays there: only the listing page has a result to review.
    { role: "builder", when: [/service listings|booking reminders/i], answer: { stream: [{ hold: "rest-build" }], conclusion: "Added it." } });
  approve("listing-page");
  await until("the first task to build", () => w.rows("SELECT 1 one FROM run r JOIN task_ref t ON t.id=r.task_ref WHERE t.external_id='listing-page' AND r.outcome IS NULL")[0]);
  await shows("building", "offerings", { words: ["Listing page and booking, building", "Offerings and checkout"], act: "Review plan", rows: [], count: 2 });
  writeFileSync(join(w.provider.dir, "release-listing-build"), "");
  await until("the result", () => w.rows("SELECT 1 one FROM task WHERE id='listing-page' AND state='done'")[0], { timeoutMs: 120_000 });

  // A result that must land first, and a failure with a long list behind it.
  add("search-filters", "Search filters", ["listing-page"], { untilLanded: true });
  approve("search-filters");
  await shows("result", "listing-page", { words: ["Listing page and booking", "Result ready. 1 task waits on your review.", "Search filters", "Approved, starts next"],
    act: "Open result", rows: ["search-filters"], count: 3 });
  add("payments", "Card payments");
  const steps = ["Refunds", "Tips", "Invoices", "Tax lines", "Payouts", "Disputes"];
  steps.forEach((title, at) => add(`pay-${at}`, title, [at < 2 ? "payments" : `pay-${at - 2}`]));
  for (const at of [0, 1]) approve(`pay-${at}`);
  withStore(store => store.setTaskState("payments", "failed", new Date()));
  await shows("failed", "payments", { words: ["Card payments", "Failed. Holding up 6 tasks, 2 approved.", "Then Refunds and 5 more"], act: "Review failure", rows: [], count: 4 });
  if (!today) {
    for (const [on] of screens) {
      const group = on.locator('[data-fy="payments"]');
      await group.locator("summary").click();
      assert.equal(await group.locator("[data-fy-row]:visible").count(), 5);
      await group.getByRole("button", { name: "See all 6" }).click();
      assert.equal(await group.locator("[data-fy-row]:visible").count(), 6);
    }
    await pictures("failed-open");
  }
  const release = () => writeFileSync(join(w.provider.dir, "release-rest-build"), "");
  if (today) return release();
  // A task that also waits for a cancelled one needs its own decision: it stays in the list, and the group says why.
  add("old-checkout", "Old checkout");
  add("gift-cards", "Gift cards");
  add("gift-emails", "Gift card emails", ["gift-cards", "old-checkout"]);
  approve("gift-emails");
  withStore(store => store.setTaskState("old-checkout", "cancelled", new Date()));
  await shows("decision", "gift-cards", { words: ["Gift cards", "Holding up 1 approved task.", "Needs you, Old checkout didn't finish"], act: "Review plan", rows: ["gift-emails"], count: 6 });
  for (const [on, size] of screens) await waitFor(on.locator('.so-card-index [data-row="gift-emails"]'), `the decision on its own row (${size})`);
  for (const [on] of screens) await on.locator('[data-fy="gift-cards"] .so-fy-wait').evaluate(one => one.scrollIntoView({ block: "center" }));
  await pictures("decision");
  release();
}, { mode: SCRIPTED });
await w.finish("For you");
