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
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

/** page.goto, tolerating the page's own live update navigating it at the same moment: the interrupted visit is made once
 * more, so a journey checks the page rather than a race between two navigations. */
async function gotoSettled(target, url, options) {
  try {
    return await target.goto(url, options);
  } catch (error) {
    if (!String(error?.message ?? error).includes("interrupted by another navigation")) throw error;
    await target.waitForLoadState("domcontentloaded").catch(() => {});
    return await target.goto(url, options);
  }
}
import { assertNoHorizontalOverflow, flag, groupList, option, saveShot as saveJourneyShot, SCRIPTED, world } from "./e2e-kit.mjs";

const GROUPS = {
  board: {
    journeys: 8,
    real: 0,
    shared: 0,
    about: "Desktop & phone board/list, server grouping/sorting, Linear shortcuts, filters, saved views, Markdown import, project split, and viewer isolation",
  },
  promote: {
    journeys: 2,
    real: 0,
    shared: 0,
    about: "Turn roadmap item into task (stale 409 reload), scripted plan & build, inspect Ready result, leave feedback, and Send back revision",
  },
};
const group = option("--group", null);
if (flag("--groups")) {
  const list = groupList(GROUPS);
  console.log(flag("--json") ? JSON.stringify(list) : list.map(one => `${one.name.padEnd(9)} ${String(one.journeys).padStart(2)} journeys (${one.real} real-model)  ${one.about}`).join("\n"));
  process.exit(0);
}
if (group !== null && !(group in GROUPS)) {
  console.error(`No group "${group}". The groups: ${Object.keys(GROUPS).join(", ")}`);
  process.exit(2);
}

const shotsDir = option("--shots-dir", null) ? resolve(option("--shots-dir", "")) : null;

const w = await world(group === null ? "roadmap" : `roadmap-${group}`, { groups: GROUPS });
const { base, page, cli, rows, until, script, repo, auth, signIn } = w;
if (!w.listing && shotsDir !== null) mkdirSync(shotsDir, { recursive: true });

function journey(groupName, title, needs, body) {
  return w.check(title, needs, body, { mode: SCRIPTED, groups: [groupName] });
}

const saveShot = (on, name) => saveJourneyShot(on, name, w.out, shotsDir);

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

await journey("board", "Roadmap empty state at desktop viewport", [], async () => {
  // Non-Roadmap page must not load the lazy Roadmap CSS chunk.
  await gotoSettled(page, `${base}/`, { waitUntil: "domcontentloaded" });
  const workHasRoadmapCss = await page.evaluate(() =>
    [...document.querySelectorAll('link[rel="stylesheet"]')].some(link => (link.getAttribute("href") ?? "").includes("chunk-roadmap.")));
  assert(!workHasRoadmapCss, "Work page (/) unexpectedly linked lazy Roadmap stylesheet");

  await gotoSettled(page, `${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".rm-page", { timeout: 15_000 });
  await assertRoadmapCssLoaded(page, "desktop /roadmap", ".rm-page", "flex");
  const text = await page.locator(".rm-page").innerText();
  assert(text.includes("Roadmap"), "missing Roadmap heading");
  assert(await page.locator(".rm-page .k-empty").count() === 1, "empty board needs one message");
  assert(await page.locator(".rm-page .rm-col, .rm-page .rm-search-wrap").count() === 0, "empty board repeated columns or search");
  assert(await page.getByRole("button", { name: "New item", exact: true }).count() === 1, "empty board needs one way to add an item");
  await assertNoHorizontalOverflow(page, "desktop empty");
  await saveShot(page, "01-desktop-empty");
});

// ---- 2. Create items, secret refusal preserves draft, long-content --------------------------------------------------

await journey("board", "Create items via sheet, secret refusal keeps draft, and long-content item renders cleanly", ["Roadmap empty state at desktop viewport"], async () => {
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
  const columns = await page.locator(".rm-col").evaluateAll(cols => cols.map(col => col.getAttribute("aria-label")));
  assert(["Inbox", "Next up", "In progress", "Done"].every(name => columns.includes(name)), "missing default columns");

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
});

// ---- 3. Drag-and-drop move + Undo bar -------------------------------------------------------------------------------

await journey("board", "Drag card between columns and Undo returns it", ["Create items via sheet, secret refusal keeps draft, and long-content item renders cleanly"], async () => {
  const card = page.locator('[data-roadmap-card="rm-1"]');
  const nextUpCol = page.locator('.rm-col[aria-label="Next up"]');
  await card.dragTo(nextUpCol);
  const undoBar = page.locator("[data-roadmap-undo-bar]");
  await undoBar.waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "03-desktop-undo");

  await undoBar.locator('button:has-text("Undo")').click();
  await undoBar.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator('.rm-col[aria-label="Inbox"] [data-roadmap-card="rm-1"]').waitFor({ state: "visible", timeout: 10_000 });
});

// ---- 4. Board <-> Grouped List + Multi-select + Floating Bulk bar ---------------------------------------------------

await journey("board", "Switch Board to Grouped List and use floating Bulk action bar", ["Drag card between columns and Undo returns it"], async () => {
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
});

// ---- 5. Detail sheet (sub-item, dep, comment, activity) + Long-content full page ------------------------------------

await journey("board", "Inspect detail sheet, add sub-item/dep/comment, and check long-content standalone page", ["Switch Board to Grouped List and use floating Bulk action bar"], async () => {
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
  await gotoSettled(page, `${base}/roadmap/rm-7`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-7"]', { timeout: 10_000 });
  const bugText = await page.locator('[data-roadmap-detail="rm-7"]').innerText();
  assert(bugText.includes("bug@1") && bugText.includes("Trigger retry twice within 1s"), `typed bug@1 fields missing: ${bugText}`);
  assert(bugText.includes("moved to Next up") && !bugText.includes("moved to next_up"), `plain column name failed on rm-7: ${bugText}`);
  await saveShot(page, "12-desktop-typed-detail-activity");

  // Open standalone long-content item page (/roadmap/rm-5).
  await gotoSettled(page, `${base}/roadmap/rm-5`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-detail="rm-5"]', { timeout: 10_000 });
  await assertRoadmapCssLoaded(page, "desktop /roadmap/rm-5", ".rm-detail-grid", "grid");
  await assertNoHorizontalOverflow(page, "desktop long-content item");
  await saveShot(page, "06-desktop-long-content");
});

// ---- 5b. Slice 1B + 0.9.163: Server grouping/sorting, Linear shortcuts, filters, saved views, import, project split -

await journey("board", "Slice 1B: Display options, + Filter AI preview, Saved views Revert/Save, Markdown import, and project split", ["Inspect detail sheet, add sub-item/dep/comment, and check long-content standalone page"], async () => {
  await gotoSettled(page, `${base}/roadmap`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-roadmap-card="rm-7"]', { timeout: 15_000 });

  // 1. Display options popover: Grouping + Swimlanes + Property toggles + Reset + Set default for everyone
  await page.locator('.rm-toolbar button:has-text("Display")').click();
  const displayPop = page.locator("[data-roadmap-display-popover]");
  await displayPop.waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "13-desktop-display-popover");

  await displayPop.locator('select[aria-label="Grouping"]').selectOption("priority");
  await until("URL to reflect server groupBy=priority", () => page.url().includes("groupBy=priority"), { timeoutMs: 10_000, everyMs: 100 });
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

  // 1b. Linear keyboard shortcuts: Shift+F pops ONLY the last applied filter, Opt+Shift+F clears all, and p acts directly.
  await page.locator('.rm-toolbar button:has-text("Filter")').click();
  const quickFilterPop = page.locator("[data-roadmap-filter-popover]");
  await quickFilterPop.waitFor({ state: "visible", timeout: 10_000 });
  await quickFilterPop.locator('select[aria-label="Filter priority"]').selectOption("3");
  await quickFilterPop.locator('select[aria-label="Filter schema"]').selectOption("bug@1");
  await page.locator(".k-pop [data-k-close]").click();
  await quickFilterPop.waitFor({ state: "hidden", timeout: 10_000 });
  await page.waitForSelector("[data-roadmap-active-filters]", { timeout: 10_000 });
  await page.keyboard.press("Shift+F");
  await until("Shift+F to clear only schema filter while keeping priority=3", async () => {
    const chips = await page.locator("[data-roadmap-active-filters]").innerText();
    return chips.includes("Priority: High") && !chips.includes("bug@1");
  }, { timeoutMs: 10_000, everyMs: 100 });
  await page.keyboard.press("Alt+Shift+F");
  await until("Opt+Shift+F to clear all filters", async () => (await page.locator("[data-roadmap-active-filters]").count()) === 0, { timeoutMs: 10_000, everyMs: 100 });

  // Focus first item with j and open priority quick action with p, then dismiss with Escape.
  await page.keyboard.press("j");
  await page.keyboard.press("p");
  await page.locator('[data-roadmap-quick-action="priority"]').waitFor({ state: "visible", timeout: 10_000 });
  await page.keyboard.press("Escape");
  await page.locator('[data-roadmap-quick-action="priority"]').waitFor({ state: "hidden", timeout: 10_000 });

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

  // Verify the switch back to the global board after moving the project items.
  await boardSwitcher.selectOption("global");
  await page.waitForSelector('[data-roadmap-board="global"]', { timeout: 10_000 });
});

// ---- 6. Phone viewport (390x844): KSeg pager, Display/Filter sheets, 44px targets, 16px inputs, KDock ---------------

await journey("board", "Phone 390x844 viewport: KSeg pager, Display/Filter bottom sheets, tap targets, 16px inputs, and item detail", ["Slice 1B: Display options, + Filter AI preview, Saved views Revert/Save, Markdown import, and project split"], async () => {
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
  assert(await phone.locator('.rm-phone-pager [aria-pressed="true"] .k-count').count() === 0, "active column repeats its count");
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
});

// ---- 7. Read-only viewer isolation (can preview filters, cannot edit/import/split/promote) --------------------------

await journey("board", "Read-only viewer can preview filters without seeing edit, import, or promote controls", ["Slice 1B: Display options, + Filter AI preview, Saved views Revert/Save, Markdown import, and project split"], async () => {
  w.sql("UPDATE approver SET role = 'viewer' WHERE name = 'sam'");
  const viewerPage = await signIn("sam", { width: 1440, height: 900 });
  // The split moved rm-1 out of Global. Empty boards omit the search and filter controls.
  const boardId = rows("SELECT board_id FROM roadmap_item WHERE id = 1")[0]?.board_id;
  assert(boardId && boardId !== "global", "rm-1 did not move to the project board");
  await viewerPage.goto(`${base}/roadmap?board=${encodeURIComponent(boardId)}`, { waitUntil: "domcontentloaded" });
  await viewerPage.waitForSelector('.rm-page [data-roadmap-card="rm-1"]', { timeout: 15_000 });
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
});

// ---- 8. Promote group: Turn into task -> build -> inspect Ready result -> feedback -> Send back revision ------------

const refOf = id => rows(`SELECT id, plan FROM task_ref WHERE external_id = '${id}'`)[0] ?? null;
const taskState = id => rows(`SELECT state FROM task WHERE id = '${id}'`)[0]?.state ?? null;
const latestBuild = id => rows(`SELECT r.id, r.outcome, r.finished_at, r.branch FROM run r JOIN task_ref t ON t.id = r.task_ref WHERE t.external_id = '${id}' AND r.role = 'builder' ORDER BY r.id DESC LIMIT 1`)[0] ?? null;
const branchFile = (branch, file) => execFileSync("git", ["-C", repo, "show", `refs/heads/${branch}:${file}`], { encoding: "utf8" });

function mathFiles({ negative = false } = {}) {
  return {
    "src/math.js": ["export const add = (a, b) => a + b;", "export const subtract = (a, b) => a - b;", ""].join("\n"),
    "test/math.test.js": [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add, subtract } from '../src/math.js';",
      "",
      "test('adds', () => assert.equal(add(2, 3), 5));",
      "test('subtracts', () => {",
      "  assert.equal(subtract(5, 2), 3);",
      ...(negative ? ["  assert.equal(subtract(2, 5), -3);"] : []),
      "});",
      "",
    ].join("\n"),
  };
}

async function approveTaskOnPage(id) {
  await gotoSettled(page, `${base}/t/${encodeURIComponent(id)}`, { waitUntil: "domcontentloaded" });
  const form = page.locator("form[data-task-approval]");
  await form.waitFor({ timeout: 15_000 });
  const navigated = page.waitForNavigation({ timeout: 20_000 }).then(() => true, () => false);
  await form.locator(".k-slots button.k-btn-primary:visible, button.k-btn-primary:visible").first().click();
  const pop = page.getByRole("dialog", { name: "Confirm with your password" });
  if (await pop.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
    await pop.locator('input[name="token"]').fill(w.passwords.alex);
    await pop.locator('button[type="submit"]').click();
    await navigated;
  }
  await until(`${id} to be approved`, async () => rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0]?.approved_by != null, { timeoutMs: 30_000, everyMs: 300 });
  const approved = rows(`SELECT approved_by FROM task_scope WHERE task_id = '${id}'`)[0];
  assert(approved?.approved_by === "alex", `${id} was not approved by alex`);
}

async function waitBuiltAndChecked(id, afterRunId = 0) {
  const run = await until(`${id} to be built`, async () => {
    const one = latestBuild(id);
    return one?.finished_at && one.id > afterRunId ? one : null;
  }, { timeoutMs: 60_000, everyMs: 500 });
  assert(run.outcome === "built", `${id} build ended ${run.outcome}`);
  await until(`${id} to be done`, async () => taskState(id) === "done", { timeoutMs: 45_000, everyMs: 500 });
  await until(`${id} review to settle`, async () => rows(`SELECT state FROM build_review WHERE run = ${run.id}`).every(one => one.state !== "pending"), { timeoutMs: 30_000, everyMs: 300 });
  return run;
}

let promotedItemId = null;
let promotedTaskId = null;

await journey("promote", "Stale 409 promote reloads preview, turns item into task, builds, and opens Ready result", [], async () => {
  script({
    role: "builder",
    when: [/subtract/i],
    unless: [/subtract\(2, 5\) is -3/],
    answer: { files: mathFiles(), conclusion: "Added subtract(a, b) to src/math.js with a unit test." },
  });

  cli([
    "roadmap", "add", "Add a subtract function to src/math.js, with a test",
    "--repo", repo,
    "--column", "next_up",
    "--priority", "3",
    "--body", "Implement subtract(a, b) in src/math.js and cover it in test/math.test.js.",
    ...auth,
  ]);
  const addedRow = rows("SELECT id FROM roadmap_item ORDER BY id DESC LIMIT 1")[0];
  assert(addedRow?.id != null, "failed to create roadmap item for promotion");
  promotedItemId = `rm-${addedRow.id}`;

  await gotoSettled(page, `${base}/roadmap/${promotedItemId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-roadmap-detail="${promotedItemId}"]`, { timeout: 10_000 });
  await page.locator(`[data-roadmap-detail="${promotedItemId}"] button:has-text("Turn into task")`).first().click();

  const promoteDialog = page.locator("[data-roadmap-promote-sheet]");
  await promoteDialog.waitFor({ state: "visible", timeout: 10_000 });
  await promoteDialog.locator('button:has-text("Create task")').waitFor({ state: "visible", timeout: 10_000 });
  await saveShot(page, "07-desktop-promote-sheet");

  // Mutate item behind the open preview so the server rejects with 409 stale-proposal.
  cli(["roadmap", "label", promotedItemId, "--add", "stage=ready", ...auth]);
  await promoteDialog.locator('button:has-text("Create task")').click();
  await promoteDialog.locator('button:has-text("Reload preview")').waitFor({ state: "visible", timeout: 10_000 });

  // Reload preview to get fresh digest, select Skip plan so approval is immediate, then create task.
  await promoteDialog.locator('button:has-text("Reload preview")').click();
  await promoteDialog.locator('button:has-text("Reload preview")').waitFor({ state: "hidden", timeout: 10_000 });
  await promoteDialog.getByLabel("Planning").selectOption("skip");
  await Promise.all([
    page.waitForURL(/\/t\//, { timeout: 15_000 }),
    promoteDialog.locator('button:has-text("Create task")').click(),
  ]);
  await page.waitForSelector("main", { timeout: 10_000 });
  promotedTaskId = /\/t\/([^/?#]+)/.exec(page.url())?.[1] ?? null;
  assert(promotedTaskId !== null, `expected navigation to /t/:id, got ${page.url()}`);

  const linkedCount = rows(`SELECT COUNT(*) AS n FROM roadmap_item_task WHERE item_id = ${Number(addedRow.id)} AND relation = 'promoted'`)[0]?.n ?? 0;
  assert(Number(linkedCount) === 1, `expected 1 promoted link in DB, got ${linkedCount}`);

  // Approve the promoted task scope, wait for the scripted build + checks, and inspect Ready result & diff.
  await approveTaskOnPage(promotedTaskId);
  const run = await waitBuiltAndChecked(promotedTaskId);
  const mathSrc = branchFile(run.branch, "src/math.js");
  assert(mathSrc.includes("subtract"), `expected subtract in built branch src/math.js, got: ${mathSrc}`);

  await gotoSettled(page, `${base}/t/${encodeURIComponent(promotedTaskId)}`, { waitUntil: "domcontentloaded" });
  await until("Ready result panel on promoted task page", async () => (await page.locator("[data-task-outcome] [data-result-panel]").count()) > 0, { timeoutMs: 15_000, everyMs: 200 });
  await assertNoHorizontalOverflow(page, "desktop promoted task result");
  await saveShot(page, "08-desktop-promoted-result");
});

await journey("promote", "Leave feedback on promoted task result and Send back creates a revision linked back to Roadmap", ["Stale 409 promote reloads preview, turns item into task, builds, and opens Ready result"], async () => {
  assert(promotedTaskId !== null && promotedItemId !== null, "missing promoted task from previous check");
  script(
    {
      role: "planner",
      when: [/subtract\(2, 5\) is -3/],
      answer: {
        plan: {
          goal: "Add a subtract function to src/math.js, with a test that also checks a negative result: subtract(2, 5) is -3.",
          amendment: "Cover negative subtraction in test/math.test.js as requested.",
        },
      },
    },
    {
      role: "builder",
      when: [/subtract\(2, 5\) is -3/],
      answer: { files: mathFiles({ negative: true }), conclusion: "Updated test/math.test.js to verify subtract(2, 5) is -3." },
    },
  );

  const firstRun = latestBuild(promotedTaskId);
  assert(firstRun !== null, "missing initial build run");
  await gotoSettled(page, `${base}/t/${encodeURIComponent(promotedTaskId)}?tab=result&run=${firstRun.id}`, { waitUntil: "domcontentloaded" });
  await page.locator("[data-result-panel]").first().waitFor({ state: "visible", timeout: 15_000 });
  // Inspect the Changes tab on the Ready result before leaving feedback.
  const changesTab = page.locator('[role="tab"]:has-text("Changes"), button[data-result-tab="changes"]').first();
  if (await changesTab.isVisible().catch(() => false)) {
    await changesTab.click();
    await until("src/math.js diff visible in Changes tab", async () => (await page.locator('[data-result-view="changes"]').innerText()).includes("src/math.js"), { timeoutMs: 10_000, everyMs: 150 });
  }
  const notRight = page.locator("button[data-not-right]").first();
  const sendBackLink = page.locator('a[href="#request-changes"]').first();
  if (await notRight.isVisible().catch(() => false)) {
    await notRight.click();
  } else {
    await sendBackLink.waitFor({ state: "visible", timeout: 10_000 });
    await sendBackLink.click();
  }
  const noteBox = page.locator('#comment-form textarea[name="note"]');
  await noteBox.waitFor({ state: "visible", timeout: 10_000 });
  await noteBox.fill("The subtract test should also check a negative result: subtract(2, 5) is -3.");
  await Promise.all([
    page.waitForNavigation({ timeout: 20_000 }),
    page.locator("button[data-request-changes]").click(),
  ]);

  const revisionId = new URL(page.url()).searchParams.get("version")
    ?? rows(`SELECT external_id AS id FROM task_ref WHERE revision_of IS NOT NULL ORDER BY id DESC LIMIT 1`)[0]?.id;
  assert(revisionId && revisionId !== promotedTaskId, `Send back did not create a revision: ${page.url()}`);

  // Wait for planner's updated scope on the revision, approve it, and wait for the rebuilt result.
  await until(`${revisionId} planner draft`, async () => refOf(revisionId)?.plan === "drafted" && rows(`SELECT 1 FROM task_scope WHERE task_id = '${revisionId}'`).length > 0, { timeoutMs: 45_000, everyMs: 300 });
  await approveTaskOnPage(revisionId);
  const revRun = await waitBuiltAndChecked(revisionId);
  const revTest = branchFile(revRun.branch, "test/math.test.js");
  assert(revTest.includes("-3"), `expected revision test to verify -3, got: ${revTest}`);

  await gotoSettled(page, `${base}/t/${encodeURIComponent(revisionId)}`, { waitUntil: "domcontentloaded" });
  await until("Ready result panel on revision", async () => (await page.locator("[data-task-outcome] [data-result-panel]").count()) > 0, { timeoutMs: 15_000, everyMs: 200 });
  await assertNoHorizontalOverflow(page, "desktop promoted revision result");
  await saveShot(page, "23-desktop-promoted-revision");

  // Phone viewport check on the Ready revision result.
  const phone = await signIn("alex", { width: 390, height: 844 });
  await phone.goto(`${base}/t/${encodeURIComponent(revisionId)}`, { waitUntil: "domcontentloaded" });
  await phone.locator("[data-result-panel]").first().waitFor({ state: "visible", timeout: 10_000 });
  await assertNoHorizontalOverflow(phone, "phone promoted revision result");
  await saveShot(phone, "24-phone-promoted-revision");

  // Return to Roadmap item detail and verify linked task badge is present.
  await gotoSettled(page, `${base}/roadmap/${promotedItemId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-roadmap-detail="${promotedItemId}"]`, { timeout: 10_000 });
  const detailText = await page.locator(`[data-roadmap-detail="${promotedItemId}"]`).innerText();
  assert(detailText.includes("Linked tasks") && detailText.includes(promotedTaskId), `expected linked task ${promotedTaskId} on ${promotedItemId}: ${detailText}`);
});

await w.finish();
