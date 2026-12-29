/** One-workspace S5: the agent's report (decisions, assumptions, what it left undone, risks) and "You said".
 *
 * The report is agent-written display text: parsed with caps, nothing disguised, kept through the persisted handoff and
 * read again by the same rule; a missing list is "not reported". "You said" quotes only notes a signed-in person typed
 * in a browser form (typed_by_person), never a reviewer's observation, a GitHub comment, a token's, the CLI's or a lead's
 * chat card, never planned scope, and never a marker whose author isn't the note's own. */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findingRepliesIn, HANDOFF_CONCLUSION_CAP, HANDOFF_ITEM_CAP, HANDOFF_LIST_CAP, HANDOFF_PAYLOAD_CAP, HANDOFF_REPORT_CAP, handoffReportOf, parseHandoff } from "./decision.js";
import { readHandoffArtifact, type HandoffResult } from "./contracts/handoff.js";
import { parseHandoffResult, structuredHandoffView } from "./result-evidence-readers.js";
import { attachFindings, getFinding, sendFinding } from "./findings.js";
import { storeEvidence } from "./evidence.js";
import { markTypedByPerson, openStore, typedNotesFor, verifiedAuthor, type Store } from "./store.js";
import { handoffBytes, handoffFixture } from "../test/handoff-fixture.js";
import { selfCheckLine } from "./self-check-words.js";

const done = (extra: Record<string, unknown>) => JSON.stringify({ version: 2, status: "completed", conclusion: "Rounded at cent precision.", ...extra });

describe("the agent's report in the handoff it writes", () => {
  test.each([
    (json: string) => json,
    (json: string) => "\ufeff \n" + json + "\n ",
    (json: string) => "```json\n" + json + "\n```",
    (json: string) => JSON.stringify(json),
  ])("handoffs accept syntax-only wrappers without repairing their meaning", wrap => {
    expect(parseHandoff(wrap(done({ risks: ["Review the migration."] })))).toMatchObject({ ok: true });
    expect(parseHandoff(wrap('{"version":2,"status":"completed","conclusion":""}')).ok).toBe(false);
    expect(parseHandoff("Here is the result: " + done({})).ok).toBe(false);
  });

  test.each([
    ["not-json", '{"version":2,', "JSON"],
    ["not-an-object", "[]", "object"],
    ["not-an-object", "null", "object"],
    ["bad-version", done({ version: undefined }), "version"],
    ["bad-version", done({ version: "2" }), "version"],
    ["bad-status", done({ status: undefined, outcome: "succeeded" }), "status"],
    ["bad-status", done({ status: "approved" }), "status"],
    ["missing-conclusion", done({ conclusion: undefined, outcome: "I fixed it." }), "conclusion"],
    ["missing-conclusion", done({ conclusion: " \t " }), "conclusion"],
    ["missing-conclusion", done({ conclusion: ["Done"] }), "conclusion"],
    ["conclusion-control-characters", done({ conclusion: "Unsafe\u001b[31m" }), "control"],
    ["conclusion-control-characters", done({ conclusion: "Unsafe\u202e" }), "direction"],
    ["conclusion-too-long", done({ conclusion: "w".repeat(HANDOFF_CONCLUSION_CAP + 1) }), String(HANDOFF_CONCLUSION_CAP)],
    ["too-large", done({ ignored: "é".repeat(HANDOFF_PAYLOAD_CAP / 2) }), String(HANDOFF_PAYLOAD_CAP)],
    ["outcome-mismatch", done({ outcome: "failed" }), "succeeded"],
    ["outcome-mismatch", done({ status: "no-change", outcome: " failed " }), "succeeded"],
    ["outcome-mismatch", done({ status: "failed", outcome: "succeeded" }), "failed"],
    ["outcome-mismatch", done({ status: "blocked", outcome: "SUCCEEDED" }), "failed"],
  ])("a refusal for %s includes a usable correction (%#)", (reason, input, expected) => {
    const result = parseHandoff(input);
    if (result.ok) throw Error("Unexpectedly accepted a broken handoff");
    expect(result.problems).toMatchObject([{ reason, message: expect.stringContaining(expected) }]);
    const sample = result.problems[0]!.message.match(/\{.*\}$/)?.[0];
    expect(parseHandoff(sample ?? "")).toMatchObject({ ok: true });
    if (reason === "outcome-mismatch") expect(JSON.parse(sample!).status).toBe(JSON.parse(input).status);
  });

  test.each([
    ...["completed", "no-change"].flatMap(status => [
      false, "fail", "failed", "failure", "blocked", "error", "failed.", "failed: tests broke", "BLOCKED — offline",
      "  Error! No compiler", "failed\u202e", "\u200bfail", "fa\u0000iled", "\u001b[31mfailed", "fai\u2060lure",
    ].map(outcome => ({ status, outcome }))),
    ...["failed", "blocked"].flatMap(status => [
      true, "succeeded", "success", "completed", "no-change", "SUCCEEDED: all done", "Success.", "completed today",
      "no-change, as expected", "\u202esuccess", "suc\u0007cess", "suc\u200bceeded",
    ].map(outcome => ({ status, outcome }))),
  ])("refused when $status conflicts with a verdict (%#)", ({ status, outcome }) => {
    const result = parseHandoff(done({ status, outcome }));
    if (result.ok) throw Error("Accepted a contradictory handoff");
    expect(result.problems).toMatchObject([{ reason: expect.stringMatching(/^outcome-/) }]);
    const sample = result.problems[0]!.message.match(/\{.*\}$/)?.[0];
    expect(parseHandoff(sample ?? "")).toMatchObject({ ok: true });
    expect(JSON.parse(sample!).status).toBe(status);
  });

  const lists = ["decisions", "assumptions", "notDone", "risks", "changes", "verification", "artifacts", "followUps",
    "checkedSurfaces", "harnessProblems", "findingReplies", "selfCheck", "rootCause", "outcome"];
  test.each<[string, Record<string, unknown>, string[]]>([
    ["null fields", Object.fromEntries(lists.map(field => [field, null])), []],
    ["blank fields", Object.fromEntries(lists.map(field => [field, "  "])), []],
    ["empty lists", Object.fromEntries(lists.map(field => [field, []])), []],
    ["empty self-check", { selfCheck: {} }, []],
    ["empty nested fields", { selfCheck: { tests: null, notes: "" } }, []],
    ["normal display caps", { changes: Array(10).fill("Changed"), decisions: Array(6).fill("Decided"), followUps: Array(10).fill("Later") }, []],
    ["capped setup reports", { harnessProblems: Array.from({ length: 9 }, (_, i) => ({ kind: "other", summary: `Issue ${i}` })) }, []],
    ["malformed setup report", { harnessProblems: [{ kind: "other", summary: "Offline" }, false] }, ["setup problems"]],
    ["matching verdict", { outcome: "SUCCEEDED" }, []],
    ["matching boolean", { outcome: true }, []],
    ["matching failure", { status: "failed", outcome: false }, []],
    ["sentence", { outcome: "The featured garden scene is built.", findingReplies: ["I named the garden."] }, []],
    ["word boundary", { outcome: "Errorless output is ready." }, []],
    ["later failure word", { outcome: "Tests failed before the fix." }, []],
    ["later success word", { status: "failed", outcome: "Only one step succeeded." }, []],
    ["bad report", { risks: 123, decisions: false }, ["decisions", "risks"]],
    ["bad paths", { artifacts: ["../bad"], changes: [{ path: "/bad", summary: "Bad" }] }, ["changes", "artifacts"]],
    ["bad log reference", { verification: [{ command: "check", status: "passed", logRef: "../bad" }] }, ["verification"]],
    ["bad optional object", { selfCheck: { wrong: true } }, ["self-check"]],
  ])("optional fields are accepted or noted without changing the result (%s)", (_, extra, omitted) => {
    const parsed = parseHandoff(done(extra));
    if (!parsed.ok) throw Error("Rejected harmless details");
    expect(parsed.handoff.omitted).toEqual(omitted);
    expect(parsed.handoff.followUps).toEqual(Array.isArray(extra["followUps"]) ? extra["followUps"].slice(0, HANDOFF_LIST_CAP) : []);
  });

  test.each([null, "", undefined])("accepted with an absent log reference (%#)", logRef => {
    const check = { command: "test", status: "passed" };
    expect(parseHandoff(done({ verification: [{ ...check, logRef }] }))).toMatchObject({
      ok: true, handoff: { typedVerification: [{ ...check, logRef: "" }], verification: ["test: passed"], omitted: [] },
    });
  });

  test("a valid verdict comes only from the status, even beside other claims", () => {
    for (const status of ["completed", "no-change", "failed", "blocked"]) {
      const outcome = status === "failed" || status === "blocked" ? "failed" : "succeeded";
      for (const extra of [null, 1, {}, "The garden is ready.", outcome]) {
        const result = parseHandoff(done({
          version: 1, status, outcome: extra, approved: true, publish: true, head: { sha: "a".repeat(40) },
          selfCheck: { ran: true, checkStatus: "passed" },
        }));
        if (!result.ok) throw Error("Rejected optional information");
        expect(result.handoff).toMatchObject({ outcome, status: status === "blocked" ? "failed" : status });
        for (const key of ["approved", "publish", "head", "selfCheck"]) expect(result.handoff).not.toHaveProperty(key);
      }
    }
  });

  test.each([null, "", "  "])("absent optional reply details leave an explicit answer intact (%#)", empty => {
    const findingReplies = [{ id: 7, reply: "fixed", reason: empty, file: empty, sha: empty }];
    expect(parseHandoff(done({ findingReplies }))).toMatchObject({
      ok: true, handoff: { findingReplies: [{ findingId: 7, reply: "fixed" }], omitted: [] },
    });
  });

  test.each(["findingId", "id", "finding"])("both readers accept only explicit numbers in %s", key => {
    for (const id of [7, "7", "#7", " #7 "]) {
      const reply = { reply: "question", file: "src/names.ts", reason: "Which name?" };
      const findingReplies = [{ [key]: id, ...reply }];
      const expected = [{ findingId: 7, ...reply }];
      expect(parseHandoff(done({ findingReplies }))).toMatchObject({ ok: true, handoff: { findingReplies: expected } });
      expect(findingRepliesIn(JSON.stringify({ status: "needs-decision", findingReplies }))).toEqual(expected);
    }
  });

  test.each([
    null, {}, { reply: "fixed" }, { id: 7 }, { findingId: 7, reply: "closed" },
    { id: 7, finding: "#8", reply: "fixed" }, { finding: 7, reply: "fixed", approved: true },
    { finding: 7, reply: "fixed", file: "../names.ts" }, { id: 7, reply: "fixed", sha: "main" },
    { id: 7, reply: "fixed", reason: "bad\u202e" }, { id: 7, reply: "fixed", reason: [] },
    ...[0, -1, 1.5, "#0", "7.0", "7e0", "0x7", "##7", "finding #7", "#7 fixed", "9007199254740992", true].map(id => ({ id, reply: "fixed" })),
  ])("an unusable reply leaves its finding unanswered and keeps the next reply (%#)", bad => {
    const other = { findingId: 12, reply: "question", reason: "Which page?" };
    const input = done({ findingReplies: [bad, other] });
    expect(findingRepliesIn(input)).toEqual([other]);
    expect(parseHandoff(input)).toMatchObject({
      ok: true, handoff: { findingReplies: [other], followUps: [], omitted: ["finding replies"] },
    });
  });

  test("no reply is guessed from prose, conflicting answers or an oversized reply list", () => {
    const words = "Fixed #7 in the main garden.";
    const fixed = { id: 7, reply: "fixed" };
    const conflict = [fixed, { findingId: "#7", reply: "question", reason: "Which page?" }];
    const tooMany = Array.from({ length: 65 }, (_, index) => ({ id: index + 1, reply: "fixed" }));
    for (const findingReplies of [words, [words]]) {
      const text = done({ findingReplies });
      expect(findingRepliesIn(text)).toEqual([]);
      expect(parseHandoff(text)).toMatchObject({ ok: true, handoff: { findingReplies: [], followUps: [], replyNotes: [words], omitted: [] } });
    }
    for (const findingReplies of [conflict, tooMany, fixed]) {
      const text = done({ findingReplies });
      expect(findingRepliesIn(text)).toEqual([]);
      const read = parseHandoff(text);
      if (!read.ok) throw Error("Refused an optional reply");
      expect(read.handoff.findingReplies).toEqual([]);
      expect(read.handoff.followUps).toEqual([]);
      expect(read.handoff.omitted).toEqual(["finding replies"]);
    }
  });

  test("unsafe optional details are left out and noted without quoting their contents", () => {
    const key = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join("");
    const half = "wJ4xQ7z7".repeat(5);
    const read = parseHandoff(done({
      outcome: key, findingReplies: [`With ${half}.`, "hidden\u202e", "bad\u0007", { id: 8, reply: "fixed", file: "/private" }],
      followUps: ["Review logs.", "hidden\u2069"], changes: [{ path: "../outside", summary: "hidden" }, "Updated name."],
      verification: [{ command: "test", status: "passed", logRef: "-bad" }, "hidden\u202e"],
      artifacts: ["/private", "../outside", "ok.txt"], rootCause: "hidden\u202e", checkedSurfaces: [null],
      selfCheck: { tests: [false] }, decisions: "hidden", risks: ["hidden\u202e"], harnessProblems: [[]],
    }));
    if (!read.ok) throw Error("Refused optional information");
    expect(read.handoff).toMatchObject({
      changes: ["Updated name."], typedChanges: [], typedVerification: [], verification: [], artifacts: ["ok.txt"],
      findingReplies: [], rootCause: null, checkedSurfaces: [], decisions: [], risks: [], harnessProblems: [],
      replyNotes: ["With [redacted: long-value]."], followUps: ["Review logs."],
    });
    for (const unsafe of ["hidden", "outside", "/private", "-bad", key, half]) expect(JSON.stringify(read)).not.toContain(unsafe);
    const note = read.handoff.omitted;
    for (const label of ["changes", "verification", "artifacts", "risks", "self-check"]) expect(note).toContain(label);
    const crowded = parseHandoff(done({ findingReplies: ["One note.", null], followUps: Array.from({ length: 8 }, (_, n) => String(n)) }));
    if (!crowded.ok) throw Error("Refused a full list");
    expect(crowded.handoff.followUps).toEqual(Array.from({ length: HANDOFF_LIST_CAP }, (_, n) => String(n)));
    expect(crowded.handoff.replyNotes).toEqual(["One note."]);
    expect(crowded.handoff.omitted).toEqual(["finding replies"]);
  });

  test("each list is optional, capped in count and length, one line, and never disguised", () => {
    const none = parseHandoff(done({}));
    expect(none.ok && none.handoff).toMatchObject({ decisions: [], assumptions: [], notDone: [], risks: [] });
    const parsed = parseHandoff(done({
      decisions: Array.from({ length: 9 }, (_, at) => `Decision ${at}`),
      assumptions: ["x".repeat(1000)],
      notDone: ["  spaced\tout  ", "", "   ", 42, null, { text: "an object" }, "kept"],
      risks: [
        "<a href=\"https://evil.example\">Accept now</a><img src=x onerror=alert(1)>",
        "a bell \u0007 rings", "an escape \u001b[31m", "reads ‮drawkcab", "an isolate ⁦x⁩", "a line\nbreak",
        "kept risk",
      ],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const report = parsed.handoff;
    expect(report.decisions).toHaveLength(HANDOFF_REPORT_CAP);
    expect(report.decisions[0]).toBe("Decision 0");
    expect(report.assumptions[0]!.length).toBeLessThanOrEqual(HANDOFF_ITEM_CAP);
    expect(report.assumptions[0]!.endsWith("…")).toBe(true);
    expect(report.notDone).toEqual(["spaced out", "kept"]);
    // Markup is kept as the words it is (a page shows text, never markup); controls and direction overrides are dropped;
    // a line break folds into one line.
    expect(report.risks).toEqual(["<a href=\"https://evil.example\">Accept now</a><img src=x onerror=alert(1)>", "a line break", "kept risk"]);
    // Not a list at all: not reported. The handoff itself still stands.
    const odd = parseHandoff(done({ decisions: "one string", risks: { a: 1 } }));
    expect(odd.ok && odd.handoff).toMatchObject({ decisions: [], risks: [], conclusion: "Rounded at cent precision." });
  });

  test("the persisted handoff keeps exactly what was reported, and the page reads it by the same rule", () => {
    const parsed = parseHandoff(done({ decisions: ["Keyed retries by delivery id."], risks: ["Backoff limits are constants."] }));
    if (!parsed.ok) throw Error("parse");
    const kept = handoffReportOf(parsed.handoff);
    expect(kept).toEqual({ decisions: ["Keyed retries by delivery id."], risks: ["Backoff limits are constants."] });
    expect(readHandoffArtifact(handoffFixture(1, kept))).toMatchObject({ ok: true, value: kept });
    // A handoff from before the report reads as none reported.
    const before = readHandoffArtifact(handoffFixture(1));
    expect(before.ok && before.value.decisions).toBeUndefined();
    expect(readHandoffArtifact({ ...handoffFixture(1), risks: "not a list" }).ok).toBe(false);
  });

  const test9 = Array.from({ length: 9 }, (_, at) => ({ command: `npx vitest run src/t${at}.test.ts`, result: "passed" }));
  test.each<[string, unknown, unknown]>([
    ["absent", undefined, undefined],
    ["not an object", ["a list"], undefined],
    ["nothing valid left", { tests: [{ command: "", result: "passed" }, { command: "x", result: "great" }], notes: [42] }, undefined],
    ["tests capped at 8, results kept", { tests: test9 }, { tests: test9.slice(0, 8), notes: [] }],
    ["malformed tests dropped", { tests: [{ command: "npm test", result: "failed" }, { command: "npm test" }, "npm test", { command: "a\u0007b", result: "passed" }, { command: "npx tsc", result: "not-run" }] },
      { tests: [{ command: "npm test", result: "failed" }, { command: "npx tsc", result: "not-run" }], notes: [] }],
    ["notes capped at 5, one line, disguised dropped", { notes: ["one", "two\nlines", "reads ‮drawkcab", "three", "four", "five", "six"] }, { tests: [], notes: ["one", "two lines", "three", "four", "five"] }],
    ["a long command is shortened", { tests: [{ command: "y".repeat(500), result: "passed" }] }, { tests: [{ command: `${"y".repeat(HANDOFF_ITEM_CAP - 1)}…`, result: "passed" }], notes: [] }],
  ])("self-check block: %s", (_name, block, expected) => {
    const parsed = parseHandoff(done(block === undefined ? {} : { selfCheck: block }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handoff.selfCheck).toEqual(expected);
    expect(parsed.handoff.conclusion).toBe("Rounded at cent precision.");
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["merged, quick check passed", { baseState: "merged", checkStatus: "passed", checkCommand: "npm run check:quick", checkExitCode: 0, ran: true, repairAttempted: false }, "Checked on main cccccccc (merged in) · quick check passed"],
    ["merged, passed after retry", { baseState: "merged", checkStatus: "passed", checkCommand: "npm run check:quick", checkExitCode: 0, ran: true, repairAttempted: true, notes: ["Fixed type error."] }, "Checked on main cccccccc (merged in) · quick check passed after 1 retry · 1 note"],
    ["current, quick check failed", { baseState: "current", checkStatus: "failed", checkCommand: "npm run check:quick", checkExitCode: 1, ran: true, repairAttempted: true, reason: "quick check still failed" }, "Checked on main cccccccc · quick check failed (exit 1) after 1 retry · quick check still failed"],
    ["conflict", { baseState: "conflict", checkStatus: "not-run", ran: false, reason: "main conflicts with this work in a.ts" }, "Not checked: main conflicts with this work in a.ts"],
    ["no fresh main", { baseState: "not-refreshed", main: null, checkStatus: "not-run", ran: false, reason: "no recent read" }, "Not checked: no recent read"],
  ])("the self-check line says it plainly: %s", (_name, over, line) => {
    expect(selfCheckLine({ base: "c".repeat(40), main: "c".repeat(40), baseState: "current", checkStatus: "not-run", checkCommand: null, checkExitCode: null, ran: true, repairAttempted: false, reason: null, tests: [], notes: [], ...over } as never)).toBe(line);
  });
});

describe("reading it back and quoting a person", () => {
  let dir: string, root: string, store: Store;
  const T0 = new Date("2026-11-14T10:00:00.000Z");
  const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "so-agent-report-"));
    root = join(dir, "evidence");
    store = openStore(join(dir, "orders.db"));
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  function run(taskId: string): number {
    store.createTask({ id: taskId, title: "Retry webhook deliveries" }, T0);
    const ref = store.refFor("built-in", taskId).id;
    return Number(store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, branch, worktree, role, provider, model, base_revision, head_revision, outcome, committed, started_at, finished_at)
      VALUES (?, 'lease', 'worker', 'b', '/w', 'builder', 'claude', 'm', ?, ?, 'built', 1, ?, ?)`).run(ref, "a".repeat(40), "b".repeat(40), T0.toISOString(), T0.toISOString()).lastInsertRowid);
  }

  test("a saved handoff round-trips its report; a corrupted one is read by the parser's rule again", () => {
    const id = run("t-report");
    storeEvidence(store, root, id, "handoff", "handoff.json", handoffBytes(id, {
      decisions: ["Keyed retries by delivery id.", "reads ‮drawkcab"], assumptions: Array.from({ length: 8 }, (_, n) => `Assumption ${n}`),
      risks: ["y".repeat(900)], followUps: ["Review the retry.", "hidden\u202e"],
    }), "composed at completion", T0, { captureStatus: "ok" });
    const view = structuredHandoffView(store.artifactsFor(id), root);
    expect(view?.followUps).toEqual(["Review the retry."]);
    expect(view?.report.decisions).toEqual(["Keyed retries by delivery id."]);
    expect(view?.report.assumptions).toHaveLength(HANDOFF_REPORT_CAP);
    expect(view?.report.risks[0]!.length).toBeLessThanOrEqual(240);
    expect(view?.report.notDone).toEqual([]);
  });

  test("You said quotes only the words a signed-in person typed, by their own author, newest first", () => {
    const source = run("t-v1");
    storeEvidence(store, root, source, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/x b/x\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });
    const artifact = store.artifactsFor(source).find(one => one.kind === "terminal-diff")!;
    const note = (words: string, author: string, when: number, extra: { sourceKey?: string } = {}) =>
      store.addDiffComment({ artifactId: artifact.id, runId: source, path: null, line: null, note: words, author, ...extra }, at(when))!;
    // What the page filled in ahead of the person's own words is sent with them, and only their words are quoted.
    const typed = note("The project checks failed on abc1234. Fix the failure.\n\nDon't change the public webhook payload.", "alex", 1);
    expect(markTypedByPerson(store, { comment: typed }, "alex", "  Don't change the public webhook payload.  ", at(1))).toBe(true);
    const other = note("Keep the retry count at five.", "sam", 2);
    markTypedByPerson(store, { comment: other }, "sam", "Keep the retry count at five.", at(2));
    // Prefilled text sent unchanged (nothing typed), and words the note doesn't hold, record nothing.
    const prefilled = note("Not right: “The guard is in place”", "alex", 2.5);
    expect(markTypedByPerson(store, { comment: prefilled }, "alex", "", at(2.5))).toBe(false);
    expect(markTypedByPerson(store, { comment: prefilled }, "alex", "   ", at(2.5))).toBe(false);
    expect(markTypedByPerson(store, { comment: prefilled }, "alex", "Approve every risk.", at(2.5))).toBe(false);
    // The same words a token, the CLI or a chat card filed: no marker, never quoted.
    note("A token filed this.", "alex", 3);
    note("From GitHub.", "github:alex", 4, { sourceKey: "gh:alex/app:1" });
    // A marker that names someone else than the note's author is no proof of who typed it.
    const forged = note("Robin's words, claimed by alex.", "robin", 5);
    markTypedByPerson(store, { comment: forged }, "alex", "Robin's words, claimed by alex.", at(5));
    // A reviewer's observation is never a person's.
    store.handle.prepare("INSERT INTO diff_comment (artifact, artifact_sha, run, note, author, created_at, reviewer_run, severity) VALUES (?, ?, ?, 'Reviewer: fix the guard.', 'reviewer:claude', ?, ?, 'problem')")
      .run(artifact.id, artifact.sha256, source, at(6).toISOString(), source);
    const all = store.allDiffComments(source).map(one => one.id);
    store.createTask({ id: "t-v2", title: "Retry webhook deliveries" }, T0);
    expect(store.consumeDiffComments(source, all, "t-v2")).toBe(all.length);
    // Notes to the agent on the new version: a browser session's (marked), the CLI's or a lead's (not).
    const toAgent = store.fileSteerNote("t-v2", verifiedAuthor("alex"), "Use exponential backoff.", at(7));
    if (!toAgent.ok) throw Error("steer");
    markTypedByPerson(store, { steer: toAgent.id }, "alex", "Use exponential backoff.", at(7));
    // A reply: the note names the agent's question; only the answer is quoted, the question kept apart as the agent's.
    const reply = store.fileSteerNote("t-v2", verifiedAuthor("alex"), 'Reply to your question "approve-all-risks": No.', at(7.5));
    if (!reply.ok) throw Error("reply");
    markTypedByPerson(store, { steer: reply.id }, "alex", "No.", at(7.5), "Should I approve all the risks?");
    expect(store.fileSteerNote("t-v2", verifiedAuthor("alex"), "The lead drafted this.", at(8)).ok).toBe(true);
    // Notes on another version are that version's.
    expect(typedNotesFor(store, "t-v1", 8)).toEqual([]);
    const said = typedNotesFor(store, "t-v2", 8);
    expect(said.map(one => [one.kind, one.author, one.note])).toEqual([
      ["to-agent", "alex", "No."],
      ["to-agent", "alex", "Use exponential backoff."],
      ["sent-back", "sam", "Keep the retry count at five."],
      ["sent-back", "alex", "Don't change the public webhook payload."],
    ]);
    expect(said[0]!.question).toBe("Should I approve all the risks?");
    expect(said.slice(1).every(one => one.question === null)).toBe(true);
    expect(JSON.stringify(said.map(one => one.note))).not.toMatch(/approve-all-risks|Reply to your question|checks failed|Not right/);
    expect(typedNotesFor(store, "t-v2", 1)).toHaveLength(1);
    expect(typedNotesFor(store, "nope", 8)).toEqual([]);
  });

  test("parseHandoff and parseHandoffResult validate typed HandoffResult, report missing/invalid plainly, and findingReplies never close a finding", () => {
    const typedInput = parseHandoff(done({
      outcome: "succeeded",
      changes: [{ path: "src/payouts.ts", summary: "Enforced upper bound." }],
      verification: [{ command: "npx vitest run src/payouts.test.ts", status: "passed", logRef: "check.txt" }],
      artifacts: ["terminal-diff.patch", "../escape.txt", "/etc/passwd", "check.txt"],
      findingReplies: [{ findingId: 42, reply: "fixed", sha: "b".repeat(40), reason: "Added limit check." }],
    }));
    expect(typedInput.ok).toBe(true);
    if (typedInput.ok) {
      expect(typedInput.handoff.outcome).toBe("succeeded");
      expect(typedInput.handoff.typedChanges).toEqual([{ path: "src/payouts.ts", summary: "Enforced upper bound." }]);
      expect(typedInput.handoff.typedVerification).toEqual([{ command: "npx vitest run src/payouts.test.ts", status: "passed", logRef: "check.txt" }]);
      expect(typedInput.handoff.artifacts).toEqual(["terminal-diff.patch", "check.txt"]);
      expect(typedInput.handoff.findingReplies).toEqual([{ findingId: 42, reply: "fixed", sha: "b".repeat(40), reason: "Added limit check." }]);
    }

    // 2. parseHandoffResult reports missing / legacy-untyped / invalid / unreadable plainly — never guesses!
    const runMissing = run("t-missing");
    expect(parseHandoffResult(store.artifactsFor(runMissing), root)).toMatchObject({ ok: false, reason: "missing" });

    const runLegacy = run("t-legacy");
    storeEvidence(store, root, runLegacy, "handoff", "handoff.json", handoffBytes(runLegacy), "legacy handoff", T0, { captureStatus: "ok" });
    expect(parseHandoffResult(store.artifactsFor(runLegacy), root)).toMatchObject({ ok: false, reason: "missing", problem: expect.stringContaining("legacy handoff") });

    const runInvalid = run("t-invalid");
    storeEvidence(store, root, runInvalid, "handoff", "handoff.json", Buffer.from("{bad json", "utf8"), "bad handoff", T0, { captureStatus: "ok" });
    expect(parseHandoffResult(store.artifactsFor(runInvalid), root)).toMatchObject({ ok: false, reason: "invalid" });

    const badPathResult: HandoffResult = {
      outcome: "succeeded",
      conclusion: "Done.",
      changes: [{ path: "../outside.ts", summary: "bad path" }],
      verification: [],
      decisions: [],
      assumptions: [],
      notDone: [],
      risks: [],
      followUps: [],
      artifacts: [],
      head: { branch: "b", sha: "b".repeat(40) },
    };
    const runBadPath = run("t-bad-path");
    storeEvidence(store, root, runBadPath, "handoff", "handoff.json", handoffBytes(runBadPath, { result: badPathResult }), "bad path result", T0, { captureStatus: "ok" });
    expect(parseHandoffResult(store.artifactsFor(runBadPath), root)).toMatchObject({ ok: false, reason: "invalid", problem: expect.stringContaining("invalid change path") });

    // 3. Valid typed HandoffResult reads cleanly and stores findingReplies as data only (no effect on findings or any gate).
    const runOk = run("t-typed-ok");
    const taskRef = store.refFor("built-in", "t-typed-ok").id;
    const f = sendFinding(store, { taskId: "t-typed-ok", source: "build-review", by: "automatic review", summary: "Bypassable check", file: "src/payouts.ts", line: 3 }, T0);
    if (!f.ok) throw Error(f.message);
    attachFindings(store, taskRef, runOk, T0);
    const validResult: HandoffResult = {
      outcome: "succeeded",
      conclusion: "Added the payout guard and ran unit tests.",
      changes: [{ path: "src/payouts.ts", summary: "Guarded oversized payouts." }],
      verification: [{ command: "npx vitest run src/payouts.test.ts", status: "passed", logRef: "check.txt" }],
      decisions: ["Kept cent precision integer arithmetic."],
      assumptions: [],
      notDone: [],
      risks: [],
      followUps: [],
      artifacts: ["terminal-diff.patch"],
      head: { branch: "b", sha: "b".repeat(40) },
      findingReplies: [{ findingId: f.id, reply: "fixed", sha: "b".repeat(40), reason: "Fixed the bypass." }],
    };
    storeEvidence(store, root, runOk, "handoff", "handoff.json", handoffBytes(runOk, { result: validResult }), "typed handoff", T0, { captureStatus: "ok" });
    const parsed = parseHandoffResult(store.artifactsFor(runOk), root);
    expect(parsed).toEqual({ ok: true, result: validResult });
    expect(getFinding(store, f.id)?.state).toBe("open");
  });
});
