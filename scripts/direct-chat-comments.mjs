import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { waitFor } from "./e2e-kit.mjs";

/** Send a normal reply to an idle Direct Chat, using Return. A rendered answer can arrive before its
 * turn finishes; while running the composer calls the queue endpoint, which intentionally does not
 * navigate. Wait for the idle Send control, then require the actual native reply POST and its 303
 * back to this chat rather than for every resource on the next page to finish loading. The new
 * turn's exact prompt is the user-visible evidence that the send reached this thread, once. */
export async function sendIdleDirectChatReply(page, prompt) {
  const thread = new URL(page.url());
  if (!/^\/direct-chats\/[0-9a-f]{32}$/.test(thread.pathname)) throw Error("Expected a Direct Chat thread");
  const turns = page.locator("[data-turn]");
  const draft = page.locator("#direct-chat-reply");
  const send = page.locator('.dc-send-btn[aria-label="Send"]');
  await waitFor(send, `the chat to finish before "${prompt}"`);
  const before = await turns.count();
  await draft.fill(prompt);
  await waitFor(page.locator('.dc-send-btn[aria-label="Send"]:not(:disabled):not([aria-disabled="true"])'), `Send enabled for "${prompt}"`);
  const sent = page.waitForResponse(response => {
    const request = response.request(), url = new URL(response.url());
    return request.method() === "POST" && request.isNavigationRequest() &&
      url.origin === thread.origin && url.pathname === thread.pathname + "/reply";
  }, { timeout: 30_000 }).then(response => {
    const location = response.headers().location;
    if (response.status() !== 303 || !location || new URL(location, thread).href !== thread.href ||
        new URLSearchParams(response.request().postData() ?? "").get("prompt") !== prompt) {
      throw Error(`Idle reply returned HTTP ${response.status()} or the wrong prompt/thread`);
    }
  });
  const [navigation] = await Promise.all([
    page.waitForNavigation({ waitUntil: "commit", timeout: 30_000 }),
    sent,
    draft.press("Enter", { timeout: 30_000 }),
  ]).catch(error => { throw Error(`Sending "${prompt}" as an idle reply: ${error.message}`); });
  if (navigation?.status() !== 200 || page.url() !== thread.href) throw Error(`Idle reply didn't return to the same chat: ${page.url()}`);
  await waitFor(turns.nth(before).locator('[data-from="user"]').getByText(prompt, { exact: true }), `the sent turn "${prompt}"`);
  if (await turns.count() !== before + 1) throw Error(`Expected exactly one new turn for "${prompt}"`);
}

// Scripted Direct Chat live turn. Each ordinary reply from the stand-in appends a line to README.md.
export async function reviewThreadDiff(page, out, settle) {
  const folder = out.includes("/evidence/") ? out : join("evidence", basename(out));
  mkdirSync(folder, { recursive: true });
  const thread = page.url();
  const panel = page.locator("[data-direct-chat-changes-panel]");
  const toggle = page.locator("[data-direct-chat-changes-toggle]");
  const close = panel.getByRole("button", { name: "Close changes" });
  const draft = page.locator("#direct-chat-reply");
  const pending = panel.getByRole("region", { name: "Comments" });
  const turns = page.locator("[data-turn]");
  const add = async note => {
    await panel.locator("[data-direct-chat-diff]").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await settle(page);
    const pin = panel.locator('button[data-path="README.md"][data-code="Discount rounding verified."]').last();
    const line = await pin.getAttribute("data-line");
    if (!(Number(line) > 0)) throw Error("Missing changed line");
    await pin.click();
    const field = panel.locator("[data-diff-steer] textarea");
    await field.fill(note);
    await field.press("Enter");
    await pending.getByText(note, { exact: false }).waitFor();
    return line;
  };
  for (const [width, height, colorScheme] of [[1440, 900, "light"], [390, 844, "dark"]]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    const capture = async state => {
      await settle(page);
      if (await panel.evaluate(el => Array.from(el.querySelectorAll(".dc-panel-body, .dc-pending, .dc-pending button"))
        .some(node => node.scrollWidth > node.clientWidth + 1))) throw Error("Comments overflow");
      await page.screenshot({ path: join(folder, `scripted-comments-${width}-${state}.png`) });
    };
    const before = await turns.count();
    await toggle.click();
    if (await pending.count()) throw Error("Sent comments were left in the draft");
    const first = "Explain how half cents round.";
    const firstLine = await add(first);
    await close.click();
    await sendIdleDirectChatReply(page, "Verify the rounding example again.");
    await turns.nth(before).getByRole("heading", { name: "Discount check" }).waitFor();
    await page.locator("[data-direct-chat-stop]").waitFor({ state: "detached" });
    const other = "Check the shipping example separately.";
    await draft.fill(other);
    await toggle.click();
    await pending.getByText(/diff changed since this comment/).waitFor();
    const second = "Add an example for a price of 19.99 with a 15% discount, including the amount before rounding and the final price.";
    const secondLine = await add(second);
    if (secondLine === firstLine) throw Error("The next turn didn't add a new line");
    const send = pending.getByRole("button", { name: "Send comments" });
    await send.scrollIntoViewIfNeeded();
    await capture("review");
    await page.route("**/engine/direct-chats/*/messages", route => route.abort("internetdisconnected"), { times: 1 });
    await send.click();
    await pending.getByRole("alert").waitFor();
    await capture("retry");
    await send.click();
    await pending.waitFor({ state: "detached" });
    await close.click();
    await turns.nth(before + 1).getByRole("heading", { name: "Discount check" }).waitFor();
    const sent = await turns.nth(before + 1).locator('[data-from="user"]').innerText();
    for (const part of [`"README.md":${firstLine} (the diff changed since this comment): ${first}`, `"README.md":${secondLine}: ${second}`]) {
      if (!sent.includes(part)) throw Error("The thread lost a comment or marked the wrong line as changed");
    }
    if (sent.split("> Discount rounding verified.").length !== 3 || page.url() !== thread ||
        await draft.inputValue() !== other || await turns.count() !== before + 2) throw Error("Wrong thread, quotes, draft or number of replies");
    await draft.fill("");
    await capture("sent");
  }
}
