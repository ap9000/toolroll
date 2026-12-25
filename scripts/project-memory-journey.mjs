// Continue the scripted Knowledge journey in its isolated project.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export async function checkProjectMemory({ page, repo, base, until, out }, phone) {
  const claim = "Keep checkout totals in cents";
  const why = "Rounding each line separately can change the final amount. Convert to the display currency only when printing the receipt.";
  const snapshot = () => readFileSync(join(repo, ".toolroll", "memory.md"), "utf8");
  if (!snapshot().includes("Every function gets a test.")) throw Error("Saved instructions missing from the project snapshot");
  const profiles = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"].map(name => join(repo, name)).filter(existsSync);
  const read = file => readFileSync(file, "utf8");
  const own = text => text.replace(/<!-- toolroll:memory:start -->[\s\S]*?<!-- toolroll:memory:end -->/, "");
  const rules = profiles.map(file => own(read(file)));
  await page.locator("summary", { hasText: "Record a decision" }).click();
  await page.locator("#decision-claim").fill(claim);
  await page.locator("#decision-why").fill(why);
  await Promise.all([page.waitForNavigation(), page.getByRole("button", { name: "Record decision" }).click()]);
  if (!snapshot().includes(claim)) throw Error("Decision missing from the project snapshot");
  for (const [i, file] of profiles.entries()) {
    if (!read(file).includes(claim) || own(read(file)) !== rules[i]) throw Error("Rule file did not preserve its own text");
  }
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
    if (await on.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error("Memory text overflowed");
    await on.screenshot({ path: join(out, `project-memory-${size}.png`), fullPage: true });
  }
  await page.goto(knowledge);
  const retire = page.locator("#knowledge-decisions .k-srec").filter({ hasText: claim }).getByRole("button", { name: "Retire" });
  await Promise.all([page.waitForNavigation(), retire.click()]);
  if (snapshot().includes(claim)) throw Error("Retired decision still in the project snapshot");
  await phone.reload();
  if ((await phone.locator("body").innerText()).includes(claim)) throw Error("Library still shows retired memory");
}
