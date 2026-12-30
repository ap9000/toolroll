// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserActionCard } from "../browser-workspace.js";
import { LeadAnswerCard } from "./lead-answer-card.js";
import { SEND_BACK_NOTE } from "./send-back-note.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); sessionStorage.clear(); vi.unstubAllGlobals(); });

type Sent = NonNullable<BrowserActionCard["sent"]>;
const answer = (more: Partial<NonNullable<Sent["answer"]>> = {}, sent: Partial<Sent> = {}): Sent => ({ act: "told", name: "Codex", provider: "codex", task: "ios", text: "The shared parser.", status: "Read", by: "Lead", ...sent,
  answer: { asked: "Which parser should I use?", from: "The approved plan", ...more } });
const show = (sent: Sent, onChanged = () => {}, readOnly = false) => act(async () => root.render(createElement(LeadAnswerCard, { id: 12, sent, csrf: "token", onChanged, readOnly })));
const button = (label: string) => [...host.querySelectorAll("button")].find(one => one.textContent === label);
const write = (words: string) => act(async () => {
  const box = host.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, words);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});

test("it says who answered, the question, the answer and its source, and Change sends the person's words once", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ sent: true }); });
  let now = answer({ change: true });
  await show(now, () => { now = answer({ was: "The shared parser." }, { text: "The old one." }); });
  expect(host.querySelector("strong")!.textContent).toBe("Answered by the Lead");
  expect(host.textContent).toContain("Codex asked: Which parser should I use?The shared parser.");
  expect(host.textContent).toContain("The approved plan");
  expect(host.querySelector(".is-alert")).toBeNull();
  await act(async () => button("Change")!.click());
  expect((button("Send to Codex") as HTMLButtonElement).disabled).toBe(true);
  await write("The old one.");
  await act(async () => button("Send to Codex")!.click());
  expect(sent).toMatchObject([{ method: "crew.answer.change", params: { card: 12, answer: "The old one." } }]);
  await show(now);
  expect(host.querySelector("strong")!.textContent).toBe("Answer changed");
  expect(host.querySelector("textarea")).toBeNull();
});

test("a refusal keeps the person's words and says why", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ said: "That answer was changed already." }, { status: 403 }));
  await show(answer({ change: true }));
  await act(async () => button("Change")!.click());
  await write("The old one.");
  await act(async () => button("Send to Codex")!.click());
  expect([host.querySelector("[role=alert]")!.textContent, host.querySelector("textarea")!.value]).toEqual(["That answer was changed already.", "The old one."]);
});

test("a changed answer shows the one it replaced; a viewer and history get no button", async () => {
  await show(answer({ was: "The shared parser." }, { text: "The old one." }));
  expect([host.querySelector("strong")!.textContent, host.querySelector("s")!.textContent, button("Change")]).toEqual(["Answer changed", "The shared parser.", undefined]);
  await show(answer({ change: true }), () => {}, true);
  expect(button("Change")).toBeUndefined();
});

test("when the agent had finished, Send back opens the result's form with the answer waiting for it", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });
  const note = 'New answer to your question "parser": The old one.';
  await show(answer({ was: "The shared parser.", sendBack: note }, { text: "The old one.", status: "Not sent" }));
  expect(host.textContent).toContain("Codex had finished already. Send the result back with this answer.");
  await act(async () => button("Send back")!.click());
  expect([sessionStorage.getItem(SEND_BACK_NOTE + "ios"), assign.mock.calls]).toEqual([note, [["/t/ios?tab=result#request-changes"]]]);
});
