/** Which outside items a Lead's draft names: only the tasks its chat is about, or the person clearly pointed at. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { fileTaskProposal } from "./proposal.js";
import { openStore, type Store } from "./store.js";
import { knownOutside } from "./workflow-outside.js";

const now = new Date("2026-12-29T10:00:00Z"), repo = "/work/shop";
let store: Store;
beforeEach(() => {
  store = openStore(":memory:");
  for (const id of ["checkout", "fix-tax.2"]) {
    const made = fileTaskProposal(store, { id, title: "Fix it", repo, filedVia: "issue-import", filedBy: { name: "alex", kind: "person" } }, now);
    if (!made.ok) throw new Error(made.message);
    store.recordTaskSource(id, { flow: 0, card: 0, entry: 0 }, JSON.stringify({ label: `Issue ${id}`, verified: "github-import", external: { id: null, url: null }, receipt: null }), now);
  }
});
afterEach(() => store.close());
const named = (message: string, about: string[] = [], repos = [repo]) => knownOutside(store, repos, about, message, []).map(one => one.label);

test.each([
  "Look at task checkout first.", "Look at Task #checkout.", "Do #checkout next", "Finish `checkout`, then stop.", "https://toolroll.example/t/checkout?tab=result", "See /t/checkout.",
])("a message that points at a task names what it came from: %s", message => {
  expect(named(message)).toEqual(["Issue checkout"]);
});

test.each(["Fix the checkout page.", "checkout", "Make checkout-page faster", "Read docs/checkout", "a multitask checkout", "`checkout page`"])
("a word that only matches a task's id names nothing: %s", message => {
  expect(named(message)).toEqual([]);
});

test("an id with a dot or a dash is read whole, each task once, and never one from another project", () => {
  expect(named("Redo task fix-tax.2. Then `fix-tax.2` again and #checkout.")).toEqual(["Issue fix-tax.2", "Issue checkout"]);
  expect(named("Anything", ["checkout"])).toEqual(["Issue checkout"]);
  expect(named("Do #checkout", [], ["/work/other"])).toEqual([]);
});
