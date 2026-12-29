/** The one file a build hands in (build-result-file.ts): each ending in it settles through the reader that has always
 * read that ending, with that reader's own checks, and a part that says something else never wins over it. */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitResultFile } from "./build-result-file.js";
import { readMailbox } from "./evidence.js";
import { HANDOFF_PAYLOAD_CAP, LIMITS, parseHandoff } from "./decision.js";
import { heldInFile } from "./structured-json.js";
import { milestoneSnapshot } from "./milestone-log.js";
import { milestonesOf, parseProgressSnapshot, REVISION_LIMITS, type ExecutionPlanDocument } from "./plan.js";
import { OBSERVATION_MAILBOX } from "./observations.js";

const file = (kind: string) => `STANDING-ORDERS-${kind}-0123456789abcdef.json`;
const DECISION = { urgency: "blocking", recap: "Two ways", question: "Which?", options: [{ id: "a", label: "A", consequence: "a", reversible: true }, { id: "b", label: "B", consequence: "b", reversible: true }], recommendation: "a" };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "so-result-file-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const places = (over: Partial<Parameters<typeof splitResultFile>[0]> = {}) => ({ worktree: dir, done: file("DONE"), mailbox: file("PARK"), proof: file("PROOF"), proposal: file("PROPOSAL"), observes: false, evidence: { root: join(dir, "kept"), runId: 7 }, ...over });
const hand = (value: unknown, at = dir) => writeFileSync(join(at, file("DONE")), typeof value === "string" ? value : JSON.stringify(value));
const has = (kind: string) => existsSync(join(dir, file(kind)));
const read = (kind: string) => JSON.parse(readFileSync(join(dir, file(kind)), "utf8"));

describe("each ending goes to the reader that owns it", () => {
  test("a question becomes the question's file and leaves no handoff behind", () => {
    hand("```json\n" + JSON.stringify({ version: 2, status: "needs-decision", decision: DECISION }) + "\n```");
    splitResultFile(places());
    expect(read("PARK")).toEqual(DECISION);
    expect(has("DONE")).toBe(false);
  });

  test("each part is cleaned with all the result file held, and a picture keeps the name it is found by", () => {
    const key = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join(""), half = "wJ4xQ7z7".repeat(5);
    const hidden = "With [redacted: long-value].", said = `With ${half}.`;
    hand({ version: 2, status: "needs-decision", notes: key, decision: { ...DECISION, recap: said } });
    splitResultFile(places());
    expect(read("PARK").recap).toBe(hidden);
    const body = { version: 2, status: "completed", conclusion: `Signed in with ${key}.`, screenshots: [{ path: `${half}.png`, caption: said }], failingFirst: { test: "a.test.ts", output: said } };
    hand(body);
    expect(splitResultFile(places())).toEqual({ failingFirst: { test: "a.test.ts", output: hidden }, setAside: [], refused: null });
    expect(read("PROOF").screenshots).toEqual([{ path: `${half}.png`, caption: hidden }]);
    // What an earlier version of the same result held counts too.
    hand({ version: 2, status: "plan-revision", planRevision: { reason: said, evidenceLink: "git log", plan: "## Approach" } });
    splitResultFile(places({ held: heldInFile(key) }));
    expect(read("PROPOSAL").reason).toBe(hidden);
  });

  test("a question with nothing in it still reaches the question's reader, which asks for it again", () => {
    hand({ version: 2, status: "needs-decision" });
    splitResultFile(places());
    expect(read("PARK")).toBeNull();
  });

  test("a plan revision goes to its reader only when this attempt was given a plan", () => {
    const planRevision = { reason: "The file is gone", evidenceLink: "git log", plan: "## Approach" };
    hand({ version: 2, status: "plan-revision", planRevision });
    splitResultFile(places({ proposal: null }));
    expect(has("DONE")).toBe(true);
    expect(parseHandoff(readFileSync(join(dir, file("DONE")), "utf8")).ok).toBe(false);
    splitResultFile(places());
    expect(read("PROPOSAL")).toEqual(planRevision);
    expect(has("DONE")).toBe(false);
  });

  test("screenshots, observations and the failing-test report travel with a handoff that stands, and not before", () => {
    const body = { version: 2, status: "no-change", screenshots: [{ path: "evidence/a.png", caption: "The page" }], observations: [{ criterion: "c1" }], failingFirst: { test: "a.test.ts", output: "1 failed" } };
    for (const invalid of [body, ...[false, "failed: tests broke", "failed\u202e"].map(outcome => ({ ...body, conclusion: "Done.", outcome }))]) {
      hand(invalid);
      expect(splitResultFile(places({ observes: true }))).toEqual({ failingFirst: null, setAside: [], refused: null });
      expect([has("PROOF"), existsSync(join(dir, OBSERVATION_MAILBOX))]).toEqual([false, false]);
    }
    hand({ ...body, conclusion: "It already does this.", outcome: "Already in place.", findingReplies: [null, "Checked the garden."] });
    expect(splitResultFile(places())).toEqual({ failingFirst: body.failingFirst, setAside: [], refused: null });
    expect(read("PROOF")).toEqual({ version: 1, screenshots: body.screenshots });
    expect(existsSync(join(dir, OBSERVATION_MAILBOX))).toBe(false);
    splitResultFile(places({ observes: true }));
    expect(JSON.parse(readFileSync(join(dir, OBSERVATION_MAILBOX), "utf8"))).toEqual({ version: 1, observations: body.observations });
    expect(has("DONE")).toBe(true);
  });

  test("a read-only run's question stays outside the checkout", () => {
    const outside = mkdtempSync(join(tmpdir(), "so-result-outside-"));
    try {
      hand({ version: 2, status: "needs-decision", decision: DECISION }, outside);
      splitResultFile(places({ outside }));
      expect(existsSync(join(outside, file("PARK")))).toBe(true);
      expect(has("PARK")).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("what the agent can put in the way", () => {
  const question = { version: 2, status: "needs-decision", decision: DECISION };
  const clean = { failingFirst: null, setAside: [], refused: null };

  test("a part already there that says the same stays, however it is spaced, and splitting twice changes nothing", () => {
    writeFileSync(join(dir, file("PARK")), JSON.stringify(DECISION, null, 2));
    hand(question);
    expect(splitResultFile(places())).toEqual(clean);
    expect(readFileSync(join(dir, file("PARK")), "utf8")).toBe(JSON.stringify(DECISION, null, 2));
    hand({ version: 2, status: "no-change", conclusion: "It already does this.", screenshots: [{ path: "a.png", caption: "A" }] });
    expect([splitResultFile(places()), splitResultFile(places())]).toEqual([clean, clean]);
  });

  test.each([
    ["PARK", question, DECISION],
    ["PROPOSAL", { version: 2, status: "plan-revision", planRevision: { reason: "Gone" } }, { reason: "Gone" }],
    ["PROOF", { version: 2, status: "completed", conclusion: "Done.", screenshots: [{ path: "a.png", caption: "A" }] }, { version: 1, screenshots: [{ path: "a.png", caption: "A" }] }],
  ])("a %s part already there that says something else is set aside, named, and never used", (kind, result, wanted) => {
    writeFileSync(join(dir, file(kind)), JSON.stringify({ planted: true }));
    hand(result);
    expect(splitResultFile(places())).toEqual({ ...clean, setAside: [file(kind)] });
    expect(read(kind)).toEqual(wanted);
    const kept = readdirSync(join(dir, "kept", "7"));
    expect(kept).toEqual([expect.stringMatching(new RegExp(`^quarantine-[0-9a-f]{8}-${file(kind)}$`))]);
    expect(readFileSync(join(dir, "kept", "7", kept[0]!), "utf8")).toBe('{"planted":true}');
  });

  test("a part that can't be moved refuses the ending, and the result file stays", () => {
    mkdirSync(join(dir, file("PARK")));
    hand(question);
    expect(splitResultFile(places())).toEqual({ ...clean, refused: file("PARK") });
    expect(has("DONE")).toBe(true);
  });

  test("a link in a part's place is removed, never written through", () => {
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, "untouched");
    symlinkSync(target, join(dir, file("PARK")));
    hand(question);
    expect(splitResultFile(places())).toEqual({ ...clean, setAside: [file("PARK")] });
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(lstatSync(join(dir, file("PARK"))).isFile()).toBe(true);
    expect(read("PARK")).toEqual(DECISION);
  });

  test("a linked result file is split into nothing", () => {
    const target = join(dir, "real.json");
    writeFileSync(target, JSON.stringify({ version: 2, status: "needs-decision", decision: DECISION }));
    symlinkSync(target, join(dir, file("DONE")));
    splitResultFile(places());
    expect(has("PARK")).toBe(false);
  });

  test.each(["needs-decision", "plan-revision", "completed"])("an oversized %s result names each limit without guessing the ending", status => {
    hand({ version: 2, status, decision: DECISION, planRevision: {}, conclusion: "Finished.", extra: "x".repeat(70_000) });
    const read = readMailbox(join(dir, file("DONE")));
    if (read.ok) throw Error("Accepted an oversized file");
    expect(read.raw?.length).toBe(LIMITS.payload);
    expect(read.problem).toContain(`over ${LIMITS.payload} bytes`);
    expect(read.problem).toContain(`${HANDOFF_PAYLOAD_CAP} bytes for a terminal handoff`);
    expect(read.problem).toContain(`${REVISION_LIMITS.payload} for plan-revision`);
    expect(read.problem).toContain(`${LIMITS.payload} for needs-decision`);
    expect(read.problem).not.toContain('"completed"');
    splitResultFile(places());
    expect(has("DONE")).toBe(true);
    expect(has("PARK")).toBe(false);
    expect(has("PROPOSAL")).toBe(false);
  });

  test("smaller files still have the limit for their own ending", () => {
    hand({ version: 2, status: "plan-revision", planRevision: { plan: "x ".repeat(REVISION_LIMITS.payload / 2) } });
    splitResultFile(places());
    expect(readMailbox(join(dir, file("PROPOSAL")), REVISION_LIMITS.payload)).toMatchObject({
      ok: false, problem: expect.stringContaining(`over ${REVISION_LIMITS.payload} bytes`),
    });
    hand({ version: 2, status: "completed", conclusion: "Done.", extra: "x".repeat(HANDOFF_PAYLOAD_CAP) });
    const terminal = readMailbox(join(dir, file("DONE")));
    if (!terminal.ok) throw Error("Expected to reach the handoff reader");
    expect(parseHandoff(terminal.raw.toString("utf8"))).toMatchObject({
      ok: false, problems: [{ reason: "too-large", message: expect.stringContaining(`over ${HANDOFF_PAYLOAD_CAP} bytes`) }],
    });
  });
});

test("a status nobody knows is answered with every status there is", () => {
  const read = parseHandoff(JSON.stringify({ version: 2, status: "done", conclusion: "Finished." }));
  expect(read.ok ? "" : read.problems[0]!.message).toContain('status must be "completed", "no-change", "failed", "blocked", "needs-decision" or "plan-revision"');
});

describe("blocked", () => {
  const blocked = { version: 2, status: "blocked", conclusion: "Nothing was changed." };
  test.each([[undefined], [[]], [["No network"]], ["No network"]])("reads as a failure that names its problem, or gives its conclusion as one (%j)", harnessProblems => {
    expect(parseHandoff(JSON.stringify({ ...blocked, harnessProblems }))).toMatchObject({ ok: true, handoff: { blocked: true, harnessProblems: [{ kind: "other", summary: blocked.conclusion }] } });
    expect(parseHandoff(JSON.stringify({ ...blocked, harnessProblems: [{ kind: "tool-failure", summary: "No network" }] }))).toMatchObject({ ok: true, handoff: { status: "failed", outcome: "failed", blocked: true } });
  });
});

describe("milestones in the live log", () => {
  const ids = milestonesOf({ milestones: ["Find it", "Fix it", "Test it"] } as ExecutionPlanDocument).map(one => one.id);
  const HASH = "a".repeat(64);
  const log = (...lines: (object | string)[]) => writeFileSync(join(dir, "log.jsonl"), lines.map(one => typeof one === "string" ? one : `${JSON.stringify(one)}\n`).join(""));
  const states = () => { const raw = milestoneSnapshot(join(dir, "log.jsonl"), HASH, ids); if (raw === null) return null; const parsed = parseProgressSnapshot(raw.toString("utf8"), HASH, ids); return parsed.ok ? parsed.snapshot.milestones.map(one => one.state) : parsed.problems; };

  test("adds up to the whole picture; a finished one stays finished and only one is current", () => {
    log({ status: "working", note: "Reading" });
    expect(states()).toBeNull();
    log({ status: "milestone", id: ids[0], state: "current" }, { status: "milestone", id: ids[0], state: "completed", note: "Found\nit" }, { status: "milestone", id: ids[0], state: "current" },
      { status: "milestone", id: ids[1], state: "current" }, { status: "milestone", id: ids[2], state: "current" }, { status: "milestone", id: "m9-nope", state: "completed" }, "not json\n",
      `{"status":"milestone","id":"${ids[2]}","state":"completed"`);
    expect(states()).toEqual(["completed", "pending", "current"]);
  });
});
