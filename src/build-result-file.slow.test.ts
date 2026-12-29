import { expect, test } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseHandoff } from "./decision.js";
import { captureRoadmapFollowUps } from "./roadmap-ingest.js";
import { build } from "./builder.js";
import { disposeBuildOutcome } from "./dispose.js";
import { getFinding, sendFinding } from "./findings.js";
import { parseHandoffResult, structuredHandoffView } from "./result-evidence-readers.js";
import { doneFrom, makeFixture, OK, promptOf, T0 } from "../test/build-checkout.js";

test.each(["sentence", "id", "findingId"])("a finished garden build survives the %s reply without a repair turn", async form => {
  const taskId = "t-garden";
  const { store, taskRef, runId, repo, wt, evidence, sh } = makeFixture(taskId);
  try {
    const sent = sendFinding(store, {
      taskId, source: "build-review", by: "automatic review", summary: "The garden name is missing.",
      file: "names.ts", line: 1, revision: sh("rev-parse", "HEAD"),
    }, T0);
    if (!sent.ok) throw Error(sent.message);
    const words = "Added the name to Fern Hollow.";
    const conclusion = "Fern Hollow now shows the garden name.";
    const reply = form === "sentence" ? words : {
      [form]: form === "id" ? sent.id : `#${sent.id}`, reply: "fixed", reason: words, file: "names.ts",
    };
    const request = {
      taskId, taskRef, runId, runner: "builder-1", leaseId: "lease-sc", branch: "feat/a", evidenceRoot: evidence, clock: () => T0,
    };
    const result = await build(store, {
      ...request, now: T0, worktree: wt, agent: async (_, args) => {
        writeFileSync(join(wt, "names.ts"), 'export const name = "Fern Hollow";\n');
        writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({
          version: 2, status: "completed", conclusion, findingReplies: [reply],
          outcome: form === "sentence" ? "The featured garden scene is built." : "succeeded",
        }));
        return { ...OK, stdout: JSON.stringify({ result: "Finished.", session_id: "garden-session" }) };
      },
    });
    expect(result, result.ok ? "" : result.reason).toMatchObject({ ok: true, committed: true });
    expect(store.runsFor(taskRef).filter(one => one.role === "repair")).toHaveLength(0);
    expect(disposeBuildOutcome({
      ...request, store, policy: "tick", repo, origin: "ours", provider: "claude", model: "sonnet", worktreePath: wt,
    }, result)).toMatchObject({ kind: "built" });
    const artifacts = store.artifactsFor(runId);
    const saved = parseHandoffResult(artifacts, evidence);
    expect(saved).toMatchObject({ ok: true, result: { conclusion, outcome: "succeeded", head: { sha: sh("rev-parse", "HEAD") } } });
    if (form === "sentence") {
      expect(structuredHandoffView(artifacts, evidence)).toMatchObject({ followUps: [], report: { risks: [], notDone: [] } });
      expect(store.notesForRun(runId).filter(one => one.note.includes(words))).toMatchObject([{ author: "Builder", note: words }]);
      expect(store.notesForRun(runId).filter(one => one.note.includes("left out"))).toEqual([]);
      expect(await captureRoadmapFollowUps(store, { now: T0, repos: [repo], evidenceRoot: evidence })).toMatchObject({ handoffCaptured: 0, errors: 0 });
      expect(getFinding(store, sent.id)).toMatchObject({ state: "open", answer: null });
    } else {
      expect(saved).toMatchObject({ result: { findingReplies: [{ findingId: sent.id, reply: "fixed", reason: words }] } });
      expect(getFinding(store, sent.id)).toMatchObject({ state: "accepted", answer: { state: "counted", revision: sh("rev-parse", "HEAD") } });
    }
  } finally {
    store.close();
  }
});

test("the repair turn gets every missing field and one usable example for the same attempt", async () => {
  const taskId = "t-orchard";
  const { store, taskRef, runId, repo, wt, evidence, sh } = makeFixture(taskId);
  const session = "orchard-session";
  let validation = "";
  try {
    const result = await build(store, {
      taskId, taskRef, runId, runner: "builder-1", leaseId: "lease-sc", branch: "feat/a", evidenceRoot: evidence,
      now: T0, clock: () => T0, worktree: wt, agent: async (_, args) => {
        const prompt = promptOf(args);
        const path = join(wt, doneFrom(prompt));
        if (args.includes("--resume")) {
          validation = prompt.split("\n").find(line => line.startsWith("Handoff validation:")) ?? "";
          writeFileSync(path, JSON.stringify({
            version: 2, status: "completed", conclusion: "Named the orchard.",
            changes: [false], risks: 42, findingReplies: ["Updated the orchard name.", { id: "?", reply: "fixed" }],
            followUps: ["Check the orchard sign."],
          }));
        } else {
          writeFileSync(join(wt, "names.ts"), 'export const name = "West Orchard";\n');
          writeFileSync(path, JSON.stringify({ status: "completed", findingReplies: [null] }));
        }
        return { ...OK, stdout: JSON.stringify({ result: "Finished.", session_id: session }) };
      },
    });
    expect(result).toMatchObject({ ok: true, committed: true });
    expect(sh("show", "HEAD:names.ts")).toContain("West Orchard");
    const notes = store.notesForRun(runId);
    expect(notes.filter(one => one.note.includes("left out"))).toMatchObject([
      { author: "Toolroll", note: expect.stringMatching(/changes.*finding replies.*risks/) },
    ]);
    expect(notes.filter(one => one.author === "Builder")).toMatchObject([{ note: "Updated the orchard name." }]);
    expect(structuredHandoffView(store.artifactsFor(runId), evidence)).toMatchObject({
      followUps: ["Check the orchard sign."], report: { risks: [], notDone: [] },
    });
    store.finishRun(runId, { outcome: "built", committed: true, now: T0 });
    expect(await captureRoadmapFollowUps(store, { now: T0, repos: [repo], evidenceRoot: evidence })).toMatchObject({ handoffCaptured: 1, errors: 0 });
    expect(store.runsFor(taskRef).filter(one => one.role === "repair")).toMatchObject([{ parentRun: runId, sessionId: session }]);
    const [requirements, sample] = validation.split(/(?=\{)/);
    expect(requirements).toContain("version");
    expect(requirements).toContain("conclusion");
    expect(requirements).not.toContain("findingReplies");
    expect(parseHandoff(sample ?? "")).toMatchObject({ ok: true });
  } finally {
    store.close();
  }
});
