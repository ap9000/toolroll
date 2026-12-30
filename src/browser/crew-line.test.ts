// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserActionCard } from "../browser-workspace.js";
import { ActionCards } from "./chat-cards.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const line = (crew: NonNullable<BrowserActionCard["crew"]>, said: string, href?: string): BrowserActionCard => ({ id: 9, kind: "action", label: "Crew chat", state: "confirmed", body: [], said,
  links: href ? [{ label: "Open the task", href }] : [], primary: null, dismissable: false, note: null, crew });
const show = (cards: BrowserActionCard[], onChanged = () => {}, readOnly = false) =>
  act(async () => root.render(createElement(ActionCards, { cards, csrf: "token", onChanged, look: "row", readOnly })));

test("the Lead's own change is one line, and one click turns crew chat off", async () => {
  const sent: { url: string; body: unknown; csrf: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)), csrf: new Headers(init.headers).get("x-csrf-token") });
    return Response.json({ board: 7, enabled: false });
  });
  let now = line({ board: 7, on: true }, "Turned on crew chat for 3 agents.");
  await show([now], () => { now = line({ board: 7, on: false }, "Turned off crew chat."); });
  expect(host.textContent).toBe("Turned on crew chat for 3 agents.Turn off");
  await act(async () => host.querySelector("button")!.click());
  expect(sent).toEqual([{ url: "/engine/chat/crew", csrf: "token", body: { csrf: "token", method: "crew.board.configure", params: { board: 7, enabled: false, idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) } } }]);
  await show([now]);
  expect(host.textContent).toContain("Turned off crew chat.");
});

test("a refusal is said beside the line, a stopped agent opens where it can start again, and history has no button", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ said: "Set a password to do this." }, { status: 403 }));
  await show([line({ board: 7, on: true }, "Turned on crew chat for 3 agents.")]);
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Set a password to do this.");
  await show([line({ board: 7, task: "ios", stopped: true }, "Stopped Codex.", "/t/ios")]);
  expect([host.querySelector("a")!.textContent, host.querySelector("a")!.getAttribute("href"), host.querySelector("button")]).toEqual(["Start again", "/t/ios", null]);
  await show([line({ board: 7, on: true }, "Turned on crew chat for 3 agents.")], () => {}, true);
  expect(host.textContent).toBe("Turned on crew chat for 3 agents.");
});

const told = (id: number, sent: Partial<NonNullable<BrowserActionCard["sent"]>>): BrowserActionCard => ({ ...line({ board: 7, task: "ios" }, "Redirected Codex.", "/t/ios"), id,
  sent: { act: "told", name: "Codex", provider: "codex", task: "ios", text: "Keep the row heights by message ID.", status: "Read", by: "Lead", ...sent } });

test("what the Lead told an agent opens to its details, and only an unread one offers Send again", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ sent: true }); });
  await show([told(11, {}), told(12, { act: "asked", status: "Not read", alert: true, again: true }), told(13, { act: "stopped", text: "", status: "Stopped" }), told(14, { act: "new", text: "Speed up the list", status: "Waiting" })]);
  await vi.waitFor(() => expect(host.querySelectorAll("[data-view=lead-sent]")).toHaveLength(3));
  const cards = () => [...host.querySelectorAll("[data-view=lead-sent]")];
  expect(cards().map(card => card.querySelector("strong")!.textContent)).toEqual(["Told Codex", "Asked Codex", "Stopped Codex"]);
  expect(cards().map(card => card.querySelectorAll(".so-sent-acts > *").length)).toEqual([0, 2, 0]);
  await act(async () => cards()[0]!.querySelector("button")!.click());
  expect(cards()[0]!.textContent).toContain("Sent byLead");
  expect(cards()[0]!.querySelector("a")!.textContent).toContain("Open Codex");
  await act(async () => cards()[1]!.querySelector<HTMLButtonElement>(".so-sent-acts button")!.click());
  expect(sent).toMatchObject([{ method: "crew.note.again", params: { card: 12 } }]);
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "1 more")!.click());
  expect(cards().at(-1)!.querySelector("strong")!.textContent).toBe("New task for Codex");
});
