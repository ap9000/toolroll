#!/usr/bin/env node
/**
 * Scripted end-to-end web journey for Roadmap Slice 1C — "Swipe to decide" (`scripts/e2e-kit.mjs`):
 * Desktop (1440x900) and Phone (390x844) covering:
 * - Off by default on Work (/): zero lazy deck CSS/JS loaded on default Work
 * - Per-device opt-in in Settings -> Appearance -> "Swipe to decide" (does not leak to another device)
 * - Lazy CSS (`chunk-decide-deck.<hash>.css`) loaded only on `/?view=deck` when opted in
 * - Pointer drag with lean + bookmark (outlined before commit threshold, solid at threshold)
 * - 4-second local Undo hold (`z` restores card unsent; expiry sends exact existing endpoint)
 * - Approve routine plan from deck (via real `/t/:id/approve` in-place flow)
 * - Send back plan with realistic note (via `/t/:id/plan`)
 * - Roadmap Inbox triage: right -> Next up, left -> Archive, up -> Turn into task (unapproved task)
 * - Gated cards: protected work shows top reason banner and opens card on swipe; security-finding
 *   Roadmap item blocks left-swipe archive with danger reason banner
 * - Arrows & count menu navigate between cards without answering
 * - Phone 390x844 layout (zero horizontal overflow, >=44px tap targets, no fixed-control overlap)
 * - `prefers-reduced-motion: reduce` button fallback
 *
 * Usage:
 *   node scripts/decide-deck-e2e.mjs --journeys scripted --skip-build [--shots-dir <dir>] [--output <dir>]
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { assertNoHorizontalOverflow, option, saveShot as saveJourneyShot, SCRIPTED, untilHydrated, watchHydration, world } from "./e2e-kit.mjs";
import { openStore } from "../dist/store.js";
import { fileTaskProposal } from "../dist/proposal.js";
import { propose } from "../dist/scope.js";

const shotsDir = option("--shots-dir", null) ? resolve(option("--shots-dir", "")) : null;
if (shotsDir !== null) mkdirSync(shotsDir, { recursive: true });

const w = await world("decide-deck", {});
const { base, page, cli, rows, auth, signIn, until } = w;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const saveShot = (on, name) => saveJourneyShot(on, name, w.out, shotsDir);

async function assertDeckCssLoaded(on, label) {
  const info = await on.evaluate(() => {
    const links = [...document.querySelectorAll('head link[rel="stylesheet"]')];
    const deckLinks = links.filter(link => /^\/assets\/chunk-decide-deck\.[0-9a-f]{64}\.css$/.test(link.getAttribute("href") ?? ""));
    const link = deckLinks[0] ?? null;
    const loaded = link !== null && !link.disabled && (() => {
      try { return link.sheet !== null && link.sheet.cssRules.length > 0; } catch { return false; }
    })();
    return { count: deckLinks.length, loaded };
  });
  assert(info.count === 1, `${label}: expected 1 lazy decideDeck stylesheet link in <head>, found ${info.count}`);
  assert(info.loaded, `${label}: lazy decideDeck stylesheet failed to load CSS rules`);
}

async function jumpToCard(on, titleFragment) {
  await on.locator("[data-deck-count]").click();
  const menuItem = on.locator(".k-menu button", { hasText: titleFragment }).first();
  await menuItem.waitFor({ state: "visible", timeout: 10_000 });
  await menuItem.click();
  await on.locator("[data-deck-card]", { hasText: titleFragment }).waitFor({ state: "visible", timeout: 10_000 });
}

// ---- 1. Seed realistic cards + verify off by default & zero lazy deck CSS/JS on default Work ------------------------

await w.check("Swipe to decide is off by default and loads zero lazy deck assets on default Work", [], async () => {
  // Seed realistic cards in the throwaway world's DB + CLI:
  // - Routine plan (approvable from deck while session password is fresh)
  // - Send-back plan (opens note composer)
  // - Protected-work gated plan (requires password on task page)
  // - 4 Roadmap Inbox items (Next up + Undo, Archive, Turn into task, Security finding blocked archive)
  const store = openStore(w.db);
  try {
    const now = new Date();
    store.recordProviderBilling("claude", "subscription", now);
    store.setApprovalRules(w.repo, { protectedPaths: ["security/**"], protectProject: false, notRequester: false }, "alex", now);

    const seedPlan = (id, title, goal, touches) => {
      const filed = fileTaskProposal(store, { id, title, repo: w.repo, filedVia: "cli", planning: "skip" }, now);
      assert(filed.ok, `seedPlan ${id}: ${filed.reason}`);
      propose(store, {
        taskId: id,
        goal,
        touches,
        acceptance: [{ id: "c1", statement: "Checks pass cleanly", how: null, evidence: ["manual-review"] }],
        now,
      });
    };
    seedPlan("deck-approve", "Add rate-limit remaining header to webhook replies", "Expose X-RateLimit-Remaining so clients can pace retries.", ["src/webhook.ts"]);
    seedPlan("deck-sendback", "Compact mobile filter strip on Work", "Keep segment pills aligned on 390px viewports without wrapping.", ["src/ui/work.css"]);
    seedPlan("deck-gated", "Rotate webhook HMAC signing keys", "Rotate signing keys and verify dual-key verification during cutover.", ["security/hmac-keys.ts"]);
  } finally {
    store.close();
  }

  cli(["roadmap", "add", "Add keyboard hint footer to Deck view", "--repo", w.repo, "--column", "inbox", "--priority", "2", "--body", "Show left, right and z undo cues calmly.", ...auth]);
  cli(["roadmap", "add", "Retire unused legacy polling shim", "--repo", w.repo, "--column", "inbox", "--priority", "1", "--body", "Replaced by workspace events stream.", ...auth]);
  cli(["roadmap", "add", "Cache diff hunks across file switches", "--repo", w.repo, "--column", "inbox", "--priority", "3", "--body", "Avoid re-parsing unchanged diff chunks when stepping between files.", ...auth]);
  cli(["roadmap", "add", "Audit symlink traversal in archive extractor", "--repo", w.repo, "--column", "inbox", "--priority", "3", "--schema", "security-finding@1", "--field", "severity=high", "--field", "surface=extractor", ...auth]);

  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-work]", { timeout: 15_000 });
  const deckTabCount = await page.locator('a[href*="view=deck"]').count();
  assert(deckTabCount === 0, `expected 0 Deck tabs when opt-in is off, saw ${deckTabCount}`);

  const hasLazyDeckCss = await page.evaluate(() =>
    [...document.querySelectorAll('link[rel="stylesheet"]')].some(link => (link.getAttribute("href") ?? "").includes("chunk-decide-deck.")));
  assert(!hasLazyDeckCss, "default Work (/) unexpectedly linked lazy decideDeck stylesheet");

  const hasLazyDeckJs = await page.evaluate(() =>
    performance.getEntriesByType("resource").some(entry => /chunk-decide-deck\./.test(entry.name)));
  assert(!hasLazyDeckJs, "default Work (/) unexpectedly fetched lazy decide-deck JS chunk");

  // Direct visit to /?view=deck while off shows calm empty state pointing to Settings.
  await page.goto(`${base}/?view=deck`, { waitUntil: "domcontentloaded" });
  await page.locator(".k-empty", { hasText: "Swipe to decide is off on this device" }).waitFor({ state: "visible", timeout: 10_000 });
}, { mode: SCRIPTED });

// ---- 2. Per-device opt-in in Settings -> Appearance -----------------------------------------------------------------

await w.check("Opting in via Settings -> Appearance enables Deck on this device only", ["Swipe to decide is off by default and loads zero lazy deck assets on default Work"], async () => {
  // The form carries this browser's key only once the page's script runs: a click before then posts without it (403).
  await watchHydration(page);
  await page.goto(`${base}/settings/general`, { waitUntil: "domcontentloaded" });
  await untilHydrated(page);
  const swipeRow = page.locator("form", { hasText: "Swipe to decide" }).first();
  await swipeRow.waitFor({ state: "visible", timeout: 15_000 });
  await Promise.all([
    // The save itself, not the page that was already loaded: a page opened before it lands still sees the deck off.
    page.waitForResponse(r => new URL(r.url()).pathname === "/settings/appearance" && r.request().method() === "POST"),
    swipeRow.getByRole("button", { name: "On", exact: true }).click(),
  ]).then(async ([saved]) => {
    if (saved.status() < 400) return;
    const headers = saved.headers();
    const said = (await saved.text().catch(() => "")).replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Swipe to decide didn't save (${saved.status()}${headers["x-toolroll-refused"] ? `, refused: ${headers["x-toolroll-refused"]}` : ""}): ${said.slice(0, 300)}`);
  });
  await page.locator("form", { hasText: "Swipe to decide" }).first().getByRole("button", { name: "On", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "01-web-desktop-appearance-opt-in");

  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.locator('a[href*="view=deck"]').first().waitFor({ state: "visible", timeout: 10_000 });
  await page.locator('a[href*="view=deck"]').first().click();
  await page.waitForSelector("[data-decide-deck='ready']", { timeout: 15_000 });
  await assertDeckCssLoaded(page, "desktop /?view=deck");
  await assertNoHorizontalOverflow(page, "desktop deck");
  await saveShot(page, "02-web-desktop-deck");
}, { mode: SCRIPTED });

// ---- 3. Pointer drag bookmark + 4s Undo hold + Roadmap Inbox (Next up, Archive, Turn into task, Security finding) ---

await w.check("Pointer drag bookmark, 4s undo cancel, and Roadmap Inbox triage (Next up, Archive, Turn into task, security finding)", ["Opting in via Settings -> Appearance enables Deck on this device only"], async () => {
  // Jump to rm-1 via count menu (moves without answering).
  await jumpToCard(page, "Add keyboard hint footer to Deck view");

  // Perform a real pointer drag partway right to verify bookmark slides out outlined, then solid past threshold!
  const cardBox = await page.locator("[data-deck-card]").boundingBox();
  assert(cardBox !== null, "card bounding box missing");
  const startX = cardBox.x + cardBox.width * 0.4;
  const startY = cardBox.y + cardBox.height * 0.35;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 52, startY, { steps: 6 });
  const midAttrs = await page.locator('[data-deck-bookmark="right"]').evaluate(el => ({
    visible: el.getAttribute("data-visible"),
    solid: el.getAttribute("data-solid"),
    text: el.textContent?.trim(),
  }));
  assert(midAttrs.visible === "true" && midAttrs.solid === "false" && midAttrs.text === "Next up", `unexpected mid-drag bookmark: ${JSON.stringify(midAttrs)}`);

  await page.mouse.move(startX + 125, startY, { steps: 8 });
  const solidAttrs = await page.locator('[data-deck-bookmark="right"]').evaluate(el => ({
    visible: el.getAttribute("data-visible"),
    solid: el.getAttribute("data-solid"),
  }));
  assert(solidAttrs.visible === "true" && solidAttrs.solid === "true", `expected solid bookmark at commit threshold: ${JSON.stringify(solidAttrs)}`);
  await saveShot(page, "03-web-desktop-drag-bookmark");

  // Release -> enters 4s local Undo hold (nothing sent to SQLite yet!).
  await page.mouse.up();
  await page.locator('[data-deck-undo="roadmap:rm-1"]').waitFor({ state: "visible", timeout: 5_000 });
  await saveShot(page, "04-web-desktop-undo-hold");
  const colDuringHold = rows("SELECT column_id FROM roadmap_item WHERE id = 1")[0]?.column_id;
  assert(colDuringHold === "inbox", `rm-1 moved prematurely during 4s undo window (column=${colDuringHold})`);

  // Press `z` to undo -> card returns, still in inbox!
  await page.keyboard.press("z");
  await page.locator('[data-deck-card="roadmap:rm-1"]').waitFor({ state: "visible", timeout: 5_000 });
  assert(rows("SELECT column_id FROM roadmap_item WHERE id = 1")[0]?.column_id === "inbox", "rm-1 should remain in inbox after undo");

  // Commit Next up via ArrowRight and wait for the 4s undo window to commit to SQLite.
  await page.keyboard.press("ArrowRight");
  await page.locator('[data-deck-undo="roadmap:rm-1"]').waitFor({ state: "visible", timeout: 5_000 });
  await until("rm-1 moved to next_up after undo window", () => rows("SELECT column_id FROM roadmap_item WHERE id = 1")[0]?.column_id === "next_up", 12_000);

  // Archive rm-2 via ArrowLeft.
  await jumpToCard(page, "Retire unused legacy polling shim");
  await page.keyboard.press("ArrowLeft");
  await page.locator('[data-deck-undo="roadmap:rm-2"]').waitFor({ state: "visible", timeout: 5_000 });
  await until("rm-2 archived after undo window", () => rows("SELECT archived_at FROM roadmap_item WHERE id = 2")[0]?.archived_at != null, 12_000);

  // Turn rm-3 into an unapproved task via ArrowUp.
  await jumpToCard(page, "Cache diff hunks across file switches");
  await page.keyboard.press("ArrowUp");
  await page.locator('[data-deck-undo="roadmap:rm-3"]').waitFor({ state: "visible", timeout: 5_000 });
  await until("rm-3 promoted to unapproved task", () => rows("SELECT task_id FROM roadmap_item_task WHERE item_id = 3").length === 1, 12_000);
  const promotedTaskId = rows("SELECT task_id FROM roadmap_item_task WHERE item_id = 3")[0].task_id;
  const approvedDigest = rows(`SELECT approved_digest FROM task_scope WHERE task_id = '${promotedTaskId.replace(/'/g, "''")}'`)[0]?.approved_digest ?? null;
  assert(approvedDigest === null, `promoted task ${promotedTaskId} must stay unapproved`);

  // Security finding rm-4: left swipe Archive is blocked with top danger reason banner and stays unarchived!
  await jumpToCard(page, "Audit symlink traversal in archive extractor");
  await page.keyboard.press("ArrowLeft");
  const secReason = await page.locator("[data-deck-reason]").innerText();
  assert(/security finding/i.test(secReason), `expected security-finding reason banner, got: ${secReason}`);
  assert(rows("SELECT archived_at FROM roadmap_item WHERE id = 4")[0]?.archived_at == null, "security finding must never be archived by swipe");
}, { mode: SCRIPTED });

// ---- 4. Approve plan, Send back with note, and Gated card opens card ------------------------------------------------

await w.check("Approve plan, Send back with note, and Gated card opens task page", ["Pointer drag bookmark, 4s undo cancel, and Roadmap Inbox triage (Next up, Archive, Turn into task, security finding)"], async () => {
  // Approve routine plan (`deck-approve`) via right swipe -> commits after 4s undo window.
  await jumpToCard(page, "Add rate-limit remaining header to webhook replies");
  await page.keyboard.press("ArrowRight");
  await page.locator('[data-deck-undo="task:deck-approve"]').waitFor({ state: "visible", timeout: 5_000 });
  await until("deck-approve plan approved after undo window", () => {
    const row = rows("SELECT approved_digest FROM task_scope WHERE task_id = 'deck-approve'")[0];
    return row?.approved_digest != null;
  }, 12_000);

  // Send back plan (`deck-sendback`) via left swipe -> opens note sheet -> submits realistic note.
  await jumpToCard(page, "Compact mobile filter strip on Work");
  await page.keyboard.press("ArrowLeft");
  await page.locator("[data-deck-note-sheet]").waitFor({ state: "visible", timeout: 5_000 });
  await page.locator("[data-deck-note-input]").fill("Keep the segment strip scrollable on 390px screens and keep tap targets at least 44px tall.");
  await saveShot(page, "05-web-desktop-send-back-note");
  await page.locator("[data-deck-note-submit]").click();
  await page.locator("[data-deck-note-sheet]").waitFor({ state: "hidden", timeout: 10_000 });
  await until("deck-sendback restarted planning with note", () => {
    const row = rows("SELECT plan FROM task_ref WHERE external_id = 'deck-sendback'")[0];
    return row?.plan === "requested";
  }, 10_000);

  // Gated card (`deck-gated`, protected work): shows top reason banner; right swipe navigates to task page without approving!
  await jumpToCard(page, "Rotate webhook HMAC signing keys");
  const gatedReason = await page.locator("[data-deck-reason]").innerText();
  assert(/password|protected/i.test(gatedReason), `expected gated card reason banner, got: ${gatedReason}`);
  await saveShot(page, "06-web-desktop-gated-card");
  await Promise.all([
    page.waitForURL(/\/t\/deck-gated/, { timeout: 10_000 }),
    page.keyboard.press("ArrowRight"),
  ]);
  const gatedApproved = rows("SELECT approved_digest FROM task_scope WHERE task_id = 'deck-gated'")[0]?.approved_digest ?? null;
  assert(gatedApproved === null, "gated card must never be approved by swipe alone");
}, { mode: SCRIPTED });

// ---- 5. Phone viewport (390x844) + per-device isolation + prefers-reduced-motion ------------------------------------

await w.check("Phone viewport (390x844) and prefers-reduced-motion fallback work cleanly with zero overflow", ["Approve plan, Send back with note, and Gated card opens task page"], async () => {
  // Fresh phone device starts with Swipe to decide OFF (per-device cookie isolation).
  const phone = await signIn("alex", { width: 390, height: 844 });
  await phone.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector("[data-work]", { timeout: 15_000 });
  assert((await phone.locator('a[href*="view=deck"]').count()) === 0, "phone device must not inherit desktop opt-in cookie");

  // Opt in on phone device via Settings -> Appearance.
  // The form carries this browser's key only once the page's script runs: a click before then posts without it (403).
  await watchHydration(phone);
  await phone.goto(`${base}/settings/general`, { waitUntil: "domcontentloaded" });
  await untilHydrated(phone);
  const form = phone.locator("form", { hasText: "Swipe to decide" }).first();
  await form.waitFor({ state: "visible", timeout: 15_000 });
  await Promise.all([
    // The save itself, not the page that was already loaded: a page opened before it lands still sees the deck off.
    phone.waitForResponse(r => new URL(r.url()).pathname === "/settings/appearance" && r.request().method() === "POST"),
    form.getByRole("button", { name: "On", exact: true }).click(),
  ]).then(async ([saved]) => {
    if (saved.status() < 400) return;
    const headers = saved.headers();
    const said = (await saved.text().catch(() => "")).replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Swipe to decide didn't save (${saved.status()}${headers["x-toolroll-refused"] ? `, refused: ${headers["x-toolroll-refused"]}` : ""}): ${said.slice(0, 300)}`);
  });

  await phone.goto(`${base}/?view=deck`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector("[data-decide-deck='ready']", { timeout: 15_000 });
  await assertDeckCssLoaded(phone, "phone /?view=deck");
  await assertNoHorizontalOverflow(phone, "phone deck");

  // Verify comfortable >=44px tap targets on phone and no fixed KDock overlap.
  const phoneMetrics = await phone.evaluate(() => {
    const btns = [...document.querySelectorAll(".dd-actions .k-btn, .dd-bar .k-btn")];
    const minHeight = btns.length === 0 ? 0 : Math.min(...btns.map(b => b.getBoundingClientRect().height));
    const dockCount = document.querySelectorAll(".k-dock").length;
    return { minHeight, dockCount };
  });
  assert(phoneMetrics.minHeight >= 44, `phone tap target height ${phoneMetrics.minHeight}px < 44px`);
  assert(phoneMetrics.dockCount === 0, `expected no KDock overlap on phone deck, found ${phoneMetrics.dockCount}`);
  await saveShot(phone, "07-web-phone-deck");

  // Emulate prefers-reduced-motion: reduce -> buttons mode, bookmarks and gesture cues hidden.
  await page.emulateMedia({ reducedMotion: "reduce" });
  // When the deck can't load, say what the server answered (seen once on CI as "Couldn't load the decision deck").
  const deckReads = [];
  const onDeck = async r => { if (new URL(r.url()).pathname === "/engine/decide/deck") deckReads.push(`${r.status()}${r.headers()["x-toolroll-refused"] ? ` refused: ${r.headers()["x-toolroll-refused"]}` : ""} ${(await r.text().catch(() => "")).slice(0, 200)}`); };
  page.on("response", onDeck);
  await page.goto(`${base}/?view=deck`, { waitUntil: "domcontentloaded" });
  const shown = await page.waitForSelector("[data-decide-deck='reduced'], [data-decide-deck='error']", { timeout: 15_000 });
  page.off("response", onDeck);
  assert(await shown.getAttribute("data-decide-deck") === "reduced", `desktop deck didn't load; /engine/decide/deck answered: ${deckReads.join(" | ") || "nothing"}`);
  assert((await page.locator("[data-deck-bookmark]").count()) === 0, "reduced-motion mode must hide drag bookmarks");
  await assertNoHorizontalOverflow(page, "desktop reduced-motion deck");
  await saveShot(page, "08-web-desktop-reduced-motion");
}, { mode: SCRIPTED });

await w.finish();
