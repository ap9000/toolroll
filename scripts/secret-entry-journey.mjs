import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { until, untilHydrated, waitFor } from "./e2e-kit.mjs";

/** A person's own secret card: `/secret`, and a key pasted into a message, in a chat, a new chat and while the agent works. */
export async function secretEntryJourney(w, install, { on, start, verified }) {
  const folder = join(w.out.includes("/evidence/") ? w.out : join("evidence", basename(w.out)), "secret-entry");
  mkdirSync(folder, { recursive: true });
  const mirrored = head => { const half = randomBytes(16).toString("hex"); return head + half + half.split("").reverse().join(""); };
  const key = () => mirrored(["sk", "live", ""].join("_"));
  const card = on.locator(".dc-secret"), field = card.locator("input[type=password]"), composer = on.locator("#direct-chat-reply"), line = on.locator(".dc-pasted");
  const button = (at, name) => at.getByRole("button", { name, exact: true });
  const hidden = [], posts = [];
  // One whose body can't be read proves nothing about a key, so it counts as a problem of its own.
  const unread = [];
  on.on("request", one => {
    const body = one.postData();
    if (body === null && one.method() !== "GET" && Number(one.headers()["content-length"] ?? 1) > 0) unread.push(one.method() + " " + new URL(one.url()).pathname);
    posts.push(one.url() + "\n" + (body ?? ""));
  });
  // On from before the first request to the last. While it turns interception on, a busy page can send a request the
  // browser never holds back, and Playwright never reports that one: a key in it would go unseen.
  const reads = /\/engine\/direct-chats\/[0-9a-f]{32}\?inline=1/;
  let offline = false;
  await on.route(reads, route => offline ? route.abort("internetdisconnected") : route.continue());
  // A key may be in the message being written, its field, and the one request that carries it. Never elsewhere on the page, in its storage or an address.
  const nowhere = async where => {
    const page = await on.evaluate(() => {
      const all = document.documentElement.cloneNode(true);
      for (const one of all.querySelectorAll("textarea")) one.remove();
      return JSON.stringify([all.outerHTML, location.href, document.title, Object.entries(sessionStorage), Object.entries(localStorage)]);
    });
    if (hidden.some(one => page.includes(one))) throw Error("The key is on the page or in its storage " + where);
  };
  const picture = async (target, state) => {
    const { width } = on.viewportSize();
    for (const colorScheme of ["light", "dark"]) {
      await on.emulateMedia({ colorScheme });
      await target.scrollIntoViewIfNeeded();
      const fits = await target.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1
          && document.documentElement.scrollWidth <= innerWidth + 1 && [...el.querySelectorAll("button, input, select")].every(one => innerWidth > 390 || !one.offsetHeight || one.offsetHeight >= 44);
      });
      if (!fits) throw Error("Doesn't fit: " + state + " at " + width);
      await on.screenshot({ path: join(folder, state + "-" + width + "-" + colorScheme + ".png"), animations: "disabled" });
    }
  };
  const settled = () => waitFor(on.locator("[data-direct-chat-turn-actions]").last(), "the reply to settle");
  const send = async text => { await composer.fill(text); await on.locator(".dc-send-btn").click(); };
  const receipt = async words => {
    await waitFor(on.locator(".dc-secret-line:focus"), "focus on the receipt");
    const said = await on.locator(".dc-secret-line").last().innerText();
    if (!said.startsWith(words)) throw Error("Unexpected receipt: " + said);
  };

  for (const [width, height] of [[1280, 800], [390, 844]]) {
    await on.setViewportSize({ width, height });
    await start("Review the discount rules");
    await settled();
    // What follows the name never leaves the page. The card opens empty.
    const typed = mirrored("");
    hidden.push(typed);
    posts.length = 0;
    await send("/secret CHECKOUT_KEY " + typed);
    await waitFor(card.locator("input[type=password]:focus"), "the card, ready to type in");
    if (await field.inputValue() || await composer.inputValue() || posts.some(one => one.includes(typed))) throw Error("Something after the name was kept or sent");
    await picture(card, "1-secret");
    await nowhere("after /secret");
    if (width === 1280) await card.locator("select").selectOption("run");
    await field.fill(typed);
    await field.press("Enter");
    await receipt("CHECKOUT_KEY · ");
    await verified();
    await settled();

    await send("/secret");
    const name = card.locator("input[type=text]:focus, input:not([type]):focus");
    await waitFor(name, "the card to ask for a name");
    await picture(card, "2-name");
    await name.fill("NODE_OPTIONS");
    await name.press("Enter");
    await waitFor(card.getByRole("alert").getByText("Use a name like STRIPE_KEY"), "why that name can't be used");
    await card.locator("input").fill("LOYALTY_KEY");
    await card.locator("input").press("Enter");
    await waitFor(card.locator("input[type=password]:focus"), "the same card with its name");
    await button(card, "Not now").click();
    await receipt("LOYALTY_KEY · Declined");
    await on.reload();
    await untilHydrated(on);

    // A pasted key waits for the choice. The keyboard alone saves it.
    const safe = key();
    hidden.push(safe);
    posts.length = 0;
    await composer.fill("Use " + safe + " to list customers");
    await nowhere("while it is only typed");
    await on.locator(".dc-send-btn").click();
    await waitFor(line.locator("button:focus").getByText("Save it safely"), "the choice, on its default");
    if (await line.getByRole("button").count() !== 2 || (await line.innerText()).includes("sk_")) throw Error("Expected one line and two choices");
    await picture(line, "3-choice");
    await on.keyboard.press("Escape");
    await waitFor(on.locator("#direct-chat-reply:focus"), "the message again");
    if (await line.count() || !(await composer.inputValue()).includes(safe)) throw Error("Escape lost the message");
    await on.locator(".dc-send-btn").click();
    await waitFor(line, "the choice again");
    await on.keyboard.press("Enter");
    await waitFor(card.locator("input[type=password]:focus"), "the card with the key in it");
    if (await field.inputValue() !== safe || await composer.inputValue() !== "Use STRIPE_KEY to list customers") throw Error("The key or the message is not where it belongs");
    await composer.focus();
    await on.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    if ((await composer.inputValue()).includes(safe)) throw Error("Undo brought the key back");
    await composer.fill("Use STRIPE_KEY to list customers");
    await picture(card, "4-card");
    await nowhere("on the card");
    if (posts.filter(one => one.includes(safe)).some(one => one.split("\n")[0].includes(safe) || !one.includes("askSecrets=1"))) throw Error("The key went somewhere before it was saved");
    await field.press("Enter");
    await receipt("STRIPE_KEY · ");
    await verified();
    await settled();
    await nowhere("after it was saved");
    await picture(on.locator(".dc-secret-line").last(), "5-saved");

    // Sending it anyway is one yes, for that message only.
    const loud = key();
    await send("Use " + loud + " for the demo");
    await waitFor(line, "the choice for another key");
    await on.keyboard.press("Tab");
    await on.keyboard.press("Enter");
    await waitFor(on.locator(".dc-turn").getByText(loud), "the message in the chat");
    await settled();
    await send("Use " + loud + " for the demo");
    await waitFor(line, "the choice, asked again");
    await composer.fill("Never mind");
    if (await line.count()) throw Error("Changing the message kept the choice");

    // A comment can quote a key too, on any line of it.
    const noted = key();
    hidden.push(noted);
    if (width > 390) {
      await on.locator("[data-direct-chat-changes-toggle]").click();
      await on.locator(".dc-pins button").first().click();
      await on.locator(".diff-steer textarea").fill("Line one\n\t" + noted);
      await on.locator(".diff-steer-row").getByRole("button").last().click();
      await waitFor(on.locator(".dc-pending").getByText(noted), "the comment, waiting to be sent");
      if (await on.evaluate(one => JSON.stringify(Object.entries(sessionStorage)).includes(one), noted)) throw Error("A key in a comment was stored");
      await on.locator(".dc-pending").getByRole("button", { name: "Remove comment" }).click();
      await on.locator("[data-direct-chat-changes-toggle]").click();
    }

    // A new chat has nowhere to keep the key yet, so its card opens before anything else. A second key gets its own.
    const first = key(), second = key();
    hidden.push(first, second);
    await on.goto(install.base + "/direct-chats");
    await untilHydrated(on);
    await on.fill("#dc-new-prompt", "Use " + first + " to list customers\n\t" + second);
    await until("the agent to be ready", () => on.locator(".dc-start-btn").isEnabled(), { everyMs: 100 });
    await on.locator(".dc-start-btn").click();
    await waitFor(line.locator("button:focus"), "the choice in a new chat");
    await picture(line, "6-new-choice");
    await on.keyboard.press("Enter");
    await waitFor(card.locator("input[type=password]:focus"), "the card in a new chat");
    if (await field.inputValue() !== first) throw Error("The new chat's card lost the key");
    await picture(card, "7-new-card");
    await nowhere("in a new chat");
    await field.press("Enter");
    await waitFor(line.locator("button:focus"), "the choice for the second key");
    await nowhere("between two keys");
    const save = button(line, "Save it safely");
    await until("the second card, once the first reply finishes", async () => {
      if (await field.isVisible()) return true;
      if (await save.isEnabled({ timeout: 100 }).catch(() => false)) await save.click({ timeout: 1000 }).catch(() => undefined);
      return false;
    }, { everyMs: 300, timeoutMs: 30_000, seen: () => on.locator("main").innerText() });
    if (await field.inputValue() !== second) throw Error("The second card lost its key");
    await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/), field.press("Enter")]);
    await untilHydrated(on);
    await verified();
    if (await composer.inputValue() !== "Use STRIPE_KEY to list customers\n\tSTRIPE_KEY_2") throw Error("The rest of the message didn't follow into the chat");
    await nowhere("in the chat it began");
  }

  await withTrouble();

  // While the agent works a key is asked about before it is queued, and a card waits for the reply.
  await start("Run the long audit");
  const queued = key(), waiting = on.locator("[data-direct-chat-queued-followup]");
  await waitFor(on.locator("[data-direct-chat-stop]"), "a running reply");
  await send("Then use " + queued);
  await waitFor(line, "the choice before the queue");
  if (await waiting.count()) throw Error("The key was queued before the choice");
  await button(line, "Save it safely").click();
  await waitFor(on.getByRole("alert").getByText("Wait for the reply to finish"), "why a card can't open yet");
  if (!(await composer.inputValue()).includes(queued)) throw Error("The message was lost while waiting");
  await button(line, "Send anyway").click();
  await waitFor(waiting.getByText(queued), "the queued message");
  await on.locator("[data-direct-chat-stop]").click();

  const kept = holding(install.root, hidden);
  if (kept.length) throw Error("A key is in " + kept.join(", "));

  /** What a person wrote survives a card that can't load, a tab that keeps nothing, and a page that isn't ready. */
  async function withTrouble() {
    await on.setViewportSize({ width: 390, height: 844 });
    const late = () => waitFor(on.getByText("Couldn’t show the card."), "why the card isn't here");
    const problems = [];
    const attempt = async (what, steps) => { try { await steps(); } catch (error) { problems.push(what + ": " + error.message.split("\n")[0]); } finally { offline = false; } };
    const cards = () => posts.filter(one => /prompt=%2Fsecret/.test(one)).length;
    // The names of what each request carried, never what it was.
    const asked = () => " (sent: " + (posts.filter(one => !one.endsWith("\n")).map(one => new URL(one.split("\n")[0]).pathname.replace(/[0-9a-f]{32}/, "…") + " " + [...new URLSearchParams(one.slice(one.indexOf("\n") + 1)).keys()].join("+")).join(", ") || "nothing") + "; unread: " + (unread.join(", ") || "none") + ")";
    const newChat = async text => {
      await on.goto(install.base + "/direct-chats");
      await untilHydrated(on);
      await on.fill("#dc-new-prompt", text);
      await until("the agent to be ready", () => on.locator(".dc-start-btn").isEnabled(), { everyMs: 100 });
      await on.locator(".dc-start-btn").click();
      await waitFor(line.locator("button:focus"), "the choice");
    };
    await attempt("In a chat, the card can't load", async () => {
      await start("Review the discount rules");
      await settled();
      const safe = key(), text = "Use " + safe + " to list customers";
      hidden.push(safe);
      posts.length = 0;
      await send(text);
      await waitFor(line.locator("button:focus"), "the choice");
      offline = true;
      await on.keyboard.press("Enter");
      await late();
      if (await composer.inputValue() !== text) throw Error("The message left before its card was on screen");
      await picture(line, "8-late");
      offline = false;
      if (await line.isVisible()) await button(line, "Save it safely").click();
      await waitFor(card.locator("input[type=password]:focus"), "the card, once it loads");
      if (await field.inputValue() !== safe || await composer.inputValue() !== "Use STRIPE_KEY to list customers" ) throw Error("The key or the message");
      if (cards() !== 1) throw Error("Expected one card, not " + cards() + asked());
      await button(card, "Not now").click();
      await receipt("STRIPE_KEY · Declined");
    });
    await attempt("In a new chat, the card can't load and the tab keeps nothing", async () => {
      const safe = key(), text = "Use " + safe + " to list customers";
      hidden.push(safe);
      posts.length = 0;
      await newChat(text);
      offline = true;
      await on.keyboard.press("Enter");
      await late();
      if (await on.locator("#dc-new-prompt").inputValue() !== text) throw Error("The message left before its card was on screen");
      offline = false;
      await button(line, "Save it safely").click();
      await waitFor(card.locator("input[type=password]:focus"), "the card, once it loads");
      if (await field.inputValue() !== safe) throw Error("The key is gone");
      if (cards() !== 1) throw Error("Expected one card, not " + cards() + asked());
      await on.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); }; });
      await button(card, "Not now").click();
      await waitFor(on.getByText("This browser can’t keep the rest"), "why the message is still here");
      if (await on.locator("#dc-new-prompt").inputValue() !== "Use STRIPE_KEY to list customers") throw Error("The rest of the message is gone");
      await Promise.all([on.waitForURL(/\/direct-chats\/[0-9a-f]{32}$/), on.locator(".dc-start-btn").click()]);
      await waitFor(on.locator(".dc-turn").getByText("Use STRIPE_KEY to list customers"), "the message in the chat it began");
      await settled();
    });
    await attempt("A name no card can take", async () => {
      const before = await on.locator(".dc-turn").count(), long = Array.from({ length: 6 }, () => "K" + randomBytes(4).toString("hex").toUpperCase()).join("_");
      hidden.push(long);
      posts.length = 0;
      await send("/secret NODE_OPTIONS");
      await waitFor(on.getByText("Use a name like STRIPE_KEY: up to 40"), "why that name can't be used");
      await send("/secret " + long);
      await waitFor(on.getByText("Use a name like STRIPE_KEY: up to 40"), "why a long name can't be used");
      if (posts.some(one => one.includes(long)) || await on.locator(".dc-turn").count() !== before) throw Error("A long token was sent, or a blank turn was made");
      await nowhere("after a long name");
      await composer.fill("");
    });
    // A key in the middle of several lines: exactly the key is saved, and every other character stays.
    const lines = value => "  First line \u{1F44B}\u{1F3FD}\n\nUse " + value + "\nto list customers.\n\tThen stop.\n\n";
    const attach = async name => {
      await on.setInputFiles("[data-direct-chat-file-input]", { name, mimeType: "text/plain", buffer: Buffer.from("Plan A\n") });
      await waitFor(on.locator(".dc-composer[data-has-files]"), "the attached file");
    };
    const fromLines = async (save, before) => {
      const safe = key();
      hidden.push(safe);
      await composer.fill(lines(safe));
      if (before) await before();
      posts.length = 0;
      await on.locator(".dc-send-btn").click();
      await waitFor(line.locator("button:focus").getByText("Save it safely"), "the safe choice");
      await on.keyboard.press("Enter");
      await waitFor(card.locator("input[type=password]:focus"), "the card");
      if (await field.inputValue() !== safe) throw Error("The card doesn't hold exactly the key");
      if (await composer.inputValue() !== lines("STRIPE_KEY")) throw Error("The rest of the message changed: " + JSON.stringify((await composer.inputValue()).replaceAll(safe, "KEY")));
      const sent = posts.filter(one => /\/messages\n/.test(one))[0];
      if (save) {
        await field.press("Enter");
        await receipt("STRIPE_KEY · ");
        await verified();
        await settled();
      } else {
        await button(card, "Not now").click();
        await receipt("STRIPE_KEY · Declined");
      }
      return sent;
    };
    await attempt("A message of several lines", async () => {
      await start("Review the discount rules");
      await settled();
      const sent = await fromLines(true);
      if (/%0D/i.test(sent)) throw Error("The page's script now sends CR LF");
      // The rest goes on as it was written, and comes back that way.
      await on.locator(".dc-send-btn").click();
      const last = on.locator(".dc-turn").last();
      await waitFor(last.getByText("to list customers."), "the rest of the message");
      await settled();
      const kept = await on.evaluate(async () => (await (await fetch("/engine" + location.pathname + "?inline=1")).json()).turns.at(-1).userPrompt);
      if (kept !== lines("STRIPE_KEY").trim()) throw Error("The message was saved as " + JSON.stringify(kept));
    });
    await attempt("Several lines from a browser that hands its page CR LF", async () => {
      await start("Review the discount rules");
      await settled();
      await on.evaluate(() => {
        window.FormData = class extends FormData {
          get(name) { const value = super.get(name); return typeof value === "string" ? value.replace(/\r?\n/g, "\r\n") : value; }
        };
      });
      if (!/%0D%0A/i.test(await fromLines(false))) throw Error("The message wasn't sent with CR LF");
      await on.reload();
      await untilHydrated(on);
    });
    await attempt("Several lines with a file", async () => {
      await start("Review the discount rules");
      await settled();
      await fromLines(false, () => attach("notes.txt"));
      // A key in a file's name can't be taken out of the message, and Return never sends it.
      await on.reload();
      await untilHydrated(on);
      await composer.fill("Read this");
      await attach(key() + ".txt");
      await on.locator(".dc-send-btn").click();
      await waitFor(line, "the question");
      await until("focus on the question", () => line.evaluate(row => row.contains(document.activeElement)), { everyMs: 50 });
      if (await button(line, "Save it safely").count() || await line.locator("button:focus").count()) throw Error("Focus is on a choice nobody made");
      await picture(line, "10-no-safe-choice");
      const turns = await on.locator(".dc-turn").count();
      posts.length = 0;
      await on.keyboard.press("Enter");
      await on.keyboard.press("Tab");
      await waitFor(line.locator("button:focus").getByText("Send anyway"), "the keyboard to reach the choice");
      if (posts.some(one => one.includes("/messages")) || await on.locator(".dc-turn").count() !== turns) throw Error("Return sent the key");
      await on.keyboard.press("Escape");
      await waitFor(on.locator("#direct-chat-reply:focus"), "the message again");
      await on.locator("[data-remove-attachment]").first().click();
      await composer.fill("");
    });
    await attempt("The page's plain form", async () => {
      await start("Review the discount rules");
      await settled();
      const chat = on.url(), safe = key(), text = "Use " + safe + " to list customers";
      // The page's own notice, never the message, which may hold the key.
      const back = () => on.waitForURL(chat).catch(async () => {
        throw Error("The message didn't lead back to the chat. The page said: " + (await on.locator(".k-notice").allInnerTexts()).join(" "));
      });
      hidden.push(safe);
      await composer.fill(text);
      // Past the page's own handler, as a press before it is ready would go.
      await on.evaluate(() => document.querySelector(".dc-composer-form").submit());
      await waitFor(on.getByText("This looks like a key, so it wasn’t sent."), "why it wasn't sent");
      const words = on.locator("#dc-unsent");
      if (await words.inputValue() !== text || on.url().includes(safe) || (await on.title()).includes(safe)) throw Error("The words didn't come back, or the key is in the address or title");
      await picture(on.locator(".dc-unsent"), "9-plain");
      await untilHydrated(on);
      await words.fill("List customers without a key");
      await on.getByRole("button", { name: "Send", exact: true }).click();
      await back();
      await waitFor(on.locator(".dc-turn").getByText("List customers without a key"), "the edited message in the chat");
      await settled();
      // Several lines, and a key whose end was not copied. A form sends them with CR LF. The person sends it anyway.
      const cutShort = ["-----BEGIN RSA PRIVATE", "KEY-----\n"].join(" ") + [1, 2].map(() => randomBytes(48).toString("base64")).join("\n"), words2 = "\nIs this whole?\n" + cutShort + "\n\nThank you.";
      await untilHydrated(on);
      await composer.fill(words2);
      await on.evaluate(() => document.querySelector(".dc-composer-form").submit());
      await waitFor(on.getByText("This looks like a key, so it wasn’t sent."), "why the key that was cut short wasn't sent");
      if (await words.inputValue() !== words2) throw Error("The lines didn't come back as they were");
      await untilHydrated(on);
      await Promise.all([back(), button(on, "Send anyway").click()]);
      await waitFor(on.locator(".dc-turn").last().getByText("Is this whole?"), "the message sent anyway");
      await settled();
      // A new chat can't start until its page is ready.
      await on.route(/\/assets\/.*\.js/, route => route.abort());
      await on.goto(install.base + "/direct-chats");
      const ready = await on.locator(".dc-start-btn").first().isEnabled();
      await on.unroute(/\/assets\/.*\.js/);
      if (ready) throw Error("A new chat can start before the page can ask");
    });
    if (unread.length > 0) problems.push("Requests whose body couldn't be read, so nothing proves they carried no key: " + unread.join(", "));
    if (problems.length) throw Error(problems.join("; "));
  }
}

/** Files under `folder` with any of `values`, but for `skip`. The install is running, so one that goes meanwhile holds nothing. */
export function holding(folder, values, skip = "") {
  let all;
  try { all = readdirSync(folder, { withFileTypes: true }); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return all.flatMap(one => {
    const path = join(folder, one.name);
    if (path === skip) return [];
    if (one.isDirectory()) return holding(path, values, skip);
    if (!one.isFile()) return [];
    try { const text = readFileSync(path); return values.some(value => text.includes(value)) ? [path] : []; }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  });
}
