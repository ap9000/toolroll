import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildHandoffPacket,
  executeTaskHandoff,
  HANDOFF_PACKET_MAX_BYTES,
  previewTaskHandoff,
  renderHandoffPrompt,
  summarizeHandoffPacket,
} from "./agent-handoff.js";
import { agentsLiveOf } from "./agents-live.js";
import { mintApiToken } from "./api-tokens.js";
import { prepareSharedAction } from "./chat-actions.js";
import { declareNewInstallSolo } from "./install-mode.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { executeLeadTool, findLeadTools, LEAD_CORE_TOOLS } from "./lead-tools.js";
import { verifyApproverStanding } from "./principal.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { addStandingDirection } from "./standing-directions.js";
import { openStore, type Store } from "./store.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): { branch: string; sha: string } {
  execFileSync("git", ["init", "-b", "feat/handoff-test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { branch: "feat/handoff-test", sha };
}

function sendHttp(
  port: number,
  path: string,
  method: "GET" | "POST",
  opts: { token?: string; cookie?: string; body?: unknown; form?: URLSearchParams } = {},
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = opts.form !== undefined
      ? opts.form.toString()
      : opts.body !== undefined
        ? JSON.stringify(opts.body)
        : undefined;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          host: `127.0.0.1:${port}`,
          connection: "close",
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.cookie ? { cookie: opts.cookie, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } : {}),
          ...(payload !== undefined
            ? {
                "content-type": opts.form !== undefined ? "application/x-www-form-urlencoded" : "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("buildHandoffPacket & renderHandoffPrompt", () => {
  test("produces deterministic bounded packets (<= 8 KB) and redacts secret-shaped lines", () => {
    const hugeDiff = Array.from({ length: 400 }, (_, i) => `+export const line${i} = "${"x".repeat(60)}";`).join("\n");
    const secretNote = "Keep working on tests.\nANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const packet = buildHandoffPacket({
      fromAgent: "claude",
      toAgent: "codex",
      toModel: "gpt-6-astra",
      branch: "toolroll/task-1",
      headSha: "abcdef1234567890abcdef1234567890abcdef12",
      goal: "Build the handoff engine and verify all edge cases. ".repeat(60),
      standingDirections: Array.from({ length: 25 }, (_, i) => `Rule ${i + 1}: always keep changes deterministic and tested.`),
      changedFiles: Array.from({ length: 80 }, (_, i) => `src/module-${i}.ts`),
      diffStat: "80 files changed, 1200 insertions(+), 300 deletions(-)",
      diffExcerpt: hugeDiff,
      checkSummary: { status: "passed", command: "npm test", summary: "All 42 unit tests passed." },
      priorSummary: "Implemented core builder and validated invariants. ".repeat(40),
      note: secretNote,
      relayChain: ["gemini", "claude"],
    });

    const bytes = Buffer.byteLength(JSON.stringify(packet), "utf8");
    expect(bytes).toBeLessThanOrEqual(HANDOFF_PACKET_MAX_BYTES);
    expect(packet.version).toBe(1);
    expect(packet.fromAgent).toBe("claude");
    expect(packet.toAgent).toBe("codex");
    expect(packet.toModel).toBe("gpt-6-astra");
    expect(packet.relayChain).toEqual(["gemini", "claude", "codex"]);
    expect(packet.note).not.toContain("sk-ant-api03");

    const prompt = renderHandoffPrompt(packet);
    expect(prompt).toContain("[Agent Handoff Packet v1]");
    expect(prompt).toContain("Relay: gemini -> claude -> codex");
    expect(prompt).toContain("branch toolroll/task-1");
    expect(prompt).toContain("Checks: passed (npm test)");
    expect(prompt).not.toContain("sk-ant-api03");

    const summary = summarizeHandoffPacket(packet);
    expect(summary.bytes).toBe(bytes);
    expect(summary.insertions).toBe(1200);
    expect(summary.deletions).toBe(300);
  });
});

describe("task worktree handoff, relay chains, and live tiles", () => {
  test("preserves uncommitted worktree changes across claude -> codex -> gemini handoffs and populates agentsLiveOf tiles", () => {
    const dir = makeTempDir("toolroll-handoff-wt-");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const { branch, sha } = initGitRepo(repoDir);
    // Make an uncommitted edit in the worktree to prove handoff never discards changes.
    const dirtyContent = "export const version = 2;\nexport const handedOff = true;\n";
    writeFileSync(join(repoDir, "app.ts"), dirtyContent, "utf8");
    writeFileSync(join(repoDir, "notes.txt"), "untracked work in progress\n", "utf8");

    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T10:00:00.000Z");
      store.createTask({ id: "t-handoff", title: "Ship handoff engine" }, now);
      const ref = store.refFor("built-in", "t-handoff");
      store.placeTask(ref.id, repoDir, {}, now);
      store.pinTaskAgent(ref.id, "claude", "opus");
      store.setChatConfig(
        { provider: "gemini-subscription", model: "gemini-4-neon", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 },
        "operator",
        now,
      );
      addStandingDirection(store, { scope: "global", text: "Always run unit tests before handoff.", enabled: true }, now);

      // Record a running builder run pointing at this live worktree.
      const leaseId = "lease-handoff-1";
      store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, ?, ?, ?, ?)")
        .run(leaseId, ref.id, "local-mac", now.toISOString(), new Date(now.getTime() + 60_000).toISOString(), now.toISOString());
      store.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, base_revision, worktree, started_at) VALUES (?, ?, ?, 'builder', 'claude', 'opus', ?, ?, ?, ?)")
        .run(ref.id, leaseId, "local-mac", branch, sha, repoDir, now.toISOString());

      const preview = previewTaskHandoff(store, "t-handoff", { now });
      expect(preview).not.toBeNull();
      expect(preview!.currentAgent).toBe("claude");
      expect(preview!.coordinator).toBe("gemini");
      expect(preview!.branch).toBe(branch);
      expect(preview!.worktreeActive).toBe(true);
      expect(preview!.changedFiles).toEqual(expect.arrayContaining(["app.ts", "notes.txt"]));
      expect(preview!.insertions).toBeGreaterThanOrEqual(2);
      expect(preview!.standingDirectionsCount).toBe(1);

      // Hop 1: claude -> codex
      const hop1 = executeTaskHandoff(store, {
        taskId: "t-handoff",
        toAgent: "codex",
        toModel: "gpt-6-astra",
        note: "Harden edge-case tests and verify types.",
        by: "operator",
        now,
      });
      expect(hop1.ok).toBe(true);
      if (!hop1.ok) throw new Error("expected hop1 ok");
      expect(hop1.fromAgent).toBe("claude");
      expect(hop1.toAgent).toBe("codex");
      expect(hop1.toModel).toBe("gpt-6-astra");
      expect(hop1.relayChain).toEqual(["claude", "codex"]);
      expect(hop1.packetSummary.bytes).toBeLessThanOrEqual(HANDOFF_PACKET_MAX_BYTES);

      // Uncommitted changes must still be intact on disk!
      expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toBe(dirtyContent);
      expect(existsSync(join(repoDir, "notes.txt"))).toBe(true);

      // Task ref updated & steering note attached.
      const updatedRef = store.lookupRef("t-handoff")!;
      expect(updatedRef.agentProvider).toBe("codex");
      expect(updatedRef.agentModel).toBe("gpt-6-astra");
      expect(updatedRef.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "codex", model: "gpt-6-astra" });
      const steers = store.listSteerNotes(ref.id);
      expect(steers.length).toBe(1);
      expect(steers[0]!.note).toContain("[Agent Handoff Packet v1]");
      expect(steers[0]!.note).toContain("Harden edge-case tests");

      // Hop 2: codex -> gemini
      const hop2 = executeTaskHandoff(store, {
        taskId: "t-handoff",
        toAgent: "gemini",
        toModel: "gemini-4-neon",
        note: "Final architecture polish.",
        by: "operator",
        now: new Date(now.getTime() + 1_000),
      });
      expect(hop2.ok).toBe(true);
      if (!hop2.ok) throw new Error("expected hop2 ok");
      expect(hop2.relayChain).toEqual(["claude", "codex", "gemini"]);

      // Live tile includes coordinator + relayChain for the TUI Fleet tree.
      const tiles = agentsLiveOf(store, new Date(now.getTime() + 2_000), { canSee: () => true, localRunner: "local-mac" });
      expect(tiles).toHaveLength(1);
      expect(tiles[0]!.coordinator).toBe("gemini");
      expect(tiles[0]!.relayChain).toEqual(["claude", "codex", "gemini"]);
    } finally {
      store.close();
    }
  });
});

describe("HTTP/Engine handoff & universal coordinator endpoints", () => {
  let store: Store;
  let server: Server;
  let port: number;
  let actToken: string;
  let cookie: string;
  let csrf: string;
  let spawnedPrompts: string[] = [];

  async function bootServer(repo: string, opts: { withApiToken?: boolean } = {}) {
    store = openStore(":memory:");
    const now = new Date();
    const op = addApprover(store, "operator", now);
    if (!op.ok) throw new Error("approver failed");
    actToken = "";
    if (opts.withApiToken !== false) {
      const minted = mintApiToken();
      store.createApiToken(
        { id: minted.id, account: "operator", name: "act", secretHash: minted.hash, access: "act", expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "operator" },
        now,
      );
      actToken = minted.token;
    } else {
      declareNewInstallSolo(store, "operator", now);
    }
    spawnedPrompts = [];
    const stateRoot = makeTempDir("toolroll-dc-state-");
    server = createDecisionServer({
      store,
      evidenceRoot: join(stateRoot, "evidence"),
      repo,
      directChatSeams: {
        stateRoot,
        locateBinary: () => "/usr/bin/true",
        prepareClone: ({ clonePath, gitDir }) => {
          mkdirSync(clonePath, { recursive: true });
          mkdirSync(gitDir, { recursive: true });
          return { baseSha: "1".repeat(40), gitDir, configSha256: "2".repeat(64), mainDirtyFiles: [] };
        },
        readDiff: () => ({ changedFiles: ["src/widget.ts"], diffText: "+export const ok = true;\n", dirty: true }),
        spawnTurn: input => {
          spawnedPrompts.push(input.args.at(-1) ?? "");
          return { pid: 999999, pgid: 999999, startIdentity: null };
        },
      },
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    const login = await sendHttp(port, "/login", "POST", { form: new URLSearchParams({ name: "operator", token: op.token }) });
    cookie = login.headers["set-cookie"]!.map(c => c.split(";")[0]!).find(c => c.startsWith("standing-orders_session="))!;
    const page = await sendHttp(port, "/tasks/new", "GET", { cookie });
    csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page.body)![1]!;
  }

  afterEach(async () => {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store?.close();
  });

  test("exposes /api & /engine task handoff preview/execute, /engine/lead/provider, and direct-chat handoff", async () => {
    const repoDir = makeTempDir("toolroll-http-repo-");
    await bootServer(repoDir);
    const now = new Date();
    store.createTask({ id: "t-api-1", title: "API handoff task" }, now);
    const ref = store.refFor("built-in", "t-api-1");
    store.placeTask(ref.id, repoDir, {}, now);
    store.pinTaskAgent(ref.id, "claude", "sonnet");

    // 1. Switch Lead coordinator to Gemini 4 Neon via POST /engine/lead/provider
    const switchLead = await sendHttp(port, "/engine/lead/provider", "POST", {
      token: actToken,
      body: { provider: "gemini", model: "gemini-4-neon" },
    });
    expect(switchLead.status).toBe(200);
    const leadBody = JSON.parse(switchLead.body);
    expect(leadBody).toMatchObject({ ok: true, provider: "gemini-subscription", agent: "gemini", model: "gemini-4-neon" });
    expect(store.getChatConfig()).toMatchObject({ provider: "gemini-subscription", model: "gemini-4-neon" });

    // Reject unknown coordinator provider
    const badLead = await sendHttp(port, "/engine/lead/provider", "POST", {
      token: actToken,
      body: { provider: "nonexistent" },
    });
    expect(badLead.status).toBe(400);

    // 2. Preview handoff via both /api and /engine
    for (const url of ["/api/tasks/t-api-1/handoff-preview", "/engine/tasks/t-api-1/handoff-preview"]) {
      const res = await sendHttp(port, url, "GET", { token: actToken });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body);
      expect(parsed).toMatchObject({ ok: true, taskId: "t-api-1", currentAgent: "claude", coordinator: "gemini" });
      expect(Array.isArray(parsed.readyAgents)).toBe(true);
    }

    // 3. Execute task handoff via POST /engine/tasks/:id/handoff
    const handed = await sendHttp(port, "/engine/tasks/t-api-1/handoff", "POST", {
      token: actToken,
      body: { toAgent: "codex", toModel: "gpt-6-astra", note: "Take over testing." },
    });
    expect(handed.status).toBe(200);
    const handedJson = JSON.parse(handed.body);
    expect(handedJson).toMatchObject({
      ok: true,
      taskId: "t-api-1",
      fromAgent: "claude",
      toAgent: "codex",
      toModel: "gpt-6-astra",
      relayChain: ["claude", "codex"],
    });
    expect(handedJson.packetSummary.bytes).toBeLessThanOrEqual(HANDOFF_PACKET_MAX_BYTES);
  });

  test("hands off a Direct Chat thread in-place on the exact same clone/branch and injects Handoff Packet on next turn", async () => {
    const repoDir = realpathSync(makeTempDir("toolroll-http-dc-repo-"));
    await bootServer(repoDir, { withApiToken: false });

    const req1 = "a".repeat(32);
    const created = await sendHttp(port, "/engine/direct-chats", "POST", {
      cookie,
      form: new URLSearchParams({ csrf, project: repoDir, provider: "claude", model: "opus", request: req1, prompt: "Initial widget implementation" }),
    });
    expect(created.status, created.body).toBe(200);
    const threadId = JSON.parse(created.body).threadId as string;
    // Mark first turn completed so handoff can proceed.
    store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', assistant_text = 'Built widget.ts.' WHERE thread_id = ?").run(threadId);
    const beforeClone = store.handle.prepare("SELECT clone_path, branch FROM direct_chat_thread WHERE id = ?").get(threadId) as { clone_path: string; branch: string };

    const dcHandoff = await sendHttp(port, `/api/direct-chats/${threadId}/handoff`, "POST", {
      cookie,
      body: { csrf, toAgent: "codex", toModel: "gpt-6-astra", note: "Review widget.ts and add unit tests." },
    });
    expect(dcHandoff.status).toBe(200);
    const dcJson = JSON.parse(dcHandoff.body);
    expect(dcJson).toMatchObject({
      ok: true,
      threadId,
      fromAgent: "claude",
      toAgent: "codex",
      toModel: "gpt-6-astra",
      branch: beforeClone.branch,
      relayChain: ["claude", "codex"],
    });

    // Clone path and branch must be identical!
    const afterClone = store.handle.prepare("SELECT clone_path, branch, provider, model_id FROM direct_chat_thread WHERE id = ?").get(threadId) as { clone_path: string; branch: string; provider: string; model_id: string };
    expect(afterClone.clone_path).toBe(beforeClone.clone_path);
    expect(afterClone.branch).toBe(beforeClone.branch);
    expect(afterClone.provider).toBe("codex");
    expect(afterClone.model_id).toBe("gpt-6-astra");

    // Sending the next message must inject the compact Handoff Packet into Codex's prompt!
    const nextTurn = await sendHttp(port, `/engine/direct-chats/${threadId}/messages`, "POST", {
      cookie,
      form: new URLSearchParams({ csrf, request: "b".repeat(32), prompt: "Continue from handoff." }),
    });
    expect(nextTurn.status).toBe(200);
    expect(spawnedPrompts.at(-1)).toContain("[Agent Handoff Packet v1]");
    expect(spawnedPrompts.at(-1)).toContain("Relay: claude -> codex");
    expect(spawnedPrompts.at(-1)).toContain("Review widget.ts and add unit tests.");
  });
});

describe("Lead deferred tools: handoff_task & orchestrate_workflow", () => {
  test("are deferred (0 B core growth), discoverable via find_tools, and execute cleanly when confirmed", () => {
    expect(LEAD_CORE_TOOLS.has("handoff_task")).toBe(false);
    expect(LEAD_CORE_TOOLS.has("orchestrate_workflow")).toBe(false);
    expect(findLeadTools("handoff task to codex").map(t => t.name)).toContain("handoff_task");
    expect(findLeadTools("orchestrate multi-agent workflow").map(t => t.name)).toContain("orchestrate_workflow");

    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T11:00:00.000Z");
      const repo = "/repo/alpha";
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      store.createTask({ id: "t-lead-1", title: "Build auth middleware" }, now);
      const ref = store.refFor("built-in", "t-lead-1");
      store.placeTask(ref.id, repo, {}, now);
      store.pinTaskAgent(ref.id, "claude", "opus");

      const verified = verifyApproverStanding(store, "operator", 1, [repo]);
      if (!verified.ok) throw new Error("verified approver failed");
      const who = verified.who;
      const session = store.mintLeadSession(
        { approver: who.name, approverGeneration: who.generation, credentialKey: "handoff-test", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "handoff-test" },
        now,
      );
      const thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
      const turn = store.openLeadTurn(
        { approver: who.name, session, thread, credentialKey: "handoff-test", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 },
        now,
      );
      if (!turn.ok) throw new Error(`openLeadTurn: ${turn.reason}`);
      const started = store.startLeadTurn(turn.id, now);
      if (!started.ok) throw new Error("startLeadTurn");

      const drafted: Array<{ id: number; kind: string; payload: Record<string, unknown> }> = [];
      const ctx = {
        store,
        who,
        now,
        step: 2,
        readDecisions: new Map(),
        searchedMemory: new Map([["*", 1]]),
        checkedCapabilities: new Map([[repo, 1]]),
        draft: (kind: "action", payload: Record<string, unknown>) => {
          const id = store.draftLeadProposal(
            { thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest },
            now,
          );
          if (id !== null) drafted.push({ id, kind, payload });
          return id;
        },
      };

      // 1. handoff_task drafts a confirmable card
      const handoffRes = executeLeadTool(ctx, "handoff_task", { task: "t-lead-1", toAgent: "codex", toModel: "gpt-6-astra", note: "Audit middleware" });
      expect(handoffRes.ok, JSON.stringify(handoffRes)).toBe(true);
      expect(drafted).toHaveLength(1);

      // 2. orchestrate_workflow drafts a multi-stage sequential card
      const wfRes = executeLeadTool(ctx, "orchestrate_workflow", {
        repo: "r1",
        title: "Build & harden billing API",
        mode: "sequential",
        goal: "Ship billing API with full test coverage.",
        steps: [
          { title: "Implement billing endpoints", agent: "claude", model: "opus", role: "build", instructions: "Implement billing endpoints and migrations." },
          { title: "Review & harden billing tests", agent: "codex", model: "gpt-6-astra", role: "review", instructions: "Review endpoints and add edge-case tests.", handoffFromPrevious: true },
        ],
      });
      expect(wfRes.ok, JSON.stringify(wfRes)).toBe(true);
      expect(drafted).toHaveLength(2);

      // Finish turn so both drafted proposals become pending for human confirmation.
      store.finalizeLeadTurn(
        turn.id,
        started.generation,
        { state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10, message: { text: "Ready to confirm.", activity: "" } },
        now,
      );

      const exec1 = confirmLeadProposal(store, who, drafted[0]!.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(exec1.ok, JSON.stringify(exec1)).toBe(true);
      expect(store.lookupRef("t-lead-1")?.agentProvider).toBe("codex");

      const wfPayload = drafted[1]!.payload;
      const action2 = prepareSharedAction(store, who, "workflow_orchestrate", wfPayload["request"] as Record<string, unknown>, undefined, now);
      expect(action2.terms.join("\n")).toContain("Stage 1: claude");
      expect(action2.terms.join("\n")).toContain("Stage 2: codex");
      const exec2 = confirmLeadProposal(store, who, drafted[1]!.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(exec2.ok, JSON.stringify(exec2)).toBe(true);
      const allTasks = store.listTasks();
      const stage1 = allTasks.find(t => t.title === "Implement billing endpoints");
      const stage2 = allTasks.find(t => t.title === "Review & harden billing tests");
      expect(stage1).toBeDefined();
      expect(stage2).toBeDefined();
      expect(store.lookupRef(stage1!.id)?.agentProvider).toBe("claude");
      expect(store.lookupRef(stage2!.id)?.agentProvider).toBe("codex");
      expect(store.blockers(stage2!.id)).toContain(stage1!.id);
    } finally {
      store.close();
    }
  });
});
