// Continue the scripted Knowledge journey in its isolated project.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function checkProjectMemory({ page, repo, db, base, until, out, cli, auth }, phone) {
  // Standalone runs start with a runner registration. Seed the Console project without a task.
  const { openStore } = await import("../dist/store.js");
  const { recordDecision } = await import("../dist/project-memory.js");
  const store = openStore(db);
  // Synthetic history in the isolated project. The next decision crosses the export boundary.
  const actor = auth[auth.indexOf("--as") + 1];
  const oldest = "Keep the original receipt number on returns";
  try {
    if (!store.listProjects().some(p => p.path === repo)) store.upsertProject(repo, "Shop", new Date());
    for (let i = 0; i < 200; i++) {
      const claim = i === 0 ? oldest : `Keep the tax rate for receipt series ${i} with each sale`;
      recordDecision(store, { repo, actor, draft: { claim, why: "Refunds must use the original sale terms." } });
    }
  }
  finally { store.close(); }
  const claim = "Keep checkout totals in cents";
  const why = "Rounding each line separately can change the final amount. Convert to the display currency only when printing the receipt.";
  const snap = join(repo, ".toolroll", "memory.md");
  const snapshot = () => readFileSync(snap, "utf8");
  if (existsSync(snap)) throw Error("Saving instructions created a snapshot without consent");
  const rule = join(repo, "GEMINI.md");
  const seeded = !existsSync(rule);
  if (seeded) writeFileSync(rule, "# Receipt rules\r\nShow totals with two decimal places.", { flag: "wx" });
  const original = readFileSync(rule);
  await page.locator("summary", { hasText: "Record a decision" }).click();
  await page.locator("#decision-claim").fill(claim);
  await page.locator("#decision-why").fill(why);
  await Promise.all([page.waitForNavigation(), page.getByRole("button", { name: "Record decision" }).click()]);
  if (existsSync(snap) || !readFileSync(rule).equals(original)) throw Error("Saving a decision changed checkout files");
  const knowledge = page.url();
  const search = base + "/library?q=totals&kind=reference";
  const link = on => on.getByRole("link", { name: /Project Memory/i }).first();
  await until("the decision to appear in Library", async () => {
    await page.goto(search);
    return link(page).isVisible();
  });
  for (const [on, size] of [[page, "desktop"], [phone, "phone"]]) {
    if (on !== page) await on.goto(search);
    await link(on).click();
    await on.getByText(why, { exact: false }).first().waitFor();
    const text = await on.locator("body").innerText();
    if (!text.includes("Older entries were left out.") || text.includes(oldest)) throw Error("Library did not show a partial history");
    if (await on.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error("Memory text overflowed");
    await on.screenshot({ path: join(out, `project-memory-${size}.png`), fullPage: true });
  }
  const memory = (...args) => cli(["memory", ...args, "--repo", repo, ...auth]);
  const enable = ["on", "--paths", "GEMINI.md"];
  const preview = memory(...enable);
  if (!preview.preview || !preview.files.includes(".toolroll/memory.md") || !preview.files.includes("GEMINI.md") ||
      existsSync(snap) || !readFileSync(rule).equals(original)) throw Error("Expected a preview before any changes");
  memory(...enable, "--digest", preview.digest);
  const other = join(repo, "CLAUDE.md");
  const marked = "<!-- toolroll:memory:start -->\nKeep the receipt layout.\n<!-- toolroll:memory:end -->\n";
  const added = !existsSync(other);
  if (added) writeFileSync(other, marked, { flag: "wx" });
  if (!snapshot().includes("Every function gets a test.") || !snapshot().includes(claim) ||
      !readFileSync(rule, "utf8").includes(claim)) throw Error("Confirmed memory files are missing saved notes");
  if (!snapshot().includes("Older entries were left out.") || snapshot().includes(oldest)) throw Error("Snapshot omitted history silently");
  await page.goto(knowledge);
  const retire = page.locator("#knowledge-decisions .k-srec").filter({ hasText: claim }).getByRole("button", { name: "Retire" });
  await Promise.all([page.waitForNavigation(), retire.click()]);
  if (snapshot().includes(claim) || readFileSync(rule, "utf8").includes(claim)) throw Error("Retired decision still in project files");
  if (!snapshot().includes(oldest)) throw Error("Retiring a decision did not bring back the oldest one");
  if (added && readFileSync(other, "utf8") !== marked) throw Error("Saving changed an unselected file");
  memory("off");
  if (added) {
    if (readFileSync(other, "utf8") !== marked) throw Error("Turning updates off changed an unselected file");
    unlinkSync(other);
  }
  if (existsSync(snap) || !readFileSync(rule).equals(original)) throw Error("Turning updates off did not restore the checkout");
  if (seeded) unlinkSync(rule);
  await phone.reload();
  if ((await phone.locator("body").innerText()).includes(claim)) throw Error("Library still shows retired memory");
}
