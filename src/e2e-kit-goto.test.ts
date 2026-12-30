import { expect, it } from "vitest";
import { clickForId, gotoSettled, sendBackRevision } from "../scripts/e2e-kit.mjs";

// A live task page loads itself again once its plan is ready. When that meets a journey's own visit, Chromium calls the
// visit off, and the page being left still answers "loaded".
function livePage(reloads: number, message = "is interrupted by another navigation to \"/t/old?version=new\"") {
  const page = {
    shown: "/t/old?version=new",
    async goto(url: string) {
      if (reloads-- > 0) throw new Error(`page.goto: Navigation to "${url}" ${message}`);
      page.shown = url;
    },
    async waitForLoadState() { /* the page being left has loaded already */ },
  };
  return page;
}

it.each([undefined, "net::ERR_ABORTED"])("a visit the open page's own reload called off is made again, so the journey is on the page it asked for (%s)", async said => {
  const page = livePage(1, said);
  await gotoSettled(page, "/t/new");
  expect(page.shown).toBe("/t/new");
});

it("a second interruption, or any other failure, still fails", async () => {
  await expect(gotoSettled(livePage(2), "/t/new")).rejects.toThrow(/interrupted by another navigation/);
  const refused = livePage(1, "net::ERR_CONNECTION_REFUSED");
  await expect(gotoSettled(refused, "/t/new")).rejects.toThrow(/CONNECTION_REFUSED/);
  expect(refused.shown).toBe("/t/old?version=new");
});

// A refusal can commit the form's own address. Query text, a different site or a nested
// route with the right-looking number must never supply the next journey's identity.
function navigatingPage(from: string, destinations: string[]) {
  const base = "http://127.0.0.1:49270";
  let shown = new URL(from, base);
  let match: (url: URL) => boolean = () => false;
  const click = async () => {
    for (const next of destinations) {
      shown = new URL(next, base);
      if (match(shown)) return;
    }
    throw Error("No matching destination");
  };
  return {
    url: () => shown.href,
    waitForURL: async (matches: (url: URL) => boolean) => { match = matches; },
    locator: () => ({ click }),
  };
}

it.each([
  ["flow", "/flows/new/blank", "/flows/41", "41"],
  ["task", "/tasks/new", "/t/t-42", "t-42"],
  ["subagent", "/settings/lead/subagents", "/settings/lead/subagents/43", "43"],
] as const)("a %s id comes from its own detail page", async (kind, form, target, expected) => {
  const page = navigatingPage(form, [form, form + "?return=" + target, "https://elsewhere.test" + target, target + "/edit", target + "?said=saved#details"]);
  expect(await clickForId(page, kind, page.locator())).toBe(expected);
  expect(page.url()).toBe("http://127.0.0.1:49270" + target + "?said=saved#details");
});

it("Send back waits for a different version of this task", async () => {
  const page = navigatingPage("/t/root?version=first", ["/t/root?version=first#changes", "/t/other?version=wrong", "/t/root", "/t/root?version=second"]);
  expect(await sendBackRevision(page, "first", {})).toBe("second");
});
