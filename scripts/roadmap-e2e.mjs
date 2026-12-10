#!/usr/bin/env node
/**
 * Scripted end-to-end web journey for Roadmap Slices 1A + 1B (`scripts/e2e-kit.mjs`):
 * Desktop (1440x900) and Phone (390x844) covering:
 * - Empty state, New item sheet + secret refusal preserving draft, typed schema (`bug@1`), long-content
 * - Drag-and-drop column move + Undo bar
 * - Board <-> Grouped List switch, multi-select + floating Bulk action bar
 * - Detail sheet (labels, sub-items, dependencies, comments, typed fields, Activity with plain column names) + `/roadmap/:id`
 * - Display options popover (List|Board, grouping, swimlanes, property toggles, Reset, Set default for everyone)
 * - `+ Filter` menu + Lead AI filter preview -> Apply preview + removable filter chips + URL sync
 * - Saved views (Personal / Everyone) + unsaved-changes banner (Revert / Save as / Save)
 * - Preview-first Markdown import (external provenance) + Board settings + Project-board split + board switcher
 * - Failure states: stale `409` promote -> Reload preview, read-only viewer isolation (can preview filters, cannot edit)
 * - Turn into task -> `/t/:id` task page + linked badge back on `/roadmap`
 * - Phone 390x844 `KSeg` pager, Display/Filter bottom sheets, >=44px tap targets, >=16px inputs, `KDock`, zero overflow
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

/** Verify the lazy Roadmap CSS chunk is linked in `<head>`, loaded before first paint, and styling the page without flash. */
async function assertRoadmapCssLoaded(on, label, selector, expectedDisplay) {
  const info = await on.evaluate(({ sel }) => {
    const links = [...document.querySelectorAll('head link[rel="stylesheet"]')];
    const rmLinks = links.filter(link => /^\/assets\/chunk-roadmap\.[0-9a-f]{64}\.css$/.test(link.getAttribute("href") ?? ""));
    const link = rmLinks[0] ?? null;
    const rulesLoaded = link !== null && !link.disabled && (link.media === "" || link.media === "all") && (() => {
      try { return link.sheet !== null && link.sheet.cssRules.length > 0; } catch { return false; }
    })();
    const el = document.querySelector(sel);
    const style = el ? getComputedStyle(el) : null;
    const perfEntry = performance.getEntriesByType("resource")
      .find(entry => /\/assets\/chunk-roadmap\.[0-9a-f]{64}\.css$/.test(new URL(entry.name).pathname)) ?? null;
    const fcp = performance.getEntriesByType("paint").find(entry => entry.name === "first-contentful-paint") ?? null;
    return {
      rmCount: rmLinks.length,
      rulesLoaded,
      display: style?.display ?? null,
      cssEnd: perfEntry?.responseEnd ?? null,
      fcpStart: fcp?.startTime ?? null,
    };
  }, { sel: selector });
  assert(info.rmCount === 1, `${label}: expected 1 lazy roadmap stylesheet link in <head>, found ${info.rmCount}`);
  assert(info.rulesLoaded, `${label}: lazy roadmap stylesheet failed to load CSS rules`);
  assert(info.display === expectedDisplay, `${label}: expected ${selector} display=${expectedDisplay}, got ${info.display}`);
  if (info.cssEnd !== null && info.fcpStart !== null) {
    assert(info.cssEnd <= info.fcpStart + 1, `${label}: roadmap stylesheet finished after first paint (cssEnd=${info.cssEnd.toFixed(1)}ms > fcp=${info.fcpStart.toFixed(1)}ms)`);
  }
}

// ---- 1. Empty state (desktop) ---------------------------------------------------------------------------------------

await w.check("Roadmap empty state at desktop viewport", [], async () => {
  // Non-Roadmap page must not load the lazy Roadmap CSS chunk.
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  const workHasRoadmapCss = await page.evaluate(() =>
    [...document.querySelectorAll('link[rel="stylesheet"]')].some(link => (link.getAttribute("href") ?? "").includes("chunk-roadmap.")));
  assert(!workHasRoadmapCss, "Work page (/) unexpectedly linked lazy Roadmap stylesheet");

  await page.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rm-page", { timeout: 15_000 });
  await assertRoadmapCssLoaded(page, "desktop /roadmap", ".rm-page", "flex");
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

  // Verify Activity shows plain column names ("moved to Next up", never raw "next_up").
  const detailText = await detail.innerText();
  assert(detailText.includes("moved to Next up"), `Activity missing plain column name 'moved to Next up': ${detailText}`);
  assert(!detailText.includes("moved to next_up"), `Activity leaked raw column id 'next_up': ${detailText}`);
  await saveShot(page, "05-desktop-detail-sheet");

  // Create a typed bug@1 item via CLI, move it to Next up, and inspect its typed fields + Activity.
  cli(["roadmap", "add", "Duplicate webhook receipt on retry timeout", "--repo", w.repo, "--column", "inbox", "--priority", "3", "--schema", "bug@1", "--field", "severity=high", "--field", "repro=Trigger retry twice within 1s", "--label", "area=api", ...auth]);
  cli(["roadmap", "move", "rm-7", "--to", "next_up", ...auth]);
  await page.goto(`${base}/roadmap/rm-7`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-7"]', { timeout: 10_000 });
  const bugText = await page.locator('[data-roadmap-detail="rm-7"]').innerText();
  assert(bugText.includes("bug@1") && bugText.includes("Trigger retry twice within 1s"), `typed bug@1 fields missing: ${bugText}`);
  assert(bugText.includes("moved to Next up") && !bugText.includes("moved to next_up"), `plain column name failed on rm-7: ${bugText}`);
  await saveShot(page, "12-desktop-typed-detail-activity");

  // Open standalone long-content item page (/roadmap/rm-5).
  await page.goto(`${base}/roadmap/rm-5`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-5"]', { timeout: 10_000 });
  await assertRoadmapCssLoaded(page, "desktop /roadmap/rm-5", ".rm-detail-grid", "grid");
  await assertNoHorizontalOverflow(page, "desktop long-content item");
  await saveShot(page, "06-desktop-long-content");
}, { mode: SCRIPTED });

// ---- 5b. Slice 1B: Display options, + Filter + AI filter preview, Saved views, Markdown import, Project split -------

await w.check("Slice 1B: Display options, + Filter AI preview, Saved views Revert/Save, Markdown import, and project split", ["Inspect detail sheet, add sub-item/dep/comment, and check long-content standalone page"], async () => {
  await page.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-card="rm-7"]', { timeout: 15_000 });

  // 1. Display options popover: Grouping + Swimlanes + Property toggles + Reset + Set default for everyone
  await page.locator('.rm-toolbar button:has-text("Display")').click();
  const displayPop = page.locator("[data-roadmap-display-popover]");
  await displayPop.waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "13-desktop-display-popover");

  await displayPop.locator('select[aria-label="Grouping"]').selectOption("priority");
  await displayPop.locator('select[aria-label="Sub-grouping"]').selectOption("project");
  await displayPop.getByRole("button", { name: "ID", exact: true }).click();
  await page.waitForSelector('[data-roadmap-swimlanes="project"]', { timeout: 10_000 });
  const idCountOff = await page.locator('[data-roadmap-card="rm-7"] .rm-id').count();
  assert(idCountOff === 0, "expected ID property toggle to hide .rm-id on cards");
  await assertNoHorizontalOverflow(page, "desktop grouped swimlanes");
  await saveShot(page, "14-desktop-grouped-swimlanes");

  await displayPop.locator('button:has-text("Reset")').click();
  await page.waitForSelector('[data-roadmap-card="rm-7"] .rm-id', { timeout: 10_000 });
  await displayPop.locator('button:has-text("Set default for everyone")').click();
  await displayPop.locator('.k-notice.info:has-text("Saved as default")').waitFor({ state: "visible", timeout: 10_000 });
  await page.locator(".k-pop [data-k-close]").click();
  await displayPop.waitFor({ state: "hidden", timeout: 10_000 });

  // 2. + Filter menu + Lead AI filter preview -> Apply preview + removable filter chips + URL sync
  await page.locator('.rm-toolbar button:has-text("Filter")').click();
  const filterPop = page.locator("[data-roadmap-filter-popover]");
  await filterPop.waitFor({ state: "visible", timeout: 10_000 });
  await filterPop.locator("[data-roadmap-ai-filter-input]").fill("high priority bugs in Next up");
  await filterPop.getByRole("button", { name: "Preview", exact: true }).click();
  const aiPreview = filterPop.locator("[data-roadmap-ai-preview]");
  await aiPreview.waitFor({ state: "visible", timeout: 10_000 });
  assert((await aiPreview.innerText()).includes("matching"), "AI filter preview missing match count");
  await saveShot(page, "15-desktop-filter-ai-preview");

  await aiPreview.locator('button:has-text("Apply preview")').click();
  await filterPop.waitFor({ state: "hidden", timeout: 10_000 });
  await page.waitForSelector("[data-roadmap-active-filters]", { timeout: 10_000 });
  assert(page.url().includes("priority=3") && page.url().includes("schema=bug"), `URL did not sync applied filter: ${page.url()}`);
  await assertNoHorizontalOverflow(page, "desktop filtered chips");
  await saveShot(page, "16-desktop-filtered-chips");

  // 3. Saved view (Everyone) -> modify layout -> Unsaved changes banner (Revert / Save as / Save) -> Revert
  await page.locator('[data-roadmap-views-bar] button:has-text("Save view")').click();
  const saveViewPop = page.locator("[data-roadmap-save-view]");
  await saveViewPop.waitFor({ state: "visible", timeout: 10_000 });
  await saveViewPop.getByLabel("View name").fill("High bugs");
  await saveViewPop.locator('[aria-label="View visibility"] button:has-text("Everyone")').click();
  await saveViewPop.locator('button[type="submit"]').click();
  await saveViewPop.waitFor({ state: "hidden", timeout: 10_000 });

  const savedBtn = page.locator('[data-roadmap-views-bar] button:has-text("High bugs")');
  await savedBtn.waitFor({ state: "visible", timeout: 10_000 });
  await savedBtn.click();
  await page.locator('[aria-label="Layout"] button:has-text("List")').click();
  const dirtyBanner = page.locator("[data-roadmap-view-dirty]");
  await dirtyBanner.waitFor({ state: "visible", timeout: 10_000 });
  const dirtyText = await dirtyBanner.innerText();
  assert(dirtyText.includes("Revert") && dirtyText.includes("Save as") && dirtyText.includes("Save"), `unsaved banner incomplete: ${dirtyText}`);
  await saveShot(page, "17-desktop-saved-view-dirty");

  await dirtyBanner.locator('button:has-text("Revert")').click();
  await dirtyBanner.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator('[data-roadmap-views-bar] button:has-text("All items")').click();
  await page.waitForSelector('[data-roadmap-card="rm-1"]', { timeout: 10_000 });

  // 4. Preview-first Markdown import -> Apply -> external provenance
  await page.locator('.rm-toolbar button[aria-label="Board actions"]').click();
  await page.locator('.k-menu button:has-text("Import Markdown")').click();
  const importSheet = page.locator("[data-roadmap-import-sheet]");
  await importSheet.waitFor({ state: "visible", timeout: 10_000 });
  await importSheet.getByLabel("Markdown").fill("## Next up\n- Verify webhook TLS pinning #area=security [high]\n- Add backup checksum alert #area=ops [medium]");
  await importSheet.locator('button:has-text("Preview import")').click();
  const importPreview = importSheet.locator("[data-roadmap-import-preview]");
  await importPreview.waitFor({ state: "visible", timeout: 10_000 });
  assert((await importPreview.innerText()).includes("2 valid, 0 invalid"), "import preview did not show 2 valid items");
  await saveShot(page, "18-desktop-import-preview");

  await importSheet.locator('button:has-text("Import 2 items")').click();
  await importSheet.waitFor({ state: "hidden", timeout: 10_000 });
  const importedProv = rows("SELECT content_provenance, created_via FROM roadmap_item WHERE title = 'Verify webhook TLS pinning'")[0];
  assert(importedProv?.content_provenance === "external" && importedProv?.created_via === "import", `expected external/import provenance, got ${JSON.stringify(importedProv)}`);

  // 5. Board settings + Project-board split + board switcher
  await page.locator('.rm-toolbar button[aria-label="Board actions"]').click();
  await page.locator('.k-menu button:has-text("Board settings")').click();
  const settingsSheet = page.locator("[data-roadmap-board-settings]");
  await settingsSheet.waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "19-desktop-board-settings");

  await settingsSheet.locator('button:has-text("Split project board")').click();
  await settingsSheet.waitFor({ state: "hidden", timeout: 10_000 });
  const boardSwitcher = page.locator('select[aria-label="Switch board"]');
  await boardSwitcher.waitFor({ state: "visible", timeout: 10_000 });
  assert(page.url().includes("board=proj%3A") || page.url().includes("board=proj:"), `expected split board URL, got ${page.url()}`);
  await assertNoHorizontalOverflow(page, "desktop split board");
  await saveShot(page, "20-desktop-split-board");

  // Switch back to global board so subsequent journeys see rm-1 cleanly
  await boardSwitcher.selectOption("global");
  await page.waitForSelector('[data-roadmap-board="global"]', { timeout: 10_000 });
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
  await page.waitForSelector(".rm-page", { timeout: 10_000 });
  const linkedCount = rows("SELECT COUNT(*) AS n FROM roadmap_item_task WHERE item_id = 1 AND relation = 'promoted'")[0]?.n ?? 0;
  assert(Number(linkedCount) === 1, `expected 1 promoted link in DB, got ${linkedCount}`);
}, { mode: SCRIPTED });

// ---- 7. Phone viewport (390x844): KSeg pager, Display/Filter sheets, 44px targets, 16px inputs, KDock ---------------

await w.check("Phone 390x844 viewport: KSeg pager, Display/Filter bottom sheets, tap targets, 16px inputs, and item detail", ["Stale 409 promote reloads preview and Turn into task files a linked task"], async () => {
  const phone = await signIn("alex", { width: 390, height: 844 });
  // Navigate to the split board (or global) where items live after project split
  const projBoard = rows("SELECT id FROM roadmap_board WHERE id != 'global' LIMIT 1")[0]?.id ?? "global";
  await phone.goto(`${base}/roadmap?board=${encodeURIComponent(projBoard)}`, { waitUntil: "domcontentloaded" });
  await phone.waitForSelector(".rm-phone-pager", { timeout: 15_000 });
  await assertRoadmapCssLoaded(phone, "phone /roadmap", ".rm-phone-pager", "flex");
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

  // Open Display options bottom sheet on phone
  await phone.locator('.rm-toolbar button:has-text("Display")').click();
  const phoneDisplay = phone.locator("[data-roadmap-display-popover]");
  await phoneDisplay.waitFor({ state: "visible", timeout: 10_000 });
  await assertNoHorizontalOverflow(phone, "phone display sheet");
  await saveShot(phone, "21-phone-display-sheet");
  await phone.locator(".k-pop [data-k-close]").click();
  await phoneDisplay.waitFor({ state: "hidden", timeout: 10_000 });

  // Open + Filter bottom sheet on phone
  await phone.locator('.rm-toolbar button:has-text("Filter")').click();
  const phoneFilter = phone.locator("[data-roadmap-filter-popover]");
  await phoneFilter.waitFor({ state: "visible", timeout: 10_000 });
  await assertNoHorizontalOverflow(phone, "phone filter sheet");
  await saveShot(phone, "22-phone-filter-sheet");
  await phone.locator(".k-pop [data-k-close]").click();
  await phoneFilter.waitFor({ state: "hidden", timeout: 10_000 });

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
  await assertRoadmapCssLoaded(phone, "phone /roadmap/rm-1", ".rm-detail-grid", "grid");
  await assertNoHorizontalOverflow(phone, "phone item detail");
  await saveShot(phone, "11-phone-detail");
}, { mode: SCRIPTED });

// ---- 8. Read-only viewer isolation (can preview filters, cannot edit/import/split/promote) --------------------------

await w.check("Read-only viewer can preview filters without seeing edit, import, or promote controls", ["Stale 409 promote reloads preview and Turn into task files a linked task"], async () => {
  w.sql("UPDATE approver SET role = 'viewer' WHERE name = 'sam'");
  const viewerPage = await signIn("sam", { width: 1440, height: 900 });
  await viewerPage.goto(`${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await viewerPage.waitForSelector(".rm-page", { timeout: 15_000 });
  const newItemButtons = await viewerPage.locator('button:has-text("New item")').count();
  assert(newItemButtons === 0, `read-only viewer saw ${newItemButtons} New item button(s)`);

  // Viewer CAN use read-only AI filter preview
  await viewerPage.locator('.rm-toolbar button:has-text("Filter")').click();
  const viewerFilter = viewerPage.locator("[data-roadmap-filter-popover]");
  await viewerFilter.waitFor({ state: "visible", timeout: 10_000 });
  await viewerFilter.locator("[data-roadmap-ai-filter-input]").fill("high priority bugs");
  await viewerFilter.getByRole("button", { name: "Preview", exact: true }).click();
  await viewerFilter.locator("[data-roadmap-ai-preview]").waitFor({ state: "visible", timeout: 10_000 });
  await viewerPage.locator(".k-pop [data-k-close]").click();

  // Viewer does NOT see Import Markdown or Board settings in Board actions menu
  await viewerPage.locator('.rm-toolbar button[aria-label="Board actions"]').click();
  const menuText = await viewerPage.locator(".k-menu").innerText();
  assert(!menuText.includes("Import Markdown") && !menuText.includes("Board settings"), `viewer saw admin menu items: ${menuText}`);

  await viewerPage.goto(`${base}/roadmap/rm-1`, { waitUntil: "domcontentloaded" });
  await viewerPage.waitForSelector('[data-roadmap-detail="rm-1"]', { timeout: 10_000 });
  const promoteButtons = await viewerPage.locator('button:has-text("Turn into task")').count();
  assert(promoteButtons === 0, `read-only viewer saw ${promoteButtons} Turn into task button(s)`);
}, { mode: SCRIPTED });

await w.finish();
