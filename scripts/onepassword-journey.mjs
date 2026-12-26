import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { fakeOp, idOf } from "../test/fake-op.mjs";
import { until, waitFor } from "./e2e-kit.mjs";
import { probePage } from "./settings-journey/probes.mjs";

/** Choosing a secret from 1Password on the card, with a stand-in `op`: the picker, the receipt, reuse and a locked vault. */
export async function onePasswordJourney(w, install, { on, start, verified, quiet }) {
  const folder = join(w.out.includes("/evidence/") ? w.out : join("evidence", basename(w.out)), "onepassword"), tool = join(install.root, "op");
  for (const one of [folder, tool]) mkdirSync(one, { recursive: true });
  const half = randomBytes(16).toString("hex"), value = half + "." + half.split("").reverse().join("");
  const names = ["Backup payments provider", "Harbor rewards"];
  const hidden = (id, label) => ({ id, label, type: "CONCEALED", section: { id: "add more" } });
  const op = fakeOp(tool, {
    value, fields: [hidden("credential", "credential")],
    items: [names[1], "Accounting", "Domain registrar", "Email delivery", "Error reports", "Maps", names[0], "Shipping labels", "A long item name that a teammate wrote to say where this came from"]
      .map((title, n) => ({ id: idOf("item" + n), title, vault: { id: "v".repeat(26), name: n % 3 ? "Shop" : "Shared with contractors" } })),
  });
  symlinkSync(join(tool, "op"), join(install.bin, "op"));
  const card = on.locator(".dc-secret"), line = on.locator(".dc-secret-line"), rows = card.locator(".dc-secret-pick li button");
  const button = name => card.getByRole("button", { name, exact: true });
  const picture = async (target, state) => {
    await quiet();
    for (const [width, height] of [[1280, 800], [390, 844]]) for (const colorScheme of ["light", "dark"]) {
      await on.setViewportSize({ width, height });
      await on.emulateMedia({ colorScheme });
      await target.scrollIntoViewIfNeeded();
      const fits = await target.evaluate(el => {
        const box = el.getBoundingClientRect(), composer = document.querySelector(".dc-composer").getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth + 1 && box.bottom <= composer.top + 1 && el.scrollWidth <= el.clientWidth + 1
          && document.documentElement.scrollWidth <= innerWidth + 1 && [...el.querySelectorAll("button, input, select")].every(one => innerWidth > 390 || !one.offsetHeight || one.offsetHeight >= 44);
      });
      if (!fits) throw Error("The 1Password card doesn't fit: " + state + " at " + width);
      await on.screenshot({ path: join(folder, state + "-" + width + "-" + colorScheme + ".png"), animations: "disabled" });
    }
  };
  const receipt = async () => {
    await waitFor(on.locator(".dc-secret-line:focus"), "focus on the receipt");
    if (await line.last().innerText() !== "BACKUP_KEY · 1Password") throw Error("Unexpected receipt: " + await line.last().innerText());
    await verified();
    await waitFor(on.locator("[data-direct-chat-turn-actions]").last(), "the reply to settle");
  };

  await start("Check the backup provider before we publish the store");
  await waitFor(button("Use 1Password"), "the 1Password choice");
  if (op.calls().length) throw Error("1Password was asked before anyone chose it");
  await picture(card, "1-card");
  const asking = () => { try { return process.kill(op.pid(), 0); } catch { return false; } };
  op.mode("hang");
  await button("Use 1Password").click();
  await waitFor(card.getByText("Approve in 1Password on this computer"), "what to do while it waits");
  // Escape gives up on the wait, from the keyboard alone, and the field is still there.
  await until("1Password to be asked", asking);
  await on.keyboard.press("Escape");
  await waitFor(card.locator("input:focus"), "the field again");
  await until("Escape to stop 1Password", () => !asking());
  op.mode("slow");
  await button("Use 1Password").click();
  await op.approve();
  op.mode("ready");
  await waitFor(rows.first(), "the items");
  if (!(await rows.first().innerText()).startsWith(names[0])) throw Error("The closest item isn't first");
  await picture(card, "2-list");
  // The keyboard alone: searching never chooses, and one field needs no second question.
  const search = card.getByRole("searchbox", { name: "Search 1Password" });
  await search.fill("harbor");
  await waitFor(rows, "one match");
  const asked = op.calls().length;
  await search.press("Enter");
  if (op.calls().length !== asked) throw Error("Enter in the search chose an item");
  op.holds([hidden("live", "Live key"), hidden("test", "Test key")]);
  await search.press("ArrowDown");
  await on.keyboard.press("Enter");
  await waitFor(button("Live key"), "the fields");
  await button("Back").click();
  await waitFor(card.locator("input:focus"), "the list again");
  await rows.first().click();
  await waitFor(button("Live key"), "the fields again");
  await on.keyboard.press("Enter");
  await waitFor(card.getByText("Harbor rewards · Live key"), "the chosen field");
  await button("Clear").click();
  await waitFor(card.locator("input[type=password]:focus"), "the field to type in");
  await button("Use 1Password").click();
  op.holds([hidden("credential", "credential")]);
  await waitFor(rows.first(), "the items again");
  await rows.first().click();
  await waitFor(card.getByText(names[0] + " · credential"), "the chosen item");
  if (await card.locator("select").inputValue() !== "1password") throw Error("Keeping it in 1Password isn't the default");
  await picture(card, "3-chosen");
  await button("Continue").click();
  await receipt();
  await picture(line.last(), "4-receipt");
  if (!op.calls().at(-1).endsWith("/" + idOf("item6") + "/add more/credential")) throw Error("Another item was read");

  // A new chat asks first. Leaving it ends the wait. Locked, it says so and keeps the card.
  await start("Check the backup provider again");
  await waitFor(card.getByText("Saved item"), "the saved reference");
  await picture(card, "5-saved");
  const chat = on.url();
  op.mode("hang");
  await button("Continue").click();
  await until("1Password to be asked", asking);
  await on.locator(".dc-back-link").click();
  await until("leaving the chat to stop 1Password", () => !asking());
  op.mode("ready");
  await on.goto(chat);
  await button("Change").click();
  await waitFor(rows.first(), "another item to choose");
  await button("Cancel").click();
  await waitFor(card.locator("span:focus").getByText("Saved item"), "the saved reference again");
  op.mode("locked");
  await button("Continue").click();
  await waitFor(card.getByRole("alert").getByText("1Password is locked"), "why it didn't work");
  op.mode("ready");
  await button("Continue").click();
  await receipt();

  await on.goto(install.base + "/settings/integrations");
  const setting = on.locator("#integrations-1password");
  await waitFor(setting.getByText("1Password may ask for approval"), "the service account setting");
  for (const [width, height] of [[1280, 800], [390, 844]]) for (const colorScheme of ["light", "dark"]) {
    await on.setViewportSize({ width, height });
    await on.emulateMedia({ colorScheme });
    await setting.scrollIntoViewIfNeeded();
    const { findings } = await probePage(on, { width, skip: ["sidebar", "arrow-keys"] });
    if (findings.length) throw Error("The 1Password setting: " + JSON.stringify(findings));
    await setting.scrollIntoViewIfNeeded();
    await on.screenshot({ path: join(folder, "6-settings-" + width + "-" + colorScheme + ".png"), animations: "disabled" });
  }
  const page = await on.content(), private_ = [value, half, ...names, "Live key"];
  if (private_.some(one => page.includes(one))) throw Error("The page still holds a value or an item's name");
  for (const file of readdirSync(install.root, { recursive: true, encoding: "utf8" })) {
    const path = join(install.root, file);
    if (file.startsWith("op/") || !lstatSync(path).isFile()) continue;
    const text = readFileSync(path);
    if (private_.some(one => text.includes(one))) throw Error("A value or an item's name is in " + file);
  }
}
