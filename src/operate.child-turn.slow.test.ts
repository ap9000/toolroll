import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as builders from "./builder.js";
import * as gateway from "./invoke.js";
import { scout } from "./scout.js";
import { build } from "./builder.js";
import { attemptFile, OK, T0, doneFrom, makeFixture, promptOf } from "../test/build-checkout.js";
import { disposeBuildOutcome } from "./dispose.js";
import { childHosts } from "../test/child-host.js";
import { AttemptLost } from "./busy-retry.js";
import { RunHostHandedOff } from "./invoke.js";
import { recoverFailedTurn } from "./operate.js";
import { plan as planTask } from "./planner.js";
import { plannerSourceOf } from "./planner-source.js";
import { presented } from "../test/route-fixture.js";

afterEach(() => { vi.restoreAllMocks(); });

describe("child turn custody", () => {
  const request = (taskRef: number, runId: number, worktree: string, evidenceRoot: string) => ({
    taskId: "turn", taskRef, runId, worktree, evidenceRoot, runner: "builder-1", leaseId: "lease-sc",
    branch: "feat/a", now: T0, clock: () => T0, model: "sonnet",
  });
  const response = { ...OK, stdout: JSON.stringify({ result: "Done", session_id: "saved-session" }) };

  test.each(["committee", "correction"])("handoff during %s leaves both runs open", async kind => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("turn", { planner: true });
    try {
      if (kind === "committee") store.setTaskPlanMode(taskRef, "committee", T0);
      const source = plannerSourceOf(store, evidence, "turn", []);
      if (!source.ok) throw Error(source.message);
      const hosts = childHosts(store, runId, evidence, T0);
      const result = planTask(store, {
        ...request(taskRef, runId, wt, evidence), taskTitle: "Update names module", source: source.source,
        agent: async (_, args) => {
          const name = /STANDING-ORDERS-PLAN-[a-f0-9]{16}\.json/.exec(promptOf(args))![0];
          writeFileSync(join(wt, name), JSON.stringify({ goal: "Update names module cleanly", outOfScope: "No migration",
            touches: ["names.ts"], acceptance: [{ id: "c1", statement: "names.ts exports the new name", evidence: ["check"] }], plan: "missing sections" }));
          return response;
        },
      });
      await expect.soft(result).rejects.toBeInstanceOf(RunHostHandedOff);
      expect(hosts.live.size).toBe(1);
      expect(store.runsFor(taskRef).map(r => r.outcome)).toEqual([null, null]);
    } finally { store.close(); }
  });

  test.each(["takeover", "incarnation"] as const)("%s keeps the hostless committee parent open with its child", mode => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("turn", { planner: true });
    try {
      store.setTaskPlanMode(taskRef, "committee", T0);
      const child = store.startRun({ ...request(taskRef, runId, wt, evidence), role: "planner", parentRun: runId, ...presented(store, taskRef, "planner") });
      store.setServiceCursor(`host-reserved:${child}`, 1, T0);
      store.handle.prepare("UPDATE claim SET incarnation = 'old' WHERE lease_id = 'lease-sc'").run();
      if (mode === "takeover") store.recoverRunnerWork("builder-1", T0);
      else store.recoverIncarnation("builder-1", "old", T0);
      expect(store.getRun(runId)?.outcome).toBeNull();
      expect(store.getRun(child)?.outcome).toBeNull();
      expect(store.getWorktree(wt)?.releasedAt).toBeNull();
    } finally { store.close(); }
  });

  test.each(["another worker", null])("a worker that lost its attempt leaves the turn its successor has running alone (%s)", async incarnation => {
    const { store, taskRef, runId, repo, wt, evidence } = makeFixture("turn", { planner: true, onDisk: true });
    try {
      const child = store.startRun({ ...request(taskRef, runId, wt, evidence), role: "planner", parentRun: runId, ...presented(store, taskRef, "planner") });
      store.setServiceCursor(`host-reserved:${child}`, 1, T0);
      store.handle.prepare("UPDATE claim SET incarnation = ?").run(incarnation);
      const state = () => [store.runsFor(taskRef), store.handle.prepare("SELECT * FROM claim").all(), store.getWorktree(wt)];
      const before = state();
      await expect(recoverFailedTurn({ store, databaseFile: store.databaseFile()!, clock: () => T0, evidenceRoot: evidence, json: true, write: () => {} },
        runId, new AttemptLost(), { repo, runner: "builder-1", token: "tok-b1", pool: join(evidence, "pool"), incarnation: "this worker" })).rejects.toBeInstanceOf(AttemptLost);
      expect(state()).toEqual(before);
    } finally { store.close(); }
  });

  test.each(["alive", "exited", "crashed", "closed", "unresolved", "stop"] as const)("committee restart with %s member", async mode => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("turn", { planner: true });
    try {
      store.setTaskPlanMode(taskRef, "committee", T0);
      const child = store.startRun({ ...request(taskRef, runId, wt, evidence), role: "planner", parentRun: runId, ...presented(store, taskRef, "planner") });
      await childHosts(store, runId, evidence, T0).restart(child, mode);
      if (mode !== "unresolved") expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
    } finally { store.close(); }
  });

  test("restart with a planner correction under a finished first correction", async () => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("turn", { planner: true });
    try {
      const correction = (parentRun: number) => store.startRun({ ...request(taskRef, runId, wt, evidence),
        role: "planner", parentRun, sessionId: "saved-session", ...presented(store, taskRef, "planner") });
      store.stampRun(runId, { sessionId: "saved-session" });
      const first = correction(runId);
      store.finishRun(first, { outcome: "failed", reason: "malformed", now: T0 });
      const second = correction(first);
      await childHosts(store, runId, evidence, T0).restart(second, "alive", true);
      expect(store.getRun(first)?.reason).toBe("malformed");
      expect(store.getRun(runId)).toMatchObject({ reason: "interrupted", sessionId: "saved-session" });
    } finally { store.close(); }
  });

  test.each(["released", "superseded", "both closed", "closed sibling"])("a closed parent still owns its hosts (%s)", async kind => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("turn", { planner: true });
    try {
      const child = () => store.startRun({ ...request(taskRef, runId, wt, evidence), role: "planner", parentRun: runId, ...presented(store, taskRef, "planner") });
      const live = child(), other = kind === "closed sibling" ? child() : null;
      store.finishRun(runId, { outcome: "failed", reason: "agent", now: T0 });
      const lost = kind === "released" || kind === "superseded";
      if (lost) store.handle.prepare("UPDATE claim SET released_at=?, released_by='released'").run(T0.toISOString());
      if (kind === "superseded") {
        store.handle.prepare("INSERT INTO claim(task_ref,lease_id,lease_generation,runner,acquired_at,heartbeat_at,expires_at) SELECT task_ref,'new',lease_generation+1,runner,acquired_at,heartbeat_at,expires_at FROM claim").run();
        // A claim with no provider start is intentionally released by the processless startup sweep.
        const next = store.startRun({ ...request(taskRef, runId, wt, evidence), role: "planner", leaseId: "new", ...presented(store, taskRef, "planner") });
        store.stampProviderStart(next, T0);
      }
      await childHosts(store, runId, evidence, T0).restart(live, lost ? "alive" : "closed");
      if (kind === "superseded") {
        expect(store.currentLiveLease(taskRef, T0)).toBe("new");
        expect(store.getWorktree(wt)?.releasedAt).toBeNull();
      }
      expect(store.getRun(runId)?.reason).toBe("agent");
      if (other) expect(store.getRun(other)?.reason).toBe("interrupted");
    } finally { store.close(); }
  });

  test.each(["reaped", "released", "SQLITE_BUSY", "index.lock", "ENOSPC", "live"])("recovery cannot abandon an open attempt after %s", async fault => {
    const { store, runId, evidence, wt } = makeFixture("turn");
    try {
      const lost = fault === "reaped" || fault === "released";
      if (lost) store.handle.prepare("UPDATE claim SET released_at=?, released_by=?").run(T0.toISOString(), fault);
      if (fault === "ENOSPC") vi.spyOn(store, "addRunNote").mockImplementation(() => { throw Error("SQLITE_FULL"); });
      const resume = vi.spyOn(builders, "build").mockRejectedValue(Error(fault));
      writeFileSync(join(wt, "draft.ts"), "unfinished");
      await childHosts(store, runId, evidence, T0).restart(runId, fault === "live" ? "alive" : "exited");
      expect(resume).toHaveBeenCalledTimes(lost ? 0 : 1);
      expect(store.getTask("turn")?.state).toBe("queued");
      expect(readFileSync(join(wt, "draft.ts"), "utf8")).toBe("unfinished");
    } finally { store.close(); }
  });

  test("recovery retries a busy hand-back with a renewed claim and no second settlement", async () => {
    const { store, runId, evidence } = makeFixture("turn");
    try {
      const resume = vi.spyOn(builders, "build").mockRejectedValue(Error("index.lock"));
      const finish = vi.spyOn(store, "finishRun").mockImplementationOnce(() => {
        expect(store.handle.prepare("SELECT incarnation FROM claim").get()?.incarnation).toBe("next");
        throw Object.assign(Error("database is locked"), { errcode: 5 });
      });
      await childHosts(store, runId, evidence, T0).restart(runId, "exited");
      expect(finish).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally { store.close(); }
  });

  test("a scout hands off its shortening turn without delivering the long report", async () => {
    const { store, runId, taskRef, evidence, wt } = makeFixture("turn", { planner: true });
    try {
      const original = gateway.invokeAgent, invoke = vi.spyOn(gateway, "invokeAgent");
      const controls = { shouldStop: () => false, shouldHandoff: () => false };
      invoke.mockImplementationOnce(original).mockRejectedValueOnce(new RunHostHandedOff(runId, evidence));
      await expect(scout(store, { ...request(taskRef, runId, wt, evidence), ...controls, taskTitle: "Inspect", goal: "Inspect", outOfScope: null,
        agent: async (_, args) => {
          const file = /STANDING-ORDERS-REPORT-[0-9a-f]{16}\.json/.exec(promptOf(args))![0];
          writeFileSync(join(wt, file), JSON.stringify({ title: "Findings", summary: "long ".repeat(1000), report: "## Findings", followUps: [] }));
          return response;
        } })).rejects.toBeInstanceOf(RunHostHandedOff);
      expect(invoke.mock.calls[1]?.[4]).toMatchObject(controls);
    } finally { store.close(); }
  });

  test.each(["standalone", "tick"] as const)("%s stop after repair exit closes the repair", async policy => {
    const { store, taskRef, runId, wt, evidence, sh } = makeFixture("turn", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      const req = request(taskRef, runId, wt, evidence);
      let calls = 0;
      const result = await build(store, { ...req, verify: async () => ({ ...OK, code: 1 }), shouldStop: () => calls === 2, agent: async (_, args) => {
        calls++;
        if (calls === 1) writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
        return response;
      } });
      expect(result).toMatchObject({ ok: false, reason: "stopped" });
      disposeBuildOutcome({ ...req, store, policy, origin: "direct", provider: "claude",
        worktreePath: wt, repo: store.getWorktree(wt)!.repo }, result);
      expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
      expect(sh("show", "HEAD:names.ts")).toContain("new");
      expect(store.getTask("turn")?.state).toBe("queued");
      expect(store.publicationForRun(runId)).toBeNull();
      expect(store.runsFor(taskRef).find(r => r.parentRun === runId)).toMatchObject({ outcome: "failed", reason: "interrupted" });
    } finally { store.close(); }
  });

  test.each([
    ["resumeUnhandedWork", "alive"], ["selfCheckBuild", "alive"], ["selfCheckBuild", "stop"], ["ingestPark", "alive"],
  ] as const)("handoff and restart during %s (%s)", async (turn, mode) => {
    const { store, taskRef, runId, wt, evidence, sh } = makeFixture("turn", { quickCommand: "quick-check", checkLevel: "quick" });
    try {
      if (turn === "resumeUnhandedWork") {
        const parked = store.startRun({ ...request(taskRef, runId, wt, evidence), leaseId: "earlier", ...presented(store, taskRef, "builder") });
        store.finishRun(parked, { outcome: "parked", now: T0 });
        const id = store.saveDecision({ run: parked, urgency: "blocking", recap: "Pick a name", question: "Use the new name?",
          options: [{ id: "yes", label: "Yes", consequence: "Changes names.ts", reversible: true }], recommendation: "yes" }, T0);
        store.answerDecision({ id, choice: "yes", by: "alex", via: "cli", note: "Keep the export" }, T0);
      }
      const hosts = childHosts(store, runId, evidence, T0);
      await expect(build(store, {
        ...request(taskRef, runId, wt, evidence), verify: async () => ({ ...OK, code: 1 }),
        agent: async (_, args) => {
          writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
          if (turn === "selfCheckBuild") writeFileSync(join(wt, doneFrom(promptOf(args))), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
          if (turn === "ingestPark") writeFileSync(join(wt, attemptFile(promptOf(args), "PARK")!), "{broken");
          return response;
        },
      })).rejects.toBeInstanceOf(RunHostHandedOff);
      const child = store.runsFor(taskRef).find(r => r.parentRun === runId)!;
      expect(hosts.launches).toEqual([runId, child.id]);
      expect(hosts.live.size).toBe(1);
      expect([store.getRun(runId)?.outcome, child.outcome]).toEqual([null, null]);
      if (turn === "selfCheckBuild") writeFileSync(join(wt, "draft.ts"), "unfinished repair");
      const head = sh("rev-parse", "HEAD");
      await hosts.restart(child.id, mode);
      if (turn === "selfCheckBuild") expect(readFileSync(join(wt, "draft.ts"), "utf8")).toBe("unfinished repair");
      if (turn === "resumeUnhandedWork") expect(store.answersFor(runId)).toMatchObject([{ choice: "yes", note: "Keep the export" }]);
      expect(sh("rev-parse", "HEAD")).toBe(head);
      expect(readFileSync(join(wt, "names.ts"), "utf8")).toContain("'new'");
      expect(store.getRun(runId)).toMatchObject({ sessionId: "saved-session", outcome: "failed", reason: "interrupted" });
      expect(store.getTask("turn")?.state).toBe("queued");
      expect(store.publicationForRun(runId)).toBeNull();
    } finally { store.close(); }
  });
});
