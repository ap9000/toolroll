import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { untilHydrated, waitFor } from "./e2e-kit.mjs";

// Embedded in the scripted CLI. It can prove receipt without printing the synthetic credential.
export async function secretAgent(args, fs, say, session, usage) {
  const value = process.env.PAYMENTS_KEY;
  let result = "";
  if (value) {
    const [left, right] = value.split(".");
    if (left.length !== 32 || right !== [...left].reverse().join("") || args.some(arg => arg.includes(value))) throw Error();
    result = "The payment check passed.";
  } else {
    const config = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
    const server = config.mcpServers["toolroll-secrets"];
    const response = await fetch(server.url, {
      method: "POST", headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call",
        params: { name: "request_secret", arguments: { name: "PAYMENTS_KEY", label: "Payments API key" } } }),
    });
    if (!(await response.json()).result) throw Error();
  }
  say({ type: "result", subtype: "success", is_error: false, result, session_id: session, usage });
}

export async function secretJourney(w, install, setup) {
  const folder = w.out.includes("/evidence/") ? w.out : join("evidence", basename(w.out));
  mkdirSync(folder, { recursive: true });
  const context = await w.browser.newContext({ deviceScaleFactor: 1 });
  const on = await context.newPage();
  w.openPages.push(on);
  try {
    await setup(on);
    const start = async prompt => {
      await on.goto(install.base + "/direct-chats");
      await untilHydrated(on);
      await on.fill("#dc-new-prompt", prompt);
      await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/), on.locator("[data-direct-chat-new-composer] button[type=submit]").click()]);
    };
    const verified = () => waitFor(on.getByText("The payment check passed.", { exact: true }), "the resumed process to verify the value");
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await on.setViewportSize({ width, height });
      await start(width === 390 ? "Check the payment connection for the new checkout before we publish the store" : "Check the payment connection");
      const card = on.locator(".dc-secret"), field = card.locator("input[type=password]");
      await waitFor(field, "an inline secret request");
      if (await field.inputValue() || await field.getAttribute("autocomplete") !== "off") throw Error("Expected an empty private field");
      const pictures = async (target, state) => {
        for (const colorScheme of ["light", "dark"]) {
          await on.emulateMedia({ colorScheme });
          await target.scrollIntoViewIfNeeded();
          await on.evaluate(() => document.fonts.ready.then(() => undefined));
          const fits = await target.evaluate(el => {
            const bounds = el.getBoundingClientRect();
            const composer = document.querySelector(".dc-composer").getBoundingClientRect();
            return bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.bottom <= composer.top + 1
              && document.documentElement.scrollWidth <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1
              && [...el.querySelectorAll("button, input, select")].every(one => innerWidth > 390 || one.offsetHeight >= 44);
          });
          if (!fits) throw Error("Secret card controls overflow or overlap the composer");
          await on.screenshot({ path: join(folder, "secret-" + state + "-" + width + "-" + colorScheme + ".png"), animations: "disabled" });
        }
      };
      if (width === 1280) await card.locator("select").selectOption("run");
      else if (await card.locator("select").inputValue() !== "local") throw Error("Expected the computer store");
      await pictures(card, "waiting");
      const save = card.getByRole("button", { name: "Save securely" });
      await field.fill("z".repeat(4001));
      await save.click();
      await waitFor(card.getByRole("alert"), "oversize refusal");
      const half = randomBytes(16).toString("hex");
      const sample = half + "." + [...half].reverse().join("");
      await field.fill(sample);
      await save.click();
      await verified();
      const line = on.locator(".dc-secret-line");
      await waitFor(line, "a saved destination");
      if (!(await line.innerText()).includes("PAYMENTS_KEY") || await field.count() || (await on.content()).includes(sample)) throw Error("Unexpected secret history");
      await pictures(line, "saved");
    }
    await start("Check the payment connection again");
    await verified();
    if (await on.locator(".dc-secret input").count()) throw Error("Asked again for a saved value");
  } finally {
    await context.close();
  }
}
