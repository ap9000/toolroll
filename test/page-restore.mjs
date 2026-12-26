import { readFileSync } from "node:fs";
import { parsePage } from "../dist/pages.js";

// The Canvas journey's synthetic long Page has different text and genre from its earliest commit.
export async function restorePageDraft({ on, pane, button, capture, file, original, git }) {
  const before = readFileSync(file, "utf8");
  const reply = on.locator("#direct-chat-reply, #task-message");
  const message = await reply.inputValue();
  const history = pane.locator(".cv-back");
  const restore = button(history, "Restore as draft");
  const select = async () => {
    await history.getByLabel("From version").selectOption({ index: 2 });
    await history.locator(".cv-removed", { hasText: "Receipt plan" }).waitFor();
    await restore.waitFor();
  };
  await button(pane, "More").click();
  await button(on, "History").click();
  await select();
  git("commit", "--allow-empty", "-qm", "Review the draft");
  await restore.click();
  await history.getByText(/latest commit changed/).waitFor();
  if (await restore.count() || readFileSync(file, "utf8") !== before) throw Error("Stale version restored");
  await button(history, "Try again").click();
  await select();
  await capture("restore-history");
  await restore.press("Enter");
  const body = pane.getByLabel("Markdown", { exact: true });
  await body.waitFor();
  const expected = original.split("\n---\n")[1].replace("Show the receipt after payment.", "List the tax separately.");
  if (await pane.getByLabel("Title", { exact: true }).inputValue() !== "Receipt plan" ||
      await body.inputValue() !== expected || readFileSync(file, "utf8") !== before) throw Error("Wrong draft or saved early");
  await capture("restore-draft");
  const revision = expected + [
    "", "Show shipping below the tax line.", "", "| Method | Cost |", "| --- | ---: |",
    "| Standard | $2 |", "| Express | $10 |", "| Pickup | $0 |", "| International | |", "",
  ].join("\n");
  await body.fill(revision);
  await button(pane, "Preview").click();
  const table = pane.locator("table", { hasText: "Express" });
  const sort = button(table, "Sort by Cost");
  const chart = button(table, "Chart Cost");
  await sort.press("Enter");
  const order = async names => {
    const labels = await table.locator("tbody td:first-child").allTextContents();
    if (labels.join() !== names) throw Error("Wrong price order: " + labels.join());
  };
  await order("Pickup,Standard,Express,International");
  await chart.click();
  if (await table.locator(".cv-bar").count() !== 3) throw Error("Missing cost drawn as zero");
  await capture("table-chart");
  await sort.click();
  await order("Express,Standard,Pickup,International");
  await sort.click();
  await order("Standard,Express,Pickup,International");
  await chart.click();
  if (await table.locator(".cv-bar").count()) throw Error("Chart did not close");
  await sort.click();
  if (readFileSync(file, "utf8") !== before) throw Error("Preview changed the file");
  await button(pane, "Save").click();
  await button(pane, "Edit").waitFor();
  const saved = parsePage("checkout", readFileSync(file, "utf8"));
  if (!saved.ok || saved.page.body !== revision || saved.page.frontmatter.title !== "Receipt plan" ||
      saved.page.frontmatter.genre !== "note" || await reply.inputValue() !== message) throw Error("Restore lost current context");
  await button(pane, "Changes").click();
  await pane.locator(".cv-added", { hasText: "Show shipping below" }).waitFor();
  await capture("restore-saved");
}
