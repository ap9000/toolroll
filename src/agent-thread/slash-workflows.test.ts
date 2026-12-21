import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { addApprover } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { verifyApproverStanding } from "../principal.js";
import { mintSharedActionReview } from "../chat-actions.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost } from "./direct-host.js";
import { buildDirectChatSlashCatalog } from "./slash-commands.js";
import { workflowSlashRequest } from "./slash-workflows.js";

describe("/swarm, /goal and /loop parsing", () => {
  const thread = { id: "a".repeat(32), repo: "/repo" };
  test("/swarm takes a brief and one item per line, bullets, or pipes", () => {
    const lines = workflowSlashRequest("swarm", "Fix lint\n- src/a.ts\n- src/b.ts", thread);
    expect(lines.ok).toBe(true);
    if (lines.ok) expect(lines.input["items"]).toEqual([{ title: "src/a.ts", item: "src/a.ts" }, { title: "src/b.ts", item: "src/b.ts" }]);
    const plain = workflowSlashRequest("swarm", "Fix lint\nsrc/a.ts\nsrc/b.ts", thread);
    if (plain.ok) expect(plain.input["brief"]).toBe("Fix lint");
    const pipes = workflowSlashRequest("swarm", "Fix lint | a | b | c", thread);
    if (pipes.ok) expect((pipes.input["items"] as unknown[]).length).toBe(3);
  });
  test("/swarm refuses fewer than two items, more than twenty, and an empty brief", () => {
    expect(workflowSlashRequest("swarm", "", thread).ok).toBe(false);
    expect(workflowSlashRequest("swarm", "only a brief", thread).ok).toBe(false);
    expect(workflowSlashRequest("swarm", "brief\none", thread).ok).toBe(false);
    const many = ["brief", ...Array.from({ length: 21 }, (_, i) => "item " + String(i))].join("\n");
    expect(workflowSlashRequest("swarm", many, thread).ok).toBe(false);
  });
  test("/goal needs an objective and asks for the planner", () => {
    expect(workflowSlashRequest("goal", "", thread).ok).toBe(false);
    const goal = workflowSlashRequest("goal", "Add a dark mode toggle", thread);
    expect(goal.ok && goal.operation).toBe("direct_chat_promote");
    if (goal.ok) expect(goal.input).toMatchObject({ goal: "Add a dark mode toggle", planning: "required", chat: thread.id });
  });
  test("/loop reads schedules in words or as stored, and needs a prompt", () => {
    const every = workflowSlashRequest("loop", "every 2 hours | check the build", thread);
    expect(every.ok && every.operation).toBe("flow_create");
    if (every.ok) expect(every.input["trigger"]).toMatchObject({ kind: "schedule", schedule: "every:120" });
    const bare = workflowSlashRequest("loop", "daily 09:00 triage issues", thread);
    if (bare.ok) { expect(bare.input["trigger"]).toMatchObject({ schedule: "daily:09:00" }); expect(bare.summary).toContain("daily at 09:00"); }
    const stored = workflowSlashRequest("loop", "every:30 | ping", thread);
    if (stored.ok) expect(stored.input["trigger"]).toMatchObject({ schedule: "every:30" });
    expect(workflowSlashRequest("loop", "sometimes | ping", thread).ok).toBe(false);
    expect(workflowSlashRequest("loop", "every 2 hours", thread).ok).toBe(false);
    expect(workflowSlashRequest("loop", "", thread).ok).toBe(false);
  });
  test("the / menu lists the three workflow commands", () => {
    const names = buildDirectChatSlashCatalog({ provider: "claude" }).map(c => c.name);
    expect(names).toEqual(expect.arrayContaining(["swarm", "goal", "loop"]));
  });
});

describe("Direct Chat workflow slash commands only propose approval cards", () => {
  const dirs: string[] = [];
  afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

  function setup() {
    const root = mkTempDir(dirs, "dc-workflows-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    if (!addApprover(store, "alex", new Date()).ok) throw new Error("fixture");
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "claude-opus-5-5", "test", new Date());
    const custody = new FakeCustody();
    const spawned: string[][] = [];
    let pidSeq = 500;
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true, stateRoot: join(root, "state"), custody, bootId: () => "boot-wf", locateBinary: () => "/fake/agent",
      spawnTurn: i => { spawned.push(i.args); const pid = fakePid(pidSeq++); custody.add(pid, pid, "s-" + String(pidSeq)); return { pid, pgid: pid, startIdentity: "s-" + String(pidSeq) }; },
    });
    return { root, repo, store, spawned, host };
  }

  function openLead(store: Store, repo: string) {
    const verified = verifyApproverStanding(store, "alex", 1, [repo]);
    if (!verified.ok) throw new Error("verified");
    const who = verified.who, now = new Date();
    const session = store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: "wf-test", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "wf" }, now);
    const thread = store.openLeadThread("alex", who.ceilingDigest, now).thread.id;
    return { who, session, thread };
  }

  const count = (store: Store, table: string) => Number((store.handle.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number }).n);

  async function chat(host: DirectChatHost, repo: string) {
    const created = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo, provider: "claude", modelId: "opus", prompt: "Start" });
    if (!created.ok) throw new Error(created.error);
    host.stopThread("alex", created.thread.id);
    return created.thread.id;
  }

  test("with no Lead conversation open, nothing is proposed and nothing starts", async () => {
    const { repo, store, spawned, host } = setup();
    try {
      const id = await chat(host, repo);
      const before = spawned.length;
      const res = await host.sendMessage({ owner: "alex", threadId: id, requestId: "2".repeat(32), prompt: "/goal Add dark mode" });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.turn.assistantText).toContain("No approval card was made");
      expect(count(store, "lead_proposal")).toBe(0);
      expect(spawned.length).toBe(before);
    } finally { host.close(); store.close(); }
  });

  test("/swarm, /goal and /loop each place a pending card that waits for the person's yes", async () => {
    const { repo, store, spawned, host } = setup();
    try {
      const lead = openLead(store, repo);
      const id = await chat(host, repo);
      const before = spawned.length;
      const tasks = count(store, "task"), flows = count(store, "flow");
      const sends: [string, string, string][] = [
        ["3".repeat(32), "/swarm Fix lint\n- src/a.ts\n- src/b.ts", "sweep_file"],
        ["4".repeat(32), "/goal Add a dark mode toggle", "direct_chat_promote"],
        ["5".repeat(32), "/loop every 2 hours | check the build", "flow_create"],
      ];
      for (const [requestId, prompt, operation] of sends) {
        const res = await host.sendMessage({ owner: "alex", threadId: id, requestId, prompt });
        expect(res.ok).toBe(true);
        if (!res.ok) continue;
        const match = /\/chat\/action\/(\d+)/.exec(res.turn.assistantText);
        expect(match, res.turn.assistantText).not.toBeNull();
        expect(res.turn.assistantText).toContain("Nothing runs until you review and confirm");
        const proposal = store.getLeadProposal(Number(match![1]))!;
        expect(proposal.state).toBe("pending");
        expect((proposal.payload as { operation: string }).operation).toBe(operation);
        // The existing review screen can open it: it is a real, current card.
        expect(mintSharedActionReview(store, lead.who, proposal.id, repo, new Date()).payload.operation).toBe(operation);
      }
      expect(count(store, "lead_proposal")).toBe(3);
      // Nothing was filed, scheduled or run.
      expect(count(store, "task")).toBe(tasks);
      expect(count(store, "flow")).toBe(flows);
      expect(count(store, "lead_sweep")).toBe(0);
      expect(spawned.length).toBe(before);
      // A retry with the same request id returns the same turn and places no second card.
      const retry = await host.sendMessage({ owner: "alex", threadId: id, requestId: "3".repeat(32), prompt: "/swarm Fix lint\n- src/a.ts\n- src/b.ts" });
      expect(retry.ok && retry.created).toBe(false);
      expect(count(store, "lead_proposal")).toBe(3);
    } finally { host.close(); store.close(); }
  });

  test("invalid workflow commands are refused with usage and place no card", async () => {
    const { repo, store, host } = setup();
    try {
      openLead(store, repo);
      const id = await chat(host, repo);
      for (const [n, prompt] of [["6", "/swarm only brief"], ["7", "/goal"], ["8", "/loop whenever | x"]] as const) {
        const res = await host.sendMessage({ owner: "alex", threadId: id, requestId: n.repeat(32), prompt });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.status).toBe(400);
      }
      expect(count(store, "lead_proposal")).toBe(0);
    } finally { host.close(); store.close(); }
  });
});
