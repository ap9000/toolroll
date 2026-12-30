// @vitest-environment happy-dom
/** Settings, Standing directions: a direction is turned on, kept or rewritten as the person read it. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type BrowserStandingDirection, StandingDirectionsSection } from "./views/standing-directions-section.js";

const AT = "2026-10-24T12:00:00.000Z", CHANGED = "This direction changed. Read it again before you turn it on.", CHECK = "Check that it\u2019s yours.";
let root: Root, host: HTMLElement, sent: Record<string, unknown>[], answer: { status: number; body: unknown };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); sent = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body) as Record<string, unknown>); return new Response(JSON.stringify(answer.body), { status: answer.status }); });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const one = (fields: Partial<BrowserStandingDirection>): BrowserStandingDirection => ({ id: "dir_1", scope: "global", text: "Use tabs.", enabled: true, source: "user", digest: "first", createdAt: AT, updatedAt: AT, ...fields });
const show = (...directions: BrowserStandingDirection[]) => act(() => { root = createRoot(host); root.render(createElement(StandingDirectionsSection, { initialDirections: directions })); });
const row = (id = "dir_1") => host.querySelector<HTMLElement>(`[data-direction-id="${id}"]`)!;
const press = (label: string, id?: string) => act(async () => { [...row(id).querySelectorAll("button")].find(button => button.textContent === label)!.click(); });
const type = (words: string) => act(async () => {
  const box = row().querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, words);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});

test("one saved before its writer was kept asks whose it is, until the person keeps it", async () => {
  show(one({}));
  expect(row().textContent).toContain(CHECK);
  answer = { status: 200, body: { direction: one({ by: "person" }) } };
  await press("Keep");
  expect(sent).toEqual([{ keep: true, saw: "first" }]);
  expect(row().textContent).not.toContain(CHECK);
  expect(row().textContent).toContain("Saved by you");
});

test("one that changed since it was shown stays off, and shows its words now", async () => {
  show(one({ enabled: false, by: "program" }));
  answer = { status: 409, body: { error: CHANGED, direction: one({ enabled: false, by: "program", text: "Use spaces.", digest: "second" }) } };
  await press("Turn on");
  expect(sent).toEqual([{ enabled: true, saw: "first" }]);
  expect(host.textContent).toContain(CHANGED);
  expect(row().textContent).toContain("Use spaces.");
  await press("Turn on");
  expect(sent[1]).toEqual({ enabled: true, saw: "second" });
});

test("an edit is about the words it was opened on, and what was typed stays when they changed", async () => {
  show(one({}), one({ id: "dir_2", text: "Use CI.", by: "person" }));
  await press("Edit");
  await type("Use two spaces.");
  // Another change on the page, and new words arriving for this one, leave the edit as it was opened.
  answer = { status: 200, body: { direction: one({ enabled: false, text: "Use spaces.", digest: "second" }) } };
  await press("Turn off");
  expect(row().querySelector("textarea")!.value).toBe("Use two spaces.");
  answer = { status: 409, body: { error: "This direction changed. Read it again before you save yours.", direction: one({ text: "Use spaces.", digest: "second" }) } };
  await press("Save");
  expect(sent[1]).toEqual({ text: "Use two spaces.", keep: true, saw: "first" });
  expect(row().querySelector("textarea")!.value).toBe("Use two spaces.");
  expect(row().textContent).toContain("Use spaces.");
  answer = { status: 200, body: { direction: one({ text: "Use two spaces.", by: "person" }) } };
  await press("Save");
  expect(sent[2]).toMatchObject({ saw: "second" });
  expect(row().querySelector("textarea")).toBeNull();
});
