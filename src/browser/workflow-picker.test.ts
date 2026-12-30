// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserActionCard } from "../browser-workspace.js";
import type { WorkflowReview } from "../workflow-start.js";
import { ActionCards } from "./chat-cards.js";
import { FormToken } from "./ui/index.js";
import WorkflowPicker from "./workflow-picker.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const always = "Written by the Lead. It may include text from outside Toolroll.";
const issue = "From “Issue #7 on acme/shop” (read from GitHub) · github.com/acme/shop/issues/7.";
let host: HTMLDivElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const drawing = JSON.stringify({ preset: "bug-fix", caps: { steps: 4, parallel: 1, items: 1, rounds: 1, runs: 2, spendMicrousd: 4_000_000, minutes: 30 },
  steps: [{ id: "fix", title: "Repair the total", kind: "task", agent: "claude", model: "Sonnet", prompt: "Fix the rounding." }] });
const card = { outside: [always, issue], kind: "draft", preset: "bug-fix", planning: "dynamic", communication: "isolated", planningBy: "person", communicationBy: "lead",
  signals: ["list"], alternatives: [{ planning: "preset", communication: "crew", estimateMicrousd: null }], reason: "Totals are rounded in one place.",
  costRange: { minMicrousd: 0, maxMicrousd: 4_000_000 },
  steps: [{ id: "fix", title: "Repair the total", kind: "task" }, { id: "accept", title: "Accept result", kind: "approval" }] } as unknown as NonNullable<WorkflowReview["workflowDraft"]>;
/** The server's own pages (previewWorkflow): the way to the next page is on each but the last, which alone can be approved. */
function pages(count: number, change: (page: WorkflowReview, index: number) => WorkflowReview = page => page): WorkflowReview[] {
  const size = Math.ceil(drawing.length / count);
  return Array.from({ length: count }, (_, i) => change({ title: "Fix totals", project: "shop", button: "Approve", digest: "d1", stamp: "s1", rows: [],
    lines: [`Term ${i + 1} of ${count}`], source: drawing.slice(i * size, (i + 1) * size), ...(i === 0 && { workflowDraft: card }),
    ...(i + 1 < count ? { next: { page: i + 1, key: "key-" + (i + 1) }, nonce: "" } : { nonce: "sign-me" }) }, i));
}
async function open(all: WorkflowReview[], hold?: Promise<void>) {
  const sent: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const body = init.body as URLSearchParams;
    sent.push(body);
    if (body.get("step") === "confirm") return Response.json({ said: "Workflow started." });
    const cursor = JSON.parse(body.get("workflow")!).cursor as { page: number; key: string } | undefined;
    if (cursor && hold) await hold;
    if (cursor && all[cursor.page - 1]?.next?.key !== cursor.key) return Response.json({ said: "Review it again." }, { status: 409 });
    return Response.json(all[cursor?.page ?? 0]);
  });
  await act(async () => root.render(createElement(FormToken.Provider, { value: "csrf" }, createElement(WorkflowPicker, { proposal: 7 }))));
  return sent;
}
/** Lets React draw until the page shows what is checked. */
const shows = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); });
const button = (name: string) => [...host.querySelectorAll("button")].find(one => one.getAttribute("aria-label") === name);

test("a long draft is read to its end, and only then can it be approved", async () => {
  const later = Promise.withResolvers<void>();
  const sent = await open(pages(4), later.promise);
  await shows(() => expect(sent).toHaveLength(2));
  expect(button("Approve")).toBeUndefined();
  expect(host.textContent).not.toContain("Term 1 of 4");
  later.resolve();
  await shows(() => expect(button("Approve")).toBeDefined());
  for (let i = 1; i <= 4; i++) expect(host.textContent).toContain(`Term ${i} of 4`);
  expect(host.textContent).not.toContain("Demo only");
  // Everything signed is in view. Only what the draft was based on is behind a fold.
  for (const fold of host.querySelectorAll("details")) expect(fold.textContent).not.toContain("Term ");
  expect(button("Approve")?.disabled).toBe(false);
  await act(async () => button("Approve")!.click());
  await shows(() => expect(host.textContent).toContain("Workflow started."));
  expect(sent.at(-1)!.get("nonce")).toBe("sign-me");
  expect(sent.at(-1)!.get("workflow")).toBe(JSON.stringify({ proposal: 7 }));
});

test.each<[string, (page: WorkflowReview, index: number) => WorkflowReview]>([
  ["another draft's page", (page, i) => i === 2 ? { ...page, digest: "d2" } : page],
  ["a newer version", (page, i) => i === 2 ? { ...page, stamp: "s2" } : page],
  ["a page out of order", (page, i) => i === 1 ? { ...page, next: { page: 1, key: "key-1" } } : page],
  ["a page before the end that could be approved", (page, i) => i === 1 ? { ...page, nonce: "early" } : page],
])("%s never reaches Approve", async (_, change) => {
  await open(pages(4, change));
  await shows(() => expect(button("Review again")).toBeDefined());
  expect(button("Approve")).toBeUndefined();
  expect(host.textContent).not.toContain("Term ");
});

test("a draft reads in the same order as on the iPhone, with who wrote it in view", async () => {
  await open(pages(1));
  await shows(() => expect(button("Approve")).toBeDefined());
  const text = host.textContent!;
  const order = ["Fix totals", "Separate work · Drafted workflow, your choice", "Repair the total", "Claude · Sonnet", "Accept result", "You decide", "Cost unknown", "Stops at $4.00",
    "Totals are rounded in one place.", always, issue, "Exact steps and limits", "Term 1 of 1"].map(words => text.indexOf(words));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  for (const fold of host.querySelectorAll("details")) for (const line of [always, issue]) expect(fold.textContent).not.toContain(line);
});

test.each(["row", "card"] as const)("the %s in the chat says who wrote the draft before it is opened", async look => {
  const draft: BrowserActionCard = { id: 7, kind: "action", workflow: true, label: "Fix totals", state: "pending", said: null, note: null, links: [], dismissable: true,
    body: [{ kind: "p", parts: [always] }, { kind: "p", parts: [issue] }], primary: { kind: "link", label: "Review workflow", href: "/chat/proposal/7/review" } };
  vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
  // A team's card has no drawer, and one that waits for the reply has no button yet.
  for (const one of [draft, { ...draft, workflow: undefined }, { ...draft, primary: null, dismissable: false }]) for (const readOnly of [false, true]) {
    await act(async () => root.render(createElement(ActionCards, { cards: [one as BrowserActionCard], csrf: "csrf", onChanged: () => {}, look, readOnly })));
    for (const line of [always, issue]) {
      const shown = [...host.querySelectorAll("p")].find(p => p.textContent === line);
      expect(shown, `${line} ${readOnly}`).toBeDefined();
      expect(shown!.closest("details, button")).toBeNull();
    }
  }
});
