/** Every place a build's own words are kept or leave this computer. Each gets a text whose key only the last check
 * (secret-shapes.ts heldKey) can see, so a place that skips that check fails here. Add a new place to the list. */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { agentRequestsPath, fileAgentRequest, requestHoldsKey } from "./agent-requests.js";
import { agentSaidTail } from "./agent-said.js";
import { quarantineMailboxes, storeEvidence } from "./evidence.js";
import { saveFailingFirstReport, askFailingFirst } from "./failing-first.js";
import { sendFinding } from "./findings.js";
import { liveSecretHit } from "./live-records.js";
import { publicationBody, publishPass } from "./publish.js";
import { BUILT_IN, openStore, recordAgentSaid, type Store } from "./store.js";
import { storeStructuredAttempt } from "./structured-output.js";
import { keptText } from "../test/kept-text.js";

const T0 = new Date("2026-12-28T12:00:00.000Z"), REPO = "/repo";
// Built here, so no key-shaped text sits in the source.
const tail = "MQ7ZP2MQ7ZP", hiding = ["AKIAQ7ZP2", "\\\\u200b", tail].join("");
const said = `Used ${hiding} here.`;
let store: Store, root: string, run: number, taskRef: number;

beforeEach(() => {
  store = openStore(":memory:");
  root = mkdtempSync(join(tmpdir(), "so-places-"));
  store.createTask({ id: "t-1", title: "wire the guard" }, T0);
  taskRef = store.refFor(BUILT_IN, "t-1").id;
  store.placeTask(taskRef, REPO);
  run = store.startRun({ taskRef, leaseId: "lease-1", runner: "builder-1", branch: "toolroll/t-1", worktree: "/pool/t-1", now: T0, route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const evidence = (kind: Parameters<typeof storeEvidence>[3], text: string) => storeEvidence(store, root, run, kind, `${kind}.json`, Buffer.from(text), "test", T0);
const publication = () => {
  store.createPublicationIntent({ run, taskRef, githubRepo: "alex/thing", remote: "origin", base: "main", head: "toolroll/t-1", headSha: "abc123def", bodyHash: "x", draft: true }, T0);
  return store.publicationForRun(run)!;
};

const places: [string, () => unknown][] = [
  ["the saved question", () => evidence("park-payload", JSON.stringify({ question: said }))],
  ["the saved proof", () => evidence("proof", JSON.stringify({ caveats: [said] }))],
  ["the saved result", () => evidence("handoff", JSON.stringify({ conclusion: said }))],
  ["the saved plan revision", () => evidence("plan", `## Approach\n${said}`)],
  ["a file set aside", () => { const at = mkdtempSync(join(tmpdir(), "so-aside-")); writeFileSync(join(at, `STANDING-ORDERS-DONE-${"a".repeat(16)}.json`), `{"conclusion":"${said}"`); expect(quarantineMailboxes(at, root, run)).toHaveLength(1); rmSync(at, { recursive: true }); }],
  ["a planner's or reviewer's reply", () => storeStructuredAttempt(store, root, run, { phase: "reviewer", attempt: 1, authoredRunId: run, raw: said, accepted: true, normalized: false, now: T0 })],
  ["the run's own words", () => store.recordOutcomeFacts(run, { handoff: said })],
  ["a note on the run", () => store.addRunNote(run, "Toolroll", said, T0)],
  ["what a failed agent said last", () => recordAgentSaid(store, run, [said])],
  ["a message to a person", () => store.enqueueNotification({ dedupeKey: "k", kind: "decision", subject: said, body: `First.\n${said}`, source: { run } }, T0)],
  ["a finding", () => sendFinding(store, { taskId: "t-1", source: "build-review", by: "automatic review", summary: said, file: "src/a.ts", line: 3, revision: "abc123def" }, T0)],
  ["a finding whose key a control character cuts", () => sendFinding(store, { taskId: "t-1", source: "build-review", by: "automatic review", summary: said.replace("\\\\u200b", "\u0001"), file: "src/a.ts", line: 3, revision: "abc123def" }, T0)],
  ["a failing test's report", () => { askFailingFirst(store, "t-1", "alex", T0); expect(saveFailingFirstReport(store, taskRef, run, { test: said, output: said }, T0)).toBe(true); }],
];
test.each(places)("nothing of a key is kept in %s", (_name, put) => {
  put();
  expect(keptText(store, root)).toContain("[redacted: aws-access-key");
  expect(keptText(store, root)).not.toContain(tail);
});

test.each([["requester", { requester: said }], ["reason", { why: said }], ["command", { summary: `Set worktree setup: ${said}`, params: { command: said } }], ["hosts", { params: { hosts: [said] } }]])("a request for access is refused, not cleaned, when its %s holds a key", (_name, held) => {
  const db = join(root, "orders.db"), asked = { kind: "worktree-setup" as const, repo: REPO, summary: "Setup", why: "It needs its tools.", params: { command: `npm ci && ${"\\\\".repeat(600)}n $NPM_TOKEN` } };
  expect(requestHoldsKey({ ...asked, ...held })).toBe(true);
  expect(() => fileAgentRequest(db, { ...asked, ...held }, T0)).toThrow("environment variable");
  expect(existsSync(agentRequestsPath(db))).toBe(false);
  // A command with many escapes is nobody's key.
  expect(fileAgentRequest(db, asked, T0).params).toEqual(asked.params);
});

test("a pull request's title and text, and a line shown live, carry nothing of a key either, even one saved earlier", async () => {
  store.handle.prepare("UPDATE run SET handoff = ? WHERE id = ?").run(`First.\n${said}`, run);
  store.handle.prepare("UPDATE task SET title = ? WHERE id = 't-1'").run(said);
  const body = publicationBody(store, publication());
  expect(body).toContain("    First.");
  expect(body).not.toContain(tail);
  store.savePublicationGrant({ repo: REPO, githubRepo: "alex/thing", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"], selector: "all", draft: true, grantedBy: "alex" } as never, T0);
  const calls: string[][] = [];
  await publishPass(store, { repo: REPO, clock: () => T0, evidenceRoot: root, exec: async (_file, args) => { calls.push([...args]); return { code: 0, stdout: args[1] === "create" ? "https://github.com/alex/thing/pull/7\n" : args[1] === "list" ? "[]" : "", stderr: "", timedOut: false } as never; } });
  const created = calls.find(one => one[1] === "create");
  expect(created?.join(" ")).toContain("[redacted: aws-access-key");
  expect(calls.flat().join(" ")).not.toContain(tail);
  expect(liveSecretHit(said)).toBe(true);
  expect(agentSaidTail(said).join(" ")).not.toContain(tail);
});
