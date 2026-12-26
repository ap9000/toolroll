import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Synthetic Pages in the scripted Canvas journey's isolated project.
export async function presentPages({ on, file, url, button, capture, width, orders, build }) {
  const slug = "receipt-review";
  const path = join(dirname(file), slug + ".md");
  const pane = on.locator('[data-canvas-pane="' + slug + '"]');
  const show = async (genre, body, task = "") => {
    writeFileSync(path, ["---", "toolroll: page/v1", "title: Receipt review", "genre: " + genre,
      "task_ids: " + JSON.stringify(task ? [task] : []), "---", body].join("\n"));
    await on.goto(url.origin + "/canvas/" + slug + "?project=" + url.searchParams.get("project"));
    await pane.waitFor();
  };
  await show("deck", ["# Receipt review", "---", "## Discount breakdown", "Show the saving beside each item.",
    "~~~", "## Sample receipt", "~~~", "---", "## Order totals", "### Tax included", ...orders].join("\n\n"));
  const present = button(pane, "Present");
  await present.click();
  const dialog = pane.locator("dialog[open]");
  await dialog.getByText("1 of 2", { exact: true }).waitFor();
  await capture("first-slide");
  if (width < 760) {
    await dialog.locator(".cv-slide").evaluate(node => {
      const touch = clientX => new Touch({ identifier: 1, target: node, clientX, clientY: 160 });
      node.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(300)] }));
      node.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [touch(60)] }));
    });
  } else await on.keyboard.press("ArrowRight");
  await dialog.getByText("2 of 2", { exact: true }).waitFor();
  await dialog.getByRole("heading", { name: "Order totals" }).waitFor();
  if (await dialog.evaluate(node => node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)) {
    throw Error("Slide controls overflowed");
  }
  await capture("long-slide");
  await on.keyboard.press("ArrowLeft");
  await dialog.getByText("1 of 2", { exact: true }).waitFor();
  await on.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  if (!await present.evaluate(node => node === document.activeElement)) throw Error("Lost keyboard focus after presenting");
  const more = button(pane, "More");
  await more.click();
  const download = on.waitForEvent("download");
  await button(on, "Save HTML").click();
  const html = readFileSync(await (await download).path(), "utf8");
  if (html.split("</section>").length !== 3 || !html.includes("Discount breakdown") || !html.includes("Order totals")) {
    throw Error("Missing exported slide");
  }
  await more.click();
  const popup = on.waitForEvent("popup");
  await button(on, "Print or save PDF").click();
  const print = await popup;
  try {
    await print.locator("article section").nth(1).waitFor();
    const pdf = await print.pdf({ preferCSSPageSize: true });
    if (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length !== 2) throw Error("Expected one PDF page per slide");
  } finally { await print.close(); }

  await show("design", "## Checkout\nCompare the saved layouts.");
  await pane.getByText("Screens", { exact: true }).click();
  await pane.getByText("No saved screens.").waitFor();
  await capture("screens-empty");
  await show("user-journey", "## Review discounts\nCheck the total before paying.", "receipt-evidence");
  await on.route("**/t/receipt-evidence/result", route => route.fulfill({ status: 200, body: "unreadable" }), { times: 1 });
  await pane.getByText("Screens", { exact: true }).click();
  await button(pane, "Try again").waitFor();
  await capture("screens-unavailable");
  await button(pane, "Try again").click();
  const original = pane.locator('a[href^="/r/' + build + '/evidence/"]');
  await original.locator("img").evaluate(image => image.decode());
  await capture("screens");
  const opened = on.waitForEvent("popup");
  await original.click();
  const image = await opened;
  try {
    await image.locator("img").evaluate(node => node.decode());
    if (new URL(image.url()).pathname !== await original.getAttribute("href")) throw Error("Wrong original picture");
  } finally { await image.close(); }
}
