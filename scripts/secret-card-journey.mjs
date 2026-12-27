import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { untilHydrated, waitFor } from "./e2e-kit.mjs";

// Embedded in the scripted CLI. It can prove receipt without printing the synthetic credential.
export async function secretAgent(args, fs, say, session, usage, prompt) {
  // One the person opened: any mirrored value proves it arrived whole.
  const own = (process.env.STRIPE_KEY_2 ?? process.env.STRIPE_KEY)?.slice(8) ?? process.env.CHECKOUT_KEY;
  if (own) {
    if (own.length !== 64 || own !== own.split("").reverse().join("") || args.concat(prompt).some(one => one.includes(own))) throw Error();
    return say({ type: "result", subtype: "success", is_error: false, result: "The payment check passed.", session_id: session, usage });
  }
  const name = prompt.includes("backup provider") ? "BACKUP_KEY" : "PAYMENTS_KEY";
  const value = process.env[name];
  let result = "";
  const rotated = prompt.includes("after rotating the key");
  const replace = rotated && value?.split(".")[0].length === 32;
  if (value && !replace) {
    const [left, right] = value.split(".");
    if (left.length !== (rotated ? 34 : 32) || right !== left.split("").reverse().join("") || args.some(arg => arg.includes(value))) throw Error();
    result = "The payment check passed.";
  } else {
    const config = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
    const server = config.mcpServers["toolroll-secrets"];
    const response = await fetch(server.url, {
      method: "POST", headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call",
        params: { name: "request_secret", arguments: { name, label: "Payments API key", ...(replace ? { replace: true } : {}), ...(rotated ? { why: "Verify the new checkout connection." } : {}) } } }),
    });
    if (!(await response.json()).result) throw Error();
  }
  say({ type: "result", subtype: "success", is_error: false, result, session_id: session, usage });
}

export async function secretJourney(w, install, setup, next) {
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
    const useSaved = async () => {
      const go = on.locator(".dc-secret").getByRole("button", { name: "Continue" });
      await waitFor(go, "a new chat to ask before it uses the saved key");
      if (await on.locator(".dc-secret input").count() || await on.locator(".dc-secret-line").count()) throw Error("Expected one click, not the value again");
      await go.click();
    };
    const quiet = async () => {
      if (await on.locator(".dc-turn:has(.dc-secret, .dc-secret-line) [data-direct-chat-turn-actions]").count()) throw Error("A secret turn offers history actions");
    };
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await on.setViewportSize({ width, height });
      await start(width === 390 ? "Check the payment connection for the new checkout before we publish the store" : "Check the payment connection");
      const card = on.locator(".dc-secret"), field = card.locator("input[type=password]");
      await waitFor(field, "an inline secret request");
      if (await field.inputValue() || await field.getAttribute("autocomplete") !== "off") throw Error("Expected an empty private field");
      const pictures = async (target, state) => {
        await quiet();
        for (const colorScheme of state === "replace" ? ["light"] : ["light", "dark"]) {
          await on.emulateMedia({ colorScheme });
          await target.scrollIntoViewIfNeeded();
          await on.evaluate(() => document.fonts.ready.then(() => undefined));
          const fits = await target.evaluate(el => {
            const bounds = el.getBoundingClientRect();
            const composer = document.querySelector(".dc-composer").getBoundingClientRect();
            const label = el.querySelector("label");
            if (label && [...el.querySelectorAll("span, select, button, input")].some(node =>
              parseFloat(getComputedStyle(node).fontSize) > parseFloat(getComputedStyle(label).fontSize))) return false;
            return bounds.top >= 0 && bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.bottom <= composer.top + 1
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
      const sample = half + "." + half.split("").reverse().join("");
      await field.fill(sample);
      await field.press("Escape");
      if (await field.inputValue() !== sample) throw Error("Escape discarded the answer");
      if (width === 390) await field.press("Enter");
      else await save.click();
      await waitFor(on.locator(".dc-secret-line:focus"), "focus on the receipt");
      await verified();
      await waitFor(on.locator("[data-direct-chat-turn-actions]").last(), "the reply to settle");
      const line = on.locator(".dc-secret-line");
      await waitFor(line, "a saved destination");
      if (!(await line.innerText()).includes("PAYMENTS_KEY") || await field.count() || (await on.content()).includes(sample)) throw Error("Unexpected secret history");
      await pictures(line, "saved");
      if (width === 390) {
        await start("Check the payment connection after rotating the key");
        await useSaved();
        await waitFor(field, "the agent to request a replacement");
        if (await field.inputValue() || !(await card.innerText()).includes("This replaces the saved PAYMENTS_KEY.")) throw Error("Missing replacement warning or empty field");
        await pictures(card, "replace");
        const next = randomBytes(17).toString("hex");
        const updated = next + "." + next.split("").reverse().join("");
        await field.fill(updated);
        await field.press("Enter");
        await waitFor(on.locator(".dc-secret-line:focus"), "focus on the replacement receipt");
        await verified();
        if (await line.count() !== 2 || (await on.content()).includes(updated)) throw Error("Unexpected replacement history");
        await quiet();
      }
    }
    await start("Check the payment connection again after rotating the key");
    await useSaved();
    await verified();
    await quiet();
    if (await on.locator(".dc-secret input").count()) throw Error("Asked again for a saved value");
    await next?.({ on, start, verified, quiet });
  } finally {
    await context.close();
  }
}
