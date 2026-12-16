// @vitest-environment happy-dom
/** The task page's approval follows the real rules (DESIGN.md "Approval", views/task-view.tsx): a password
 * popover only when one is needed; one click with Passwordless on or a password remembered here; nothing to press when a
 * rule approves automatically; and the box keeps the terms it first showed. And the page never stacks folds: one More
 * on the status box, and a fold inside a fold opens with it. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AssignmentCard } from "../assignment-presentation.js";
import type { BrowserTaskThreadItem, BrowserTaskView } from "../browser-workspace.js";
import { TaskView } from "./views/task-view.js";
import { FormToken } from "./ui/post-form.js";
import { taskRoad } from "../first-run.js";
import { stepRowsOf } from "../workspace-projection.js";

const cardOf = (headline: "Needs you" | "Building", action: AssignmentCard["action"] = { label: "Open result", href: "/review?result=t-1", openResult: false }): AssignmentCard => ({
  token: "assignment", tone: headline === "Needs you" ? "attention" : "live", label: headline,
  status: { headline, tone: headline === "Needs you" ? "attention" : "live", sentence: "The plan changed after build #12.", details: [], primaryAction: null, why: ["Checks: exit 1"] },
  action, reasons: [], diagnostics: [], notices: { summary: "Saved output is partial", lines: ["The check log was shortened when stored."] }, attempts: [], lead: null,
});
const viewOf = (card: AssignmentCard, extra: Partial<BrowserTaskView> = {}): BrowserTaskView => ({
  kind: "task", id: "t-1", title: "Release check", project: null, scout: false, tabs: [], version: null,
  status: card, approval: null, lead: [], facts: [], sections: [], manage: [], cancel: null, thread: [], ...extra,
});

let root: Root | null = null, host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  submitted = [];
  vi.spyOn(HTMLFormElement.prototype, "requestSubmit").mockImplementation(function (this: HTMLFormElement) {
    submitted.push({ action: this.getAttribute("action") ?? "", token: this.querySelector<HTMLInputElement>('input[name="token"]')?.value ?? null });
  });
  Element.prototype.scrollIntoView = vi.fn();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { if (root !== null) await act(async () => root!.unmount()); root = null; document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
/** `key`: a new server render of the page (its native regions install once; a new render mounts them afresh). */
const show = (view: BrowserTaskView, key = "page") => act(() => root!.render(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskView, { key, view, details: false, csrf: "csrf" }))));

type Approve = NonNullable<BrowserTaskView["approve"]>;
const sheetOf = (lead: string, digest = "d1"): import("../browser-workspace.js").BrowserPlanSheet => ({
  digest, deliverable: "branch", lead, approachRest: "", coordinator: null, reportNote: false,
  originNote: null, revisionLead: null, revising: false, unparsedDocument: null, goalShown: null, briefShown: null,
  revisionCard: null, release: null, steps: [], doneWhen: { criteria: [], extraProof: [] },
  before: { amendment: null, summaryWarnings: [], revisionNotes: [], revisionChanges: [], warnings: [], riskyRows: [], risks: [], dependencies: [], contractNote: null },
  mayDo: { decisions: [], whyModel: null, usualSummary: "", usual: [], versionShort: digest.slice(0, 8), record: null },
});
const editorOf = (open = false): import("../browser-workspace.js").BrowserPlanEditor => ({
  action: "/t/t-1/scope", open, problem: null, sawDigest: "d1", goalBrief: null, permissionMode: "ask",
  qualityMode: "default", budgetMicrousd: "none", goal: "Goal", touches: "", not: "",
  requirements: [], added: "", addedHow: "manual-review", stepsHref: null,
});
const approveOf = (facts: Approve["facts"], digest = "d1", rememberedUntil: string | null = null): Approve => ({
  action: "/t/t-1/approve", fields: { nonce: "n1", digest }, label: "Approve and start", heading: "Plan ready",
  text: "Approving signs plan version d1 and starts the build.", kind: "standard", facts, rememberedUntil,
  sheet: sheetOf("Goal", digest), editor: null });
/** The submits a press asked for, and the password each carried (the native form posts; nothing is sent here). */
let submitted: { action: string; token: string | null }[] = [];
const pressApprove = () => act(() => [...host.querySelectorAll<HTMLButtonElement>("[data-task-approval] .k-slot-acts button")].find(one => one.textContent === "Approve and start")!.click());
const popover = () => document.querySelector<HTMLElement>(".k-pop");

test("a password is needed: Approve opens a password popover, and only its submit sends the form, with the password", () => {
  show(viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: false, remembered: false }) }));
  expect(host.textContent).toContain("Asks for your password.");
  pressApprove();
  expect(submitted).toEqual([]);
  const field = popover()!.querySelector<HTMLInputElement>('input[name="token"]')!;
  expect(field.type).toBe("password");
  field.value = "s3cret";
  act(() => popover()!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(submitted).toEqual([{ action: "/t/t-1/approve", token: "s3cret" }]);
});

const NONCE = "cd".repeat(16);
/** The nonce the press's own read mints: never the one the page was rendered with. */
const FRESH = "ef".repeat(16);
const D1 = "1".repeat(32), D2 = "2".repeat(32);
const inPlaceAnswer = (outcome: string, words: string, status = 200) => new Response(JSON.stringify({ outcome, words }), { status, headers: { "content-type": "application/json" } });
/** The task page read as data, as the press's minting read gets it: `approve` (null: none any more). */
const taskRead = (approve: Partial<Approve> | null) => new Response(JSON.stringify({
  version: 1, path: "/t/t-1", title: "t-1", user: "alex", csrf: "csrf", sensitive: false, refreshUrl: "/t/t-1", crewTruncated: false,
  catchUp: null, controls: null, notices: [], navigation: [], projects: [], crew: [], focus: null, result: null, receipt: null, conversation: null,
  view: { kind: "task", id: "t-1", approve: approve === null ? null : { ...approveOf({ passwordless: true, remembered: false }, D1), fields: { nonce: FRESH, digest: D1 }, ...approve } },
}), { status: 200, headers: { "content-type": "application/json" } });
type Call = { url: string; method: string; headers: Record<string, string>; body: string };
/** One click posts in place (live-pages-and-home.md B2.4) after reading the task again: every request the page's fetch
 * sent, the read answering `read()` and the post `answer()`. */
const stubPosts = (answer: () => Response | Promise<Response>, read: () => Response | Promise<Response> = () => taskRead({})) => {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>) }, body: init.body === undefined ? "" : String(init.body) };
    calls.push(call);
    return call.method === "POST" ? answer() : read();
  }));
  return calls;
};
const postsOf = (calls: Call[]) => calls.filter(one => one.method === "POST");
const settled = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
const oneClick = (over: Partial<Approve> = {}): Approve => ({ ...approveOf({ passwordless: true, remembered: false }, D1), fields: { nonce: NONCE, digest: D1 }, ...over });

test("Passwordless on, or a password remembered here: one click, no popover; the press reads the task again and posts the nonce that read minted, never a password", async () => {
  for (const facts of [{ passwordless: true, remembered: false }, { passwordless: false, remembered: true }]) {
    submitted = [];
    const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."), () => taskRead({ facts }));
    show(viewOf(cardOf("Needs you", null), { approve: { ...approveOf(facts, D1, facts.remembered ? "2026-11-02T10:47:00.000Z" : null), fields: { nonce: NONCE, digest: D1 } } }), JSON.stringify(facts));
    expect(host.textContent).toContain("No password needed");
    pressApprove();
    await settled(); await settled();
    expect(popover()).toBeNull();
    // Criteria 2 and 3: first a minting read of this task as data (no read-ahead header), then one in-place post.
    expect(submitted).toEqual([]);
    expect(calls.map(one => `${one.method} ${one.url}`)).toEqual(["GET /t/t-1?format=workspace", "POST /t/t-1/approve"]);
    expect(calls[0]!.headers["x-toolroll-read"]).toBeUndefined();
    const post = postsOf(calls)[0]!;
    expect(post.headers["x-toolroll-act"]).toBe("in-place");
    // The fresh nonce, for exactly the digest shown: not the one the page was rendered with.
    expect([...new URLSearchParams(post.body)]).toEqual([["csrf", "csrf"], ["nonce", FRESH], ["digest", D1], ["return", "next"]]);
    expect(host.querySelector("[data-task-approval]")?.textContent).toContain("Approved.");
  }
});

test("one click in place: what the press read again moved (the plan, the rebuild, or a password now asked) posts nothing and says so", async () => {
  const moved: Partial<Approve>[] = [
    { fields: { nonce: FRESH, digest: D2 } },
    { fields: { nonce: FRESH, digest: D1, rebuild: "12" } },
    { facts: { passwordless: false, remembered: false } },
  ];
  for (const [index, over] of moved.entries()) {
    const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."), () => taskRead(over));
    show(viewOf(cardOf("Needs you", null), { approve: oneClick() }), `moved-${index}`);
    pressApprove();
    await settled(); await settled();
    expect(postsOf(calls), JSON.stringify(over)).toEqual([]);
    const box = host.querySelector("[data-task-approval]")!;
    expect(box.textContent).toContain("The plan changed since this page loaded. Nothing was approved");
    expect([...box.querySelectorAll("button")].map(one => one.textContent)).toEqual(["Reload"]);
  }
});

test("one click in place: a refusal says the server's words and that nothing changed, and offers Reload, never the spent form", async () => {
  stubPosts(() => inPlaceAnswer("refused", "that approval form is stale — read it again", 409));
  show(viewOf(cardOf("Needs you", null), { approve: oneClick() }));
  pressApprove();
  await settled(); await settled();
  const box = host.querySelector("[data-task-approval]")!;
  expect(box.textContent).toContain("That approval form is stale — read it again. Nothing changed.");
  expect([...box.querySelectorAll("button")].map(one => one.textContent)).toEqual(["Reload"]);
});

test("one click in place: an answer that is not the route's own loads the task page as a document", async () => {
  const assign = vi.fn();
  vi.spyOn(window.location, "assign").mockImplementation(assign);
  stubPosts(() => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } }));
  show(viewOf(cardOf("Needs you", null), { approve: oneClick() }));
  pressApprove();
  await settled(); await settled();
  expect(assign).toHaveBeenCalledWith("/t/t-1");
});

test("one click in place: the person moves to another page while the answer is on its way: nothing of this task is drawn, read again or followed there", async () => {
  const assign = vi.fn(), reload = vi.fn();
  vi.spyOn(window.location, "assign").mockImplementation(assign);
  vi.spyOn(window.location, "reload").mockImplementation(reload);
  let release: (response: Response) => void = () => {};
  const calls = stubPosts(() => new Promise<Response>(done => { release = done; }));
  show(viewOf(cardOf("Needs you", null), { approve: oneClick() }));
  pressApprove();
  await settled(); await settled();
  expect(postsOf(calls)).toHaveLength(1);
  // An in-place change to another page (app.tsx remounts the page): this box is gone.
  show(viewOf(cardOf("Building", null), { id: "t-9", title: "Another task" }), "another-page");
  for (const answer of [new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } })]) {
    await act(async () => { release(answer); await new Promise(done => setTimeout(done, 0)); });
  }
  expect(assign).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  expect(calls.filter(one => one.method === "GET")).toHaveLength(1);
  expect(host.textContent).not.toContain("Approved");
  expect(host.textContent).toContain("Another task");
});

test("one click whose read again holds no minted nonce posts nothing", async () => {
  const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."), () => taskRead({ fields: { nonce: "unminted", digest: D1 } }));
  show(viewOf(cardOf("Needs you", null), { approve: oneClick() }));
  pressApprove();
  await settled(); await settled();
  expect(postsOf(calls)).toEqual([]);
  expect(submitted).toEqual([]);
  expect(host.querySelector("[data-task-approval]")?.textContent).not.toContain("Approved.");
});

test("a password is asked: the press never reads or posts in place, only the native form on the page sends it (criterion 6)", () => {
  const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."));
  show(viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: false, remembered: false }) }));
  pressApprove();
  expect(calls).toEqual([]);
  expect(popover()!.querySelector<HTMLInputElement>('input[name="token"]')!.type).toBe("password");
});

test("a rule approves automatically: nothing to press", () => {
  show(viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: false, remembered: false, automatic: true }) }));
  expect([...host.querySelectorAll("[data-task-approval] button")].some(one => one.textContent === "Approve and start")).toBe(false);
  expect(host.textContent).toContain("Approved automatically by your rule.");
});

test("the box keeps the terms it first showed: newer terms ask for a reload, never a yes", () => {
  show(viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: true, remembered: false }, "d1") }));
  show(viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: true, remembered: false }, "d2") }));
  expect(host.querySelector<HTMLInputElement>('[data-task-approval] input[name="digest"]')!.value).toBe("d1");
  expect(host.textContent).toContain("The plan changed since this page loaded.");
  expect([...host.querySelectorAll("[data-task-approval] button")].map(one => one.textContent)).toEqual(["Reload"]);
});

test("while the plan is being edited nothing approves: no Approve, no dock, until Save or Cancel", () => {
  const approve = { ...approveOf({ passwordless: true, remembered: false }), editor: editorOf() };
  show(viewOf(cardOf("Needs you", null), { approve }));
  const approves = () => [...document.querySelectorAll("button")].filter(one => one.textContent === "Approve and start");
  expect(approves().length).toBeGreaterThan(0);
  const editor = host.querySelector<HTMLDetailsElement>("#plan-editor")!;
  act(() => { editor.open = true; editor.dispatchEvent(new Event("toggle")); });
  expect(approves()).toHaveLength(0);
  expect(host.textContent).toContain("You have unsaved changes to the plan.");
  expect(submitted).toEqual([]);
  act(() => { editor.open = false; editor.dispatchEvent(new Event("toggle")); });
  expect(approves().length).toBeGreaterThan(0);
});

test("Check again asks Toolroll to look once more: one button, no password, nothing to vouch for", () => {
  const view = viewOf(cardOf("Needs you", { label: "Check again", href: "#recheck-stopped", openResult: false }), { recheckStopped: { action: "/t/t-1/recheck-stopped", run: 12 } });
  show(view);
  const form = host.querySelector<HTMLFormElement>("#recheck-stopped")!;
  expect(form.getAttribute("action")).toBe("/t/t-1/recheck-stopped");
  expect(form.querySelector<HTMLInputElement>('input[name="run"]')?.value).toBe("12");
  expect(form.querySelector('input[type="password"], input[name="token"], input[type="checkbox"]')).toBeNull();
  expect(form.querySelector("button")?.textContent).toBe("Check again");
  expect(host.textContent).not.toMatch(/Confirm it stopped/);
});

test("the status card has one fold: the notices' lines sit under More with the reasons", () => {
  show(viewOf(cardOf("Needs you")));
  const folds = host.querySelectorAll("[data-task-status] details");
  expect(folds).toHaveLength(1);
  expect(folds[0]!.textContent).toContain("More");
  expect(folds[0]!.textContent).toContain("Checks: exit 1");
  expect(folds[0]!.textContent).toContain("The check log was shortened when stored.");
  expect(host.textContent).not.toContain("Saved output is partial");
});

test("a fold inside a thread entry's More opens with it: one tap shows it all", () => {
  const receipt: import("../browser-workspace.js").BrowserCompletionReceipt = {
    runId: 5, attributes: {}, heading: "Built", headline: false, statusToken: "built", statusTone: "info", statusLabel: "Ready", statusDetail: "",
    report: null, screenshots: [], totalScreenshots: 0, unavailableScreenshots: 0, summary: "Done.", fullSummary: null,
    primaryHref: "/r/5", primaryLabel: "Open result", publicationFailedNote: false, caveats: [],
    coverage: { lines: ["Confirmed 1 of 1."], secondary: true },
    publicationState: "none", publicationWords: "", inReview: false, criteriaWords: "1/1", criteriaSub: "approved-plan",
    diffWords: "1 file", diffSub: "head abcdef0", secondaryLink: { href: "/r/5", label: "Record" }, reviewHref: "/t/t-1?tab=result",
  };
  const entry: BrowserTaskThreadItem = { key: "result", at: "2026-10-20T15:20:00.000Z", kind: "result", who: "agent", author: "builder", title: "Result ready", text: null,
    link: null, more: { summary: "More", receipt } };
  show(viewOf(cardOf("Building"), { thread: [entry] }));
  const outer = host.querySelector<HTMLDetailsElement>("[data-thread-entry] details:not([data-semantic-coverage])")!;
  const inner = host.querySelector<HTMLDetailsElement>("[data-semantic-coverage]")!;
  expect(inner.open).toBe(false);
  act(() => { outer.open = true; outer.dispatchEvent(new Event("toggle")); });
  expect(inner.open).toBe(true);
});

/** The view as the server sends it while the plan waits on this person: its road and step rows. */
const waiting = (approve: Approve): BrowserTaskView => {
  const view = viewOf(cardOf("Needs you", null), { approve, journey: taskRoad({ stage: "needs-you", need: "approval" }, false, false, {}) });
  return { ...view, steps: stepRowsOf(view) };
};

test("in the step rows the approval is the open Approval row: one outline, one chip, the heading, the plan it signs, then the acts", () => {
  show({ ...waiting({ ...approveOf({ passwordless: true, remembered: false }), editor: editorOf(), heading: "Plan ready", text: "Approving starts the build." }),
    cancel: { open: false, action: "/t/t-1/cancel", fields: {}, hasCoordinator: false, draft: null } });
  const row = host.querySelector<HTMLElement>('[data-step-row="approve"]')!;
  expect(row.classList.contains("needs")).toBe(true);
  expect(row.getAttribute("aria-current")).toBe("step");
  // Never a toggle while it waits: its head is no button, its body is open.
  expect(row.querySelector("button.k-steprow-head")).toBeNull();
  const body = row.querySelector<HTMLElement>(".k-steprow-body")!;
  expect(body.hidden).toBe(false);
  // The terms diet: the heading and its one line, then the plan it signs, then the acts — after the evidence, in the
  // document too — with the password note under them.
  const box = body.querySelector("[data-task-approval]")!;
  const heading = box.querySelector(".k-slot-status h2")!;
  const plan = box.querySelector("[data-plan-sheet]")!;
  const approveButton = [...box.querySelectorAll<HTMLButtonElement>(".k-slot-acts button")].find(one => one.textContent === "Approve and start")!;
  const terms = box.querySelector(".k-slot-terms")!;
  expect(heading.textContent).toBe("Plan ready");
  expect(box.querySelector(".k-slot-text")!.textContent).toBe("Approving starts the build.");
  expect(plan.closest("details, [hidden]")).toBeNull();
  const after = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  expect(after(heading, plan)).toBe(true);
  expect(after(plan, approveButton)).toBe(true);
  expect(after(approveButton, terms)).toBe(true);
  // Reject is a real control (it opens Cancel task, which asks again), never a bare link.
  expect(box.querySelector("[data-approval-reject]")!.tagName).toBe("BUTTON");
  // The editor and its own form stay outside the approval's form: forms never nest.
  expect(box.querySelector("#plan-editor")).toBeNull();
  expect(body.querySelector("#plan-editor")).not.toBeNull();
  // While the approval is open its card holds the plan: no Plan row saying "shown below".
  expect(host.querySelector('[data-step-row="plan"]')).toBeNull();
  // The chip is said once, by the row.
  expect([...host.querySelectorAll(".k-chip.needs")].map(one => one.closest("[data-step-row]")?.getAttribute("data-step-row"))).toEqual(["approve"]);
  expect(host.querySelectorAll("[data-task-approval]")).toHaveLength(1);
});

test("in the step rows a newer approval disables the yes and the sheet stays the one first shown", () => {
  show(waiting({ ...approveOf({ passwordless: true, remembered: false }, "d1"), sheet: sheetOf("First terms", "d1") }));
  show(waiting({ ...approveOf({ passwordless: true, remembered: false }, "d2"), sheet: sheetOf("Newer terms", "d2") }));
  const body = host.querySelector<HTMLElement>('[data-step-row="approve"] .k-steprow-body')!;
  expect(body.querySelector("[data-plan-sheet] .plan-sheet-lead")!.textContent).toBe("First terms");
  expect(body.querySelector<HTMLInputElement>('input[name="digest"]')!.value).toBe("d1");
  expect([...body.querySelectorAll("[data-task-approval] button")].map(one => one.textContent)).toEqual(["Reload"]);
});

test("in the step rows a refused password keeps the terms shown and sends nothing until asked again", () => {
  show(waiting({ ...approveOf({ passwordless: false, remembered: false }, "d1"), sheet: sheetOf("First terms", "d1") }));
  pressApprove();
  // The person closes the popover (a wrong password is refused by the server, which answers the same page): the
  // act is released, nothing went, and the terms on the page are the ones shown.
  act(() => document.querySelector<HTMLButtonElement>('.k-pop [aria-label="Close"], .k-pop button[data-k-close]')?.click());
  expect(submitted).toEqual([]);
  show(waiting({ ...approveOf({ passwordless: false, remembered: false }, "d1"), sheet: sheetOf("Re-rendered terms", "d1") }));
  expect(host.querySelector("[data-plan-sheet] .plan-sheet-lead")!.textContent).toBe("First terms");
  pressApprove();
  expect(popover()).not.toBeNull();
});

test("approved in another window: the Plan row takes the approved plan sheet in a live update; the same body is never swapped", () => {
  const base = waiting({ ...approveOf({ passwordless: true, remembered: false }), editor: editorOf() });
  const before: BrowserTaskView = { ...base, plan: { lead: "Add subtract.", by: null, at: null, planning: false, key: "editor", docEditor: { action: "/t/t-1/plan-edit", sawPlan: "1", document: "Step 1" } } };
  show(before);
  const plan = () => host.querySelector<HTMLElement>('[data-step-row="plan"]')!;
  // While the approval waits its card holds the plan and the editor: no Plan row of its own.
  expect(host.querySelector('[data-step-row="plan"]')).toBeNull();
  // A refresh while it still waits changes nothing in the installed body (a person may be typing in the editor).
  show({ ...before, approve: { ...before.approve!, editor: { ...editorOf(), goal: "Swapped" } } });
  expect(host.querySelector<HTMLTextAreaElement>('textarea[name="goal"]')?.value).not.toBe("Swapped");
  // Somebody approves elsewhere: the live update carries the approved view, and the Plan row now holds the sheet.
  const approved = viewOf(cardOf("Building", null), { journey: taskRoad({ stage: "building" }, true, false, {}),
    approved: { by: "sam", at: "2026-11-10T09:00:00.000Z", automatic: false, rule: null, how: "", version: "v" },
    plan: { lead: "Add subtract.", by: null, at: null, planning: false, key: "sheet:d1", sheet: sheetOf("Goal", "d1"), docEditor: { action: "/t/t-1/plan-edit", sawPlan: "1", document: "Step 1" } } });
  show({ ...approved, steps: stepRowsOf(approved) });
  expect(host.querySelector("[data-task-approval]")).toBeNull();
  expect(plan().querySelector("[data-plan-sheet] .plan-sheet-lead")!.textContent).toBe("Goal");
  expect(plan().querySelectorAll("#plan-edit")).toHaveLength(1);
});

test("a refused approval is said where the form is: above it in the Approval row of a held task, and in the Plan row when nothing can be approved", () => {
  const problem = { key: "problem" as const, text: "You filed this task, and this project needs someone else to approve it." };
  // A held task: the road stops at Plan, the form is in the Approval row, and the refusal reads above the form.
  const held = viewOf(cardOf("Needs you", null), { approve: approveOf({ passwordless: true, remembered: false }), lead: [problem], journey: taskRoad({ stage: "stopped" }, false, false, {}) });
  show({ ...held, steps: stepRowsOf(held) });
  const said = host.querySelectorAll(".so-task-lead--problem");
  expect(said).toHaveLength(1);
  expect(said[0]!.closest("[data-step-row]")!.getAttribute("data-step-row")).toBe("approve");
  expect(said[0]!.textContent).toContain("You filed this task");
  expect(said[0]!.compareDocumentPosition(host.querySelector("[data-task-approval]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Stopped at Plan with no approval to give: the Plan row holds it. It is never dropped.
  const stopped = viewOf(cardOf("Needs you", null), { lead: [problem], journey: taskRoad({ stage: "stopped" }, false, false, {}) });
  show({ ...stopped, steps: stepRowsOf(stopped) }, "stopped");
  const kept = host.querySelectorAll(".so-task-lead--problem");
  expect(kept).toHaveLength(1);
  expect(kept[0]!.closest("[data-step-row]")!.getAttribute("data-step-row")).toBe("plan");
  expect(kept[0]!.closest("[hidden]")).toBeNull();
});

test("the task's attempts stay in the Build row: while a correction is planned (the row opens before the build starts) and while it builds", () => {
  const attempts = [{ taskId: "t-0", label: "Original · Complete", href: "/t/t-1?version=t-0", runId: 4, detail: null }, { taskId: "t-1", label: "Correction 1 · Planning", href: "/t/t-1", runId: null, detail: null }];
  const build = () => host.querySelector<HTMLElement>('[data-step-row="build"]')!;
  // A correction being planned: Build hasn't started, and still opens for the earlier attempt.
  const planning = viewOf({ ...cardOf("Building", null), attempts }, { tab: "attempts", journey: taskRoad({ stage: "planning" }, false, false, {}) });
  show({ ...planning, steps: stepRowsOf(planning) });
  expect(build().querySelector("button.k-steprow-head")!.getAttribute("aria-expanded")).toBe("true");
  expect(build().textContent).toContain("Earlier attempts are here.");
  expect(build().querySelector<HTMLElement>(".k-steprow-body")!.hidden).toBe(false);
  expect(build().querySelectorAll("[data-attempt-timeline] a")).toHaveLength(2);
  // With one attempt and nothing stopped before it, a step not reached has nothing to open.
  const first = viewOf(cardOf("Building", null), { tab: "attempts", journey: taskRoad({ stage: "planning" }, false, false, {}) });
  show({ ...first, steps: stepRowsOf(first) }, "first");
  expect(build().querySelector("button")).toBeNull();
  // The correction building: its history is under the live build.
  const building = viewOf({ ...cardOf("Building", null), attempts }, { journey: taskRoad({ stage: "building" }, true, false, {}) });
  show({ ...building, steps: stepRowsOf(building) }, "building");
  expect(build().getAttribute("aria-current")).toBe("step");
  expect(build().querySelectorAll("[data-attempt-timeline] a")).toHaveLength(2);
  // Builds that stopped before this one count as history too.
  const stopped = viewOf(cardOf("Building", null), { journey: taskRoad({ stage: "building" }, true, false, {}), earlier: { summary: "1 earlier build", attempts: [{ label: "Build #3", href: "/r/3", text: null }] } });
  show({ ...stopped, steps: stepRowsOf(stopped) }, "stopped");
  expect(build().querySelector("[data-earlier-attempts]")!.getAttribute("data-earlier-attempts")).toBe("1");
});

test("an open question leads the page above its steps, and a plan change waiting for its yes sits in the step that waits", () => {
  const questions: import("../browser-workspace.js").BrowserTaskLeadBlock = {
    key: "questions",
    cards: [{
      id: 1, agent: "Claude", askedAt: "2026-11-10T08:00:00.000Z", taskId: "t-1", question: "Which cache?", recap: "Pick one.", project: null, overdue: false, degraded: false, returnTo: null,
      options: [{ id: "a", label: "Redis", consequence: "Shared.", reversible: true, recommended: true }],
    }],
  };
  const pending: import("../browser-workspace.js").BrowserTaskLeadBlock = {
    key: "plan-revisions",
    ledger: {
      taskId: "t-1", canAct: true, currentRevision: 1, currentReason: "Initial plan", currentEvidenceLink: null,
      pending: { id: 2, revision: 2, reason: "Add index", authorityKind: "route-only", changedAuthorityWords: "", evidenceLink: null, document: "Steps", parsed: null, requiresPassword: false },
      history: [{ revision: 1, status: "accepted", author: "alex", createdAt: "2026-11-10T08:00:00.000Z", reason: "Initial plan" }],
    },
  };
  const history: import("../browser-workspace.js").BrowserTaskLeadBlock = {
    key: "plan-revisions",
    ledger: {
      taskId: "t-1", canAct: true, currentRevision: 2, currentReason: "Added index", currentEvidenceLink: null,
      pending: null,
      history: [{ revision: 2, status: "accepted", author: "alex", createdAt: "2026-11-10T09:00:00.000Z", reason: "Added index" }],
    },
  };
  const rowOf = (selector: string) => host.querySelector(selector)!.closest("[data-step-row]")?.getAttribute("data-step-row") ?? null;
  // Building: the build asked, so its question is first on the page, and the plan change is in the open Build row.
  const building = viewOf(cardOf("Building", null), { lead: [questions, pending], journey: taskRoad({ stage: "building" }, true, false, {}) });
  show({ ...building, steps: stepRowsOf(building) });
  expect(rowOf("#task-questions")).toBeNull();
  expect(host.querySelector("#task-questions")!.compareDocumentPosition(host.querySelector("[data-step-row]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(host.querySelector("#task-questions")!.textContent).toContain("Claude needs your answer");
  expect(rowOf("#plan-revisions")).toBe("build");
  for (const id of ["#task-questions", "#plan-revisions"]) expect(host.querySelector(id)!.closest("[hidden]")).toBeNull();
  expect(host.querySelectorAll("#task-questions, #plan-revisions")).toHaveLength(2);
  // Checks running: a change that waits is in the open row, where it is seen; changes already decided are the build's history.
  const checking = viewOf(cardOf("Building", null), { lead: [pending], journey: taskRoad({ stage: "checking" }, true, true, {}) });
  show({ ...checking, steps: stepRowsOf(checking) }, "checking");
  expect(rowOf("#plan-revisions")).toBe("checks");
  expect(host.querySelector("#plan-revisions")!.closest("[hidden]")).toBeNull();
  const decided = viewOf(cardOf("Building", null), { lead: [history], journey: taskRoad({ stage: "checking" }, true, true, {}) });
  show({ ...decided, steps: stepRowsOf(decided) }, "decided");
  expect(rowOf("#plan-revisions")).toBe("build");
  // A task with no road keeps them on the page all the same: never dropped.
  show(viewOf(cardOf("Needs you", null), { lead: [questions, pending] }), "no-road");
  expect(host.querySelectorAll("#task-questions form, #plan-revisions form")).toHaveLength(3);
});

test("an unsaved change in the plan's own text editor takes Approve away, with why, until it is saved or undone", () => {
  const view = waiting({ ...approveOf({ passwordless: true, remembered: false }) });
  show({ ...view, plan: { lead: "Add subtract.", by: null, at: null, planning: false, key: "editor", docEditor: { action: "/t/t-1/plan-edit", sawPlan: "1", document: "Steps as drafted" } } });
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("[data-task-approval] .k-slot-acts button")].map(one => one.textContent);
  expect(buttons()).toContain("Approve and start");
  const text = host.querySelector<HTMLTextAreaElement>('#plan-edit textarea[name="plan-document"]')!;
  act(() => { text.value = "Steps as drafted, and one more"; text.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(buttons()).not.toContain("Approve and start");
  expect(buttons()).toContain("Back to the edit");
  expect(host.querySelector("[data-task-approval] .k-slot-terms")!.textContent).toContain("You have unsaved changes to the plan.");
  // Undone: Approve is back.
  act(() => { text.value = "Steps as drafted"; text.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(buttons()).toContain("Approve and start");
});

/** The web decision card (`/t/<id>?decide=1`) for a one-click plan, on the same approve snapshot as the box. */
const decideView = () => viewOf(cardOf("Needs you", null), { approve: oneClick(), decide: {
  decision: { question: "Approve the listings dedupe?", from: null, summary: ["Dedupe the listings."], planSteps: 3, planFiles: 2,
    agents: { plan: null, build: null, review: null }, estimateMinutes: null, risk: { reach: "low", undo: "low", proof: "low", secrets: "low" },
    unusual: [], recommended: "approve", waiting: { index: 1, total: 2 } },
  approve: oneClick(), cancel: null, planAction: "/t/t-1/plan", next: null } });
const card = () => host.querySelector<HTMLElement>("[data-decision-card]")!;
const typeNote = (words: string) => act(() => {
  const field = card().querySelector<HTMLTextAreaElement>("[data-decide-note]")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, words);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const pressCardApprove = () => act(() => [...card().querySelectorAll<HTMLButtonElement>("button")].find(one => one.textContent === "Approve and build")!.click());

test("decision card: only a queue has a position, and confirmation keeps the task identity", () => {
  const view = decideView();
  const approve = approveOf({ passwordless: false, remembered: false });
  const decision = { ...view.decide!.decision, question: `Build “${view.title}”?`, waiting: { index: 1, total: 1 } };
  show({ ...view, approve, decide: { ...view.decide!, decision, approve } });
  expect(card().querySelector("[data-decide-waiting]")).toBeNull();
  expect(card().querySelector("h2")?.textContent).toBe(approve.heading);
  expect(card().textContent).not.toContain(view.title);
  pressCardApprove();
  expect(popover()?.textContent).toContain(decision.question);
  expect(submitted).toEqual([]);
});

test("decision card, one click: Approve and build sends its note in the one approve post, with the exact digest, and no follow-up", async () => {
  const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."));
  show(decideView());
  const fold = card().querySelector("[data-decide-note]")!.closest("details")!;
  expect(fold?.open).toBe(false);
  act(() => { fold.open = true; });
  typeNote("  Keep the old route working too.  ");
  act(() => { fold.open = false; });
  act(() => { fold.open = true; });
  expect(fold.querySelector("textarea")?.value).toBe("  Keep the old route working too.  ");
  act(() => { fold.open = false; });
  expect(new FormData(card() as HTMLFormElement).get("note")).toBe("  Keep the old route working too.  ");
  pressCardApprove();
  await settled(); await settled();
  expect(calls.map(one => `${one.method} ${one.url}`)).toEqual(["GET /t/t-1?format=workspace", "POST /t/t-1/approve"]);
  expect([...new URLSearchParams(postsOf(calls)[0]!.body)]).toEqual([["csrf", "csrf"], ["nonce", FRESH], ["digest", D1], ["note", "Keep the old route working too."], ["return", "next"]]);
  expect(card().textContent).toContain("Approved.");
  await settled();
  expect(postsOf(calls)).toHaveLength(1);
});

test("decision card, one click: a kept approval leaves one primary, Next decision, to the next plan waiting; it stays through the refresh, and an empty deck offers none", async () => {
  stubPosts(() => inPlaceAnswer("approved", "Approved."));
  const view = decideView();
  const next = { href: "/t/t-2?decide=1", left: 1 };
  show({ ...view, decide: { ...view.decide!, next } });
  // Verify exact digest and nonce bindings are present in the Decision Card form before approval.
  expect(card().querySelector<HTMLInputElement>('input[name="digest"]')?.value).toBe(D1);
  expect(card().querySelector<HTMLInputElement>('input[name="nonce"]')?.value).toBe(view.decide!.approve.fields["nonce"]);
  pressCardApprove();
  await settled(); await settled();
  const link = card().querySelector<HTMLAnchorElement>("[data-decide-next]")!;
  expect(card().querySelector("[data-decide-waiting]")).toBeNull();
  expect(card().querySelector("h2")?.textContent).not.toBe(view.decide!.approve.heading);
  expect(link.textContent).toBe("Next decision");
  expect(link.getAttribute("href")).toBe("/t/t-2?decide=1");
  expect(card().querySelectorAll("button")).toHaveLength(0);
  // The refresh after the yes carries no approval any more: the card and its way on stay.
  show({ ...view, approve: null, decide: null });
  expect(card().querySelector("[data-decide-next]")).not.toBeNull();
  // Nothing else waits: Approved. and no act.
  show(decideView(), "empty");
  pressCardApprove();
  await settled(); await settled();
  expect(card().textContent).toContain("Approved.");
  expect(card().querySelector("[data-decide-next]")).toBeNull();
});

test("decision card, one click: a refused approval keeps the note on the card to change, says why, and approves again", async () => {
  let answer = () => inPlaceAnswer("refused", "Not approved: your note couldn't be saved (that note will not store). Change or remove the note and approve again.", 400);
  const calls = stubPosts(() => answer());
  show(decideView());
  typeNote("Keep the old route.");
  pressCardApprove();
  await settled(); await settled();
  expect(card().textContent).toContain("Not approved: your note couldn't be saved (that note will not store). Change or remove the note and approve again.");
  expect(card().querySelector<HTMLTextAreaElement>("[data-decide-note]")!.value).toBe("Keep the old route.");
  answer = () => inPlaceAnswer("approved", "Approved.");
  typeNote("Keep the old route, please.");
  pressCardApprove();
  await settled(); await settled();
  expect(postsOf(calls).map(one => new URLSearchParams(one.body).get("note"))).toEqual(["Keep the old route.", "Keep the old route, please."]);
  expect(card().textContent).toContain("Approved.");
});

test("decision card: an unsaved plan edit takes Approve and build off the card, with why, and a press that races the edit sends nothing", async () => {
  const calls = stubPosts(() => inPlaceAnswer("approved", "Approved."));
  const view = decideView();
  show({ ...view, plan: { lead: "Add subtract.", by: null, at: null, planning: false, key: "editor", docEditor: { action: "/t/t-1/plan-edit", sawPlan: "1", document: "Steps as drafted" } } });
  const buttons = () => [...card().querySelectorAll<HTMLButtonElement>("button")].map(one => one.textContent);
  expect(buttons()).toContain("Approve and build");
  const text = host.querySelector<HTMLTextAreaElement>('#plan-edit textarea[name="plan-document"]')!;
  act(() => { text.value = "Steps as drafted, and one more"; text.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(buttons()).not.toContain("Approve and build");
  expect(buttons()).toContain("Back to the edit");
  expect(card().textContent).toContain("You have unsaved changes to the plan.");
  // Undone: Approve and build is back.
  act(() => { text.value = "Steps as drafted"; text.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(buttons()).toContain("Approve and build");
  // The text changes and the press lands before the card hears of it: refused in place at press time, nothing posted.
  text.value = "Steps as drafted, changed again";
  pressCardApprove();
  await settled(); await settled();
  expect(postsOf(calls)).toEqual([]);
  expect(card().textContent).toContain("Save or cancel your edit first: approving now would approve the plan as it was. Nothing changed.");
});

test("decision card: Plan it differently sends the digest of the draft it showed, and a refusal offers Reload", async () => {
  const calls = stubPosts(() => new Response("<html></html>", { status: 409, headers: { "content-type": "text/html" } }));
  show(decideView());
  typeNote("Split it.");
  act(() => card().querySelector<HTMLButtonElement>("[data-decide-replan]")!.click());
  await settled(); await settled();
  expect(postsOf(calls).map(one => [...new URLSearchParams(one.body)])).toEqual([[["csrf", "csrf"], ["note", "Split it."], ["digest", D1]]]);
  expect([...card().querySelectorAll<HTMLButtonElement>("button")].map(one => one.textContent)).toEqual(["Reload"]);
});

test("decision card: costs, amendments, deviations and risky access stay visible above Approve while routine settings fold in Plan details", () => {
  const view = decideView();
  const routineSheet = {
    ...sheetOf("Routine goal", D1),
    approachRest: "Keep historical versions available for auditing.",
    steps: ["Read the current data.", "Update the project.", "Verify the new date range."],
    mayDo: {
      ...sheetOf("Routine goal", D1).mayDo,
      decisions: [
        { label: "Files", words: "only src/footer.ts", lines: [] },
        { label: "Network", words: "provider only", lines: [] },
        { label: "May cost", words: "up to $2.00 per attempt; the agent is stopped there", lines: [] },
      ],
      usual: [
        { label: "Writes", words: "only its checkout" },
        { label: "Time limit", words: "stops after 12 turns or 20 min without progress" },
        { label: "Fixes", words: "on the same model, up to 4 turns and 5 min" },
      ],
      usualSummary: "Your usual project settings: writes only its checkout",
    },
  };
  const routineApprove = { ...view.decide!.approve, sheet: routineSheet };
  const decision = view.decide!.decision;
  decision.risk = { reach: "medium", undo: "high", proof: "low", secrets: "high" };
  show({ ...view, approve: routineApprove, decide: { ...view.decide!, approve: routineApprove } }, "routine");

  // Plan details stays closed, holding only routine settings and full plan prose.
  const details = card().querySelector<HTMLDetailsElement>("[data-decide-details] details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("[data-terms-usual]")?.textContent).toContain("only its checkout");
  for (const line of [routineSheet.lead, routineSheet.approachRest, ...routineSheet.steps]) expect(details.textContent).toContain(line);
  expect(details.compareDocumentPosition(card().querySelector("[data-decide-acts]")!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

  // Consent-critical decisions (cost, network, files) sit openly above Approve, never inside a closed <details>.
  const visibleTerms = card().querySelector<HTMLElement>("[data-decide-terms]")!;
  expect(visibleTerms.closest("details")).toBeNull();
  expect(visibleTerms.textContent).toContain("up to $2.00 per attempt");
  expect(visibleTerms.textContent).toContain("provider only");
  expect(visibleTerms.textContent).toContain("only src/footer.ts");
  expect(visibleTerms.textContent).toContain("stops after 12 turns or 20 min without progress");
  expect(visibleTerms.textContent).toContain("up to 4 turns and 5 min");
  expect(visibleTerms.compareDocumentPosition(card().querySelector("[data-decide-acts]")!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

  expect(card().querySelector("[data-decide-waiting]")?.textContent).toContain("1 of 2");
  const facts = [...card().querySelectorAll("dt")].filter(key => !key.closest("details"));
  expect(Object.fromEntries(facts.map(key => [key.textContent, key.nextElementSibling?.textContent]))).toMatchObject({
    "Change impact": decision.risk.reach, "Rollback risk": decision.risk.undo,
    "Verification risk": decision.risk.proof, "Sensitive access": decision.risk.secrets,
  });

  // Amendments, no spend cap, risky network/file access, and revision limit changes are all openly visible above Approve.
  const baseSheet = sheetOf("Amended goal", D1);
  const riskyApprove = {
    ...view.decide!.approve,
    sheet: {
      ...baseSheet,
      before: {
        ...baseSheet.before,
        risks: ["Older exports may require a separate migration."],
        amendment: { heading: "The plan makes 1 change from your notes", lines: [{ prefix: "Adds a check:", mono: "multiply" }], why: "Asked for multiply." },
        revisionChanges: [{ label: "Network", words: "was provider only, now any host", lines: [] }],
        riskyRows: [
          { label: "May cost", words: "No spend cap · stops at its time limit (20 min without progress)", lines: [] },
          { label: "Network", words: "any host", lines: [] },
          { label: "Writes", words: "anywhere on this computer", lines: [] },
        ],
      },
    },
  };
  show({ ...view, approve: riskyApprove, decide: { ...view.decide!, approve: riskyApprove } }, "risky");
  expect(card().querySelector<HTMLDetailsElement>("[data-decide-details] details")?.open).toBe(false);
  const amendment = card().querySelector<HTMLElement>("#contract-amendment")!;
  expect(amendment.closest("details")).toBeNull();
  expect(amendment.textContent).toContain("The plan makes 1 change from your notes");
  expect(card().querySelectorAll("#contract-amendment")).toHaveLength(1);
  const visible = card().cloneNode(true) as HTMLElement;
  visible.querySelectorAll("details").forEach(one => one.remove());
  expect(visible.textContent).toContain("Amended goal");
  expect(visible.textContent).toContain("Older exports may require a separate migration.");
  const riskyEl = card().querySelector<HTMLElement>("[data-terms-risky]")!;
  expect(riskyEl.closest("details")).toBeNull();
  expect(riskyEl.textContent).toContain("No spend cap");
  expect(riskyEl.textContent).toContain("any host");
  expect(riskyEl.textContent).toContain("anywhere on this computer");
  expect(card().querySelector<HTMLElement>("[data-plan-revision-changes]")?.closest("details")).toBeNull();
});
