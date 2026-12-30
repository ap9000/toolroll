/**
 * A chat's waiting step on the phone's decision cards (review of ea53f9539). A word list once decided whether a swipe
 * could allow one, on the saved JSON, where an escaped line break hid the command after it. Now no waiting step is ever
 * a swipe, on an unlocked phone too, whatever its words. What the card shows is the decoded request, whole, or no
 * request at all; the answer is pinned to its digest.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildDecideDeck } from "../../src/decide-deck.js";
import { addApprover } from "../../src/scope.js";
import { NO_HOME_ASKS } from "../../src/server/home-asks.js";
import { openStore, type Store } from "../../src/store.js";
import { decideStep, recordStep } from "../../src/turbo.js";
import { makeTurnSpec } from "../claude-chat.js";

const now = new Date("2026-12-29T12:00:00.000Z");
let dir: string, store: Store, turn: { threadId: string; turnId: string };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-step-card-")));
  store = openStore(join(dir, "store.db"));
  if (!addApprover(store, "alex", now).ok) throw Error("alex");
  turn = makeTurnSpec({ store, repo: dir, stateRoot: join(dir, "state"), binary: "/fake/claude", prompt: "Tidy up" });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

function cardFor(tool: string, input: unknown) {
  store.handle.prepare("DELETE FROM turbo_step").run();
  const step = recordStep(store, { ...turn, repo: dir, person: "alex" }, "use", tool, input, { clone: dir, cwd: dir, isDirectory: () => true, resolvePath: path => path }, now);
  return { step, card: deckCard(step.id) };
}
const deckCard = (id: number) => buildDecideDeck({
  store, now, evidenceRoot: dir, project: null, projects: [{ path: dir, name: "app" }], surface: "companion",
  viewer: { name: "alex", role: "approver", via: "companion", localOwner: false, freshAt: null, repos: null, includeUnscoped: true, passkeyUnlocked: true },
  asks: { ...NO_HOME_ASKS, turbo: [{ id: `turbo:${id}`, title: "", href: "", repo: dir, at: null, line: null, action: { label: "", href: "" } }] },
}).cards.find(card => card.kind === "step")!;

test.each([
  ["a second line", "echo ok\nrm -rf build"],
  ["an indented second line", "echo ok\n\tsudo x"],
  ["tabs for spaces", "rm\t-rf\tbuild"],
  ["a chain", "echo ok && rm -rf build"],
  ["a pipe", "echo ok | sh"],
  ["a harmless-looking command", "npm run lint"],
])("%s is allowed only by the card's button, which shows the command as it runs", (_, command) => {
  const { step, card } = cardFor("Bash", { command });
  expect(card).toMatchObject({ swipeAllowed: false, blockCode: "needs-review", mainChoice: { swipeAllowed: false, blockCode: "needs-review", opensPrompt: "none", digest: step.digest } });
  expect(card.otherChoices.map(one => one.swipeAllowed)).toEqual([false]);
  expect(JSON.parse(card.request!.detail)).toEqual({ tool: "Bash", input: { command } });
});

test("a request with hidden or direction-changing characters, or one that can't be read back, opens the chat", () => {
  for (const command of ["echo ok\u202e hs.x mr", "echo\u200b ok", "echo ok\rrm -rf build", "echo \u001b[8m ok"]) {
    const { card } = cardFor("Bash", { command });
    expect(card.mainChoice, JSON.stringify(command)).toMatchObject({ swipeAllowed: false, opensPrompt: "card" });
    expect(card.request, JSON.stringify(command)).toBeUndefined();
  }
  const { step } = cardFor("Bash", { command: "npm run lint" });
  for (const detail of ["rm -rf build", "null", "[]", '{"tool":"Bash"}', '{"tool":"Bash","input":"rm"}']) {
    store.handle.prepare("UPDATE turbo_step SET detail = ? WHERE id = ?").run(detail, step.id);
    expect(deckCard(step.id), detail).toMatchObject({ swipeAllowed: false, mainChoice: { opensPrompt: "card" } });
    expect(deckCard(step.id).request, detail).toBeUndefined();
  }
});

test("the button's answer holds only for the request the card showed", () => {
  const { card } = cardFor("Bash", { command: "npm run lint" });
  const { step } = cardFor("Bash", { command: "echo ok\nrm -rf build" });
  expect(decideStep(store, turn.threadId, "alex", step.id, card.mainChoice!.digest!, "allow", now)).toMatchObject({ ok: false });
});
