import { expect, it } from "vitest";
import { gotoSettled } from "../scripts/e2e-kit.mjs";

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
