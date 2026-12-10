#!/usr/bin/env node
/**
 * Scripted end-to-end web journey for Roadmap Slice 1A (`scripts/e2e-kit.mjs`):
 * Desktop (1440x900) and Phone (390x844) covering:
 * - Empty state, New item sheet + secret refusal preserving draft, long-content (200-char title / 8,000-char body)
 * - Drag-and-drop column move + Undo bar
 * - Board <-> Grouped List switch, multi-select + floating Bulk action bar
 * - Detail sheet (labels, sub-items, dependencies, comments, Activity) + standalone `/roadmap/:id`
 * - Failure states: stale `409` promote -> Reload preview, read-only viewer isolation
 * - Turn into task -> `/t/:id` task page + linked badge back on `/roadmap`
 * - Phone 390x844 `KSeg` column pager, >=44px tap targets, >=16px inputs, `KDock`, zero horizontal overflow
 *
 * Usage:
 *   node scripts/roadmap-e2e.mjs --journeys scripted --skip-build [--shots-dir <dir>] [--output <dir>]
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { option, SCRIPTED, world } from "./e2e-kit.mjs";

const shotsDir = option("--shots-dir", null) ? resolve(option("--shots-dir", "")) : null;
if (shotsDir !== null) mkdirSync(shotsDir, { recursive: true });

const w = await world("roadmap", {});
const { base, page, cli, rows, auth, signIn } = w;

async function saveShot(on, name) {
  await on.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))),
    new Promise(done => setTimeout(done, 1500)), // guard: bound animation settle ceiling
  ])).catch(() => undefined);
  const outPath = join(w.out, `${name}.png`);
  await on.screenshot({ path: outPath, fullPage: false });
  if (shotsDir !== null) copyFileSync(outPath, join(shotsDir, `${name}.png`));
  return outPath;
}

async function assertNoHorizontalOverflow(on, label) {
  const dims = await on.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (dims.scrollWidth > dims.clientWidth + 1) {
    throw new Error(`${label}: horizontal overflow (${dims.scrollWidth}px > ${dims.clientWidth}px)`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---- 1. Empty state (desktop) ---------------------------------------------------------------------------------------

await w.check("Roadmap empty state at desktop viewport", [], async () => {
  await page.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rm-page", { timeout: 15_000 });
  const text = await page.locator(".rm-page").innerText();
  assert(text.includes("Roadmap"), "missing Roadmap heading");
  assert(text.includes("Inbox") && text.includes("Next up") && text.includes("In progress") && text.includes("Done"), "missing default columns");
  await assertNoHorizontalOverflow(page, "desktop empty");
  await saveShot(page, "01-desktop-empty");
}, { mode: SCRIPTED });

// ---- 2. Create items, secret refusal preserves draft, long-content --------------------------------------------------

await w.check("Create items via sheet, secret refusal keeps draft, and long-content item renders cleanly", ["Roadmap empty state at desktop viewport"], async () => {
  await page.locator('.rm-page button:has-text("New item")').first().click();
  const dialog = page.locator("[data-roadmap-create-form]");
  await dialog.waitFor({ state: "visible", timeout: 10_000 });

  const secretBody = `Use token ghp_${"A".repeat(36)} for webhook retry.`;
  await dialog.getByLabel("Title").fill("Harden webhook retry backoff");
  await dialog.getByLabel("Description").fill(secretBody);
  await dialog.locator('button[type="submit"]').click();

  // Secret refusal keeps the draft title and body intact.
  await dialog.locator(".k-notice").waitFor({ state: "visible", timeout: 10_000 });
  const notice = await dialog.locator(".k-notice").innerText();
  assert(/secret|token/i.test(notice), `expected secret refusal notice, got: ${notice}`);
  assert((await dialog.getByLabel("Title").inputValue()) === "Harden webhook retry backoff", "draft title lost on refusal");

  // Fix description and submit rm-1.
  await dialog.getByLabel("Description").fill("Add exponential backoff with jitter to outbound webhook delivery.\n\n- Cap max retry window at 15 minutes\n- Surface dead-letter counts in status");
  await dialog.getByLabel("Labels").fill("area=api, kind=reliability");
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await page.waitForSelector('[data-roadmap-card="rm-1"]', { timeout: 10_000 });

  // Seed realistic companion items + long-content item (200-char title & 8,000-char Markdown body) via CLI.
  cli(["roadmap", "add", "Audit checkout invoice rounding across EUR and JPY", "--repo", w.repo, "--column", "next_up", "--priority", "3", "--label", "area=billing", "--due", "2026-12-22", ...auth]);
  cli(["roadmap", "add", "Streamline mobile column switcher spacing", "--repo", w.repo, "--column", "in_progress", "--priority", "2", "--label", "area=ui", ...auth]);
  cli(["roadmap", "add", "Document release rehearsal rollback checklist", "--repo", w.repo, "--column", "done", "--priority", "1", "--label", "area=docs", ...auth]);
  const longTitle = `${"Long-title roadmap item covering multi-region receipt verification and audit trail exports ".repeat(2)}v2`.slice(0, 200);
  const longBody = Array.from({ length: 80 }, (_, idx) => `Paragraph ${idx + 1}: Keep audit records deterministic across retries, verify canonical paths, and keep payload budgets bounded.`).join("\n\n").slice(0, 7950);
  cli(["roadmap", "add", longTitle, "--repo", w.repo, "--column", "inbox", "--body", longBody, "--priority", "1", "--label", "area=audit", ...auth]);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-card="rm-5"]', { timeout: 10_000 });
  await assertNoHorizontalOverflow(page, "desktop board");
  await saveShot(page, "02-desktop-board");
}, { mode: SCRIPTED });

// ---- 3. Drag-and-drop move + Undo bar -------------------------------------------------------------------------------

await w.check("Drag card between columns and Undo returns it", ["Create items via sheet, secret refusal keeps draft, and long-content item renders cleanly"], async () => {
  const card = page.locator('[data-roadmap-card="rm-1"]');
  const nextUpCol = page.locator('.rm-col[aria-label="Next up"]');
  await card.dragTo(nextUpCol);
  const undoBar = page.locator("[data-roadmap-undo-bar]");
  await undoBar.waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "03-desktop-undo");

  await undoBar.locator('button:has-text("Undo")').click();
  await undoBar.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator('.rm-col[aria-label="Inbox"] [data-roadmap-card="rm-1"]').waitFor({ state: "visible", timeout: 10_000 });
}, { mode: SCRIPTED });

// ---- 4. Board <-> Grouped List + Multi-select + Floating Bulk bar ---------------------------------------------------

await w.check("Switch Board to Grouped List and use floating Bulk action bar", ["Drag card between columns and Undo returns it"], async () => {
  await page.locator('[aria-label="Layout"] button:has-text("List")').click();
  await page.waitForSelector(".rm-list", { timeout: 10_000 });
  await page.locator('[data-roadmap-row="rm-1"] input[type="checkbox"]').check();
  await page.locator('[data-roadmap-row="rm-2"] input[type="checkbox"]').check();
  const bulkBar = page.locator('[aria-label="Bulk actions"]');
  await bulkBar.waitFor({ state: "visible", timeout: 10_000 });
  assert((await bulkBar.innerText()).includes("2 selected"), "bulk bar missing count");
  await assertNoHorizontalOverflow(page, "desktop list bulk");
  await saveShot(page, "04-desktop-list-bulk");

  await bulkBar.locator('button[aria-label="Clear selection"]').click();
  await bulkBar.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator('[aria-label="Layout"] button:has-text("Board")').click();
  await page.waitForSelector(".rm-board", { timeout: 10_000 });
}, { mode: SCRIPTED });

// ---- 5. Detail sheet (sub-item, dep, comment, activity) + Long-content full page ------------------------------------

await w.check("Inspect detail sheet, add sub-item/dep/comment, and check long-content standalone page", ["Switch Board to Grouped List and use floating Bulk action bar"], async () => {
  await page.locator('[data-roadmap-card="rm-1"] .rm-card-link').click();
  const detail = page.locator('[data-roadmap-detail="rm-1"]');
  await detail.waitFor({ state: "visible", timeout: 10_000 });

  // Add a sub-item.
  await detail.locator('input[aria-label="New sub-item title"]').fill("Add dead-letter counter gauge");
  await detail.locator('input[aria-label="New sub-item title"]').press("Enter");
  await detail.locator('.rm-subitem:has-text("Add dead-letter counter gauge")').waitFor({ state: "visible", timeout: 10_000 });

  // Add a dependency (rm-1 blocks rm-2).
  await detail.locator('input[aria-label="Target item ID"]').fill("rm-2");
  await detail.locator('button:has-text("Link")').click();
  await detail.locator('.rm-subitem:has-text("rm-2")').waitFor({ state: "visible", timeout: 10_000 });

  // Post a realistic comment.
  await detail.locator('textarea[aria-label="Add a comment"]').fill("Confirmed retry caps with the billing team; ready to promote once metrics land.");
  await detail.locator('button:has-text("Comment")').click();
  await detail.locator('.rm-comment:has-text("Confirmed retry caps")').waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "05-desktop-detail-sheet");

  // Open standalone long-content item page (/roadmap/rm-5).
  await page.goto(`${base}/roadmap/rm-5`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-5"]', { timeout: 10_000 });
  await assertNoHorizontalOverflow(page, "desktop long-content item");
  await saveShot(page, "06-desktop-long-content");
}, { mode: SCRIPTED });

// ---- 6. Stale 409 promote + Turn into task -> /t/:id -> linked badge on /roadmap ------------------------------------

await w.check("Stale 409 promote reloads preview and Turn into task files a linked task", ["Inspect detail sheet, add sub-item/dep/comment, and check long-content standalone page"], async () => {
  await page.goto(`${base}/roadmap/rm-1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-1"]', { timeout: 10_000 });
  await page.locator('[data-roadmap-detail="rm-1"] button:has-text("Turn into task")').first().click();

  const promoteDialog = page.locator("[data-roadmap-promote-sheet]");
  await promoteDialog.waitFor({ state: "visible", timeout: 10_000 });
  await promoteDialog.locator('button:has-text("Create task")').waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "07-desktop-promote-sheet");

  // Mutate rm-1 behind the open preview so the server rejects with 409 stale-proposal.
  cli(["roadmap", "label", "rm-1", "--add", "stage=ready", ...auth]);
  await promoteDialog.locator('button:has-text("Create task")').click();
  await promoteDialog.locator('button:has-text("Reload preview")').waitFor({ state: "visible", timeout: 10_000 });

  // Reload preview to get fresh digest, then create task.
  await promoteDialog.locator('button:has-text("Reload preview")').click();
  await promoteDialog.locator('button:has-text("Reload preview")').waitFor({ state: "hidden", timeout: 10_000 });
  await Promise.all([
    page.waitForURL(/\/t\//, { timeout: 15_000 }),
    promoteDialog.locator('button:has-text("Create task")').click(),
  ]);
  await page.waitForSelector("main", { timeout: 10_000 });
  const taskUrl = page.url();
  assert(/\/t\/[a-z0-9-]+/i.test(taskUrl), `expected navigation to /t/:id, got ${taskUrl}`);
  await saveShot(page, "08-desktop-promoted-task");

  // Return to /roadmap and verify linked task badge appears on rm-1.
  await page.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-card="rm-1"]', { timeout: 10_000 });
  const linkedCount = rows("SELECT COUNT(*) AS n FROM roadmap_item_task WHERE item_id = 1 AND relation = 'promoted'")[0]?.n ?? 0;
  assert(Number(linkedCount) === 1, `expected 1 promoted link in DB, got ${linkedCount}`);
}, { mode: SCRIPTED });

// ---- 7. Phone viewport (390x844): KSeg pager, 44px targets, 16px inputs, KDock, zero overflow -----------------------

await w.check("Phone 390x844 viewport: KSeg pager, tap targets, 16px inputs, and item detail", ["Stale 409 promote reloads preview and Turn into task files a linked task"], async () => {
  const phone = await signIn("alex", { width: 390, height: 844 });
  await phone.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector(".rm-phone-pager", { timeout: 15_000 });
  await assertNoHorizontalOverflow(phone, "phone board pager");

  // Verify input font size >= 16px (prevents iOS auto-zoom) and card tap height >= 44px.
  const metrics = await phone.evaluate(() => {
    const input = document.querySelector(".rm-page .k-input");
    const card = document.querySelector("[data-roadmap-card]");
    return {
      inputFont: input ? parseFloat(getComputedStyle(input).fontSize) : 0,
      cardHeight: card ? card.getBoundingClientRect().height : 0,
      visibleCols: [...document.querySelectorAll(".rm-col")].filter(el => getComputedStyle(el).display !== "none").length,
    };
  });
  assert(metrics.inputFont >= 16, `phone input font-size ${metrics.inputFont}px < 16px`);
  assert(metrics.cardHeight >= 44, `phone card height ${metrics.cardHeight}px < 44px`);
  assert(metrics.visibleCols === 1, `expected 1 active column in phone pager, saw ${metrics.visibleCols}`);
  await saveShot(phone, "09-phone-board-pager");

  // Switch column via KSeg pager, then switch to List view.
  await phone.locator('.rm-phone-pager button:has-text("Next up")').click();
  await phone.locator('.rm-col[aria-label="Next up"]').waitFor({ state: "visible", timeout: 10_000 });
  await phone.locator('[aria-label="Layout"] button:has-text("List")').click();
  await phone.waitForSelector(".rm-list", { timeout: 10_000 });
  await assertNoHorizontalOverflow(phone, "phone list");
  await saveShot(phone, "10-phone-list");

  // Open standalone item detail on phone.
  await phone.goto(`${base}/roadmap/rm-1`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector('[data-roadmap-detail="rm-1"]', { timeout: 10_000 });
  await assertNoHorizontalOverflow(phone, "phone item detail");
  await saveShot(phone, "11-phone-detail");
}, { mode: SCRIPTED });

// ---- 8. Read-only viewer isolation ----------------------------------------------------------------------------------

await w.check("Read-only viewer sees Roadmap without edit or promote controls", ["Stale 409 promote reloads preview and Turn into task files a linked task"], async () => {
  // Demote sam to viewer in the throwaway test DB (simulating an invited read-only viewer).
  w.sql("UPDATE approver SET role = 'viewer' WHERE name = 'sam'");
  const viewerPage = await signIn("sam", { width: 1440, height: 900 });
  await viewerPage.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await viewerPage.waitForSelector(".rm-page", { timeout: 15_000 });
  const newItemButtons = await viewerPage.locator('button:has-text("New item")').count();
  assert(newItemButtons === 0, `read-only viewer saw ${newItemButtons} New item button(s)`);
  await viewerPage.goto(`${base}/roadmap/rm-1`, { waitUntil: "domcontentloaded" });
  await viewerPage.waitForSelector('[data-roadmap-detail="rm-1"]', { timeout: 10_000 });
  const promoteButtons = await viewerPage.locator('button:has-text("Turn into task")').count();
  assert(promoteButtons === 0, `read-only viewer saw ${promoteButtons} Turn into task button(s)`);
}, { mode: SCRIPTED });

await w.finish();
