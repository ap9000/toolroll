import { createHash } from "node:crypto";
import { noteFrom } from "./steer-from.js";
import { asTokenRequest } from "./remote-run.js";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withActor } from "./actor.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildHandoffBrief,
  executeTaskHandoff,
  extractHandoffIntent,
  HANDOFF_BRIEF_MAX_BYTES,
  handoffBriefForTask,
  handoffIntentDigest,
  parseHandoffIntentInput,
  persistTaskHandoffIntent,
  previewTaskHandoff,
  renderHandoffBrief,
  summarizeHandoffBrief,
  taskHandoffBriefForAgent,
} from "./agent-handoff.js";
import { fenceFor, macosFenceAvailable, runFolders, sandboxedSpawn, writeAllowlist } from "./agent-fence.js";
import { agentsLiveOf } from "./agents-live.js";
import { mintApiToken } from "./api-tokens.js";
import { build } from "./builder.js";
import { run } from "./exec.js";
import * as invocation from "./invoke.js";
import { prepareSharedAction } from "./chat-actions.js";
import { acquire } from "./claim.js";
import { readTaskHandoffBrief, saveTaskHandoffBrief } from "./handoff-relay.js";
import { declareNewInstallSolo } from "./install-mode.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { executeLeadTool, findLeadTools, LEAD_CORE_TOOLS } from "./lead-tools.js";
import { verifyApproverStanding } from "./principal.js";
import { register } from "./runner.js";
import {
  createRunHostDir,
  readRunAdoptionContext,
  RUN_HOST_PROTOCOL_VERSION,
  runHostExitPath,
  runHostSpecPath,
  writeRunAdoptionContext,
  writeRunHostRecord,
  type RunAdoptionContext,
  type RunHostRecord,
} from "./run-host.js";
import { realProcessProbe } from "./runner-process.js";
import { addApprover, approve, propose } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { leadProposalCardData } from "./server/chat-projection.js";
import { addStandingDirection } from "./standing-directions.js";
import { openStore, type LeadProposalKind, type Store } from "./store.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";

const tempDirs: string[] = [];

/** Codex and Gemini configured as builders (the strong and light tiers): the targets a handoff may pick. */
function configureBuilders(store: Store, now: Date): void {
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "claude-opus-5-5", "test", now);
  store.setPhaseTierConfig("installation", "build", "strong", "codex", "gpt-6-astra", "test", now);
  store.setPhaseTierConfig("installation", "build", "light", "gemini", "gemini-4-neon", "test", now);
}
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

describe("buildHandoffBrief & renderHandoffBrief (v2)", () => {
  test("produces deterministic bounded briefs (<= 8 KB), renders user words FIRST from one host template, enforces investigate no-edits, scrubs secrets, and rejects pasted contents in refs", () => {
    const secretState = "Keep working on tests.\nANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const brief = buildHandoffBrief({
      userWords: "Don't touch billing; just trace why retries loop on 500s.",
      objective: "Investigate retry loop on HTTP 500 responses. ".repeat(40),
      mode: "investigate",
      acceptance: ["Identify root cause with file:line citations", "Confirm zero code edits"],
      constraints: Array.from({ length: 25 }, (_, i) => `Rule ${i + 1}: always keep changes deterministic and tested.`),
      decisions: [{ what: "Use exponential backoff", why: "operator chose option A" }],
      rejected: [{ approach: "Immediate tight retry loop", why: "caused thundering herd in run #12" }],
      relevantFiles: Array.from({ length: 50 }, (_, i) => ({ path: `src/module-${i}.ts`, why: "related retry path" })),
      currentState: `${secretState}\n${"Current state details. ".repeat(120)}`,
      boundaries: { ownsPaths: ["src/retry.ts"], doNotTouch: ["src/billing/**"] },
      budget: { minutes: 20, effort: "high" },
      base: { branch: "toolroll/task-1", sha: "abcdef1234567890abcdef1234567890abcdef12" },
      refs: [
        "src/retry.ts",
        "/r/42",
        "task:t-0",
        "../secret.env",
        "const pastedCode = 'not a path';\nconsole.log(pastedCode);",
        "evidence/repro.log",
      ],
    });

    const bytes = Buffer.byteLength(JSON.stringify(brief), "utf8");
    expect(bytes).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_BYTES);
    expect(brief.version).toBe(2);
    expect(brief.outputFormat).toBe("HandoffResult");
    expect(brief.userWords).toBe("Don't touch billing; just trace why retries loop on 500s.");
    expect(brief.mode).toBe("investigate");
    expect(brief.boundaries).toEqual({ ownsPaths: ["src/retry.ts"], doNotTouch: ["src/billing/**"] });
    expect(brief.budget).toEqual({ minutes: 20, effort: "high" });
    expect(brief.refs).toEqual(["src/retry.ts", "/r/42", "task:t-0", "evidence/repro.log"]);
    expect(brief.currentState).not.toContain("sk-ant-api03");

    const rendered = renderHandoffBrief(brief, {
      fromAgent: "claude",
      toAgent: "codex",
      toModel: "gpt-6-astra",
      relayChain: ["gemini", "claude", "codex"],
    });
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_BYTES);
    expect(rendered).toContain("[Handoff Brief v2 · mode: investigate]");
    expect(rendered).toContain("User words: Don't touch billing; just trace why retries loop on 500s.");
    expect(rendered).toContain("Mode rule: investigate — read-only. Do not edit files or commit changes.");
    expect(rendered.indexOf("User words:")).toBeLessThan(rendered.indexOf("Objective:"));
    expect(rendered).toContain("Relay: gemini -> claude -> codex (from claude to codex (gpt-6-astra))");
    expect(rendered).toContain("branch toolroll/task-1");
    expect(rendered).toContain("do not touch: src/billing/**");
    expect(rendered).not.toContain("sk-ant-api03");

    // Plain words that only look like a credential stay; a real one is masked where it stands.
    const wordsOf = (objective: string) => buildHandoffBrief({ userWords: null, objective, mode: "build" }).objective;
    for (const plain of ["If there is none, add a basic checkout page with a total.", "Every list must pass: each item shows its price.", "Explain the bearer identity and the remote-oauth: OAuth step."]) expect(wordsOf(plain)).toBe(plain);
    expect(wordsOf("Call it with Authorization: Bearer abcdefghij1234 and retry")).toBe("Call it with Authorization: [hidden]");
    expect(wordsOf('Send Authorization: Digest username="bob", response="opensesame"')).toBe("Send Authorization: [hidden]");
    expect(wordsOf("Set password=\"two plain words\" then token=opensesame and run")).toBe("Set password=[hidden] then token=[hidden] and run");
    expect(wordsOf("Cookie: session=opensesame; theme=dark")).toBe("Cookie: [hidden]");
    expect(wordsOf("Set password=open&sesame now")).toBe("Set password=[hidden] now");
    for (const name of ["GITHUB_TOKEN", "DB_PASS", "my.secret"]) expect(wordsOf(`Run ${name}=opensesame npm test`)).toBe(`Run ${name}=[hidden] npm test`);
    for (const name of ["sig", "signature", "pwd", "code", "refresh_token", "session", "X-Amz-Signature"]) expect(wordsOf(`See https://x.test/a?${name}=plainwords&page=2`)).toBe(`See https://x.test/a?${name}=[hidden]&page=2`);
    expect(wordsOf('Use #DB_PASSWORD="two plain words" and &&DB_PASS=\'two plain words\' now')).toBe("Use #DB_PASSWORD=[hidden] and &&DB_PASS=[hidden] now");
    expect(wordsOf(`See https://x.test/a?token=""opensesame and https://x.test/a?sig='ab'plainwords`)).toBe("See https://x.test/a?token=[hidden] and https://x.test/a?sig=[hidden]");
    expect(wordsOf("The password: opensesame works")).toBe("The password: [hidden] works");
    expect(wordsOf('Read {"token":"opensesame"} first')).toBe('Read {"token":[hidden]} first');
    expect(wordsOf("Use Bearer abcdefghijklmnop here")).toBe("Use Bearer [hidden] here");
    expect(wordsOf("Set DB_PASSWORD=hunter2 before npm start")).toBe("Set DB_PASSWORD=[hidden] before npm start");
    expect(wordsOf("Fetch https://host/x?token=opensesame now")).toBe("Fetch https://host/x?token=[hidden] now");
    for (const secret of ["fetch https://bob:swordfish@host/x now", "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 here", "-----BEGIN PRIVATE KEY-----"]) expect(wordsOf(secret)).toBe("[a line was hidden]");

    // null userWords is rendered explicitly as "User words: none".
    const noWords = buildHandoffBrief({ userWords: null, objective: "Run nightly cleanup", mode: "fix" });
    expect(noWords.userWords).toBeNull();
    expect(renderHandoffBrief(noWords)).toContain("User words: none");

    const summary = summarizeHandoffBrief(brief, {
      diffStat: "80 files changed, 1200 insertions(+), 300 deletions(-)",
      relayChain: ["gemini", "claude", "codex"],
    });
    expect(summary.bytes).toBe(bytes);
    expect(summary.mode).toBe("investigate");
    expect(summary.insertions).toBe(1200);
    expect(summary.deletions).toBe(300);
  });
});

describe("task worktree handoff, relay chains, and live tiles", () => {
  test("preserves uncommitted worktree changes across claude -> codex -> antigravity handoffs and populates agentsLiveOf tiles", () => {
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
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver failed");
      store.setChatConfig(
        { provider: "gemini-subscription", model: "gemini-4-neon", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 },
        "operator",
        now,
      );
      addStandingDirection(store, { scope: "global", text: "Always run unit tests before handoff.", enabled: true, by: "person" }, now);
      configureBuilders(store, now);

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

      // The preview offers exactly the configured builders, each with the model a handoff uses.
      expect(preview!.readyAgents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "codex", model: "gpt-6-astra" }),
        expect.objectContaining({ id: "antigravity", model: "gemini-4-neon" }),
      ]));
      expect(preview!.readyAgents.map(one => one.id)).not.toContain("pi");

      // Off this computer, a running task isn't switched under its run: the person is told what to do.
      const spawn = childProcess.spawnSync;
      const transactions: boolean[] = [];
      const observer = vi.spyOn(childProcess, "spawnSync").mockImplementation(((...args: Parameters<typeof spawn>) => {
        transactions.push((store.handle as { isTransaction?: boolean }).isTransaction === true);
        return spawn(...args);
      }) as typeof spawn);
      syncBuiltinESMExports();
      let whileRunning;
      try {
        whileRunning = asTokenRequest(() => executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "codex", by: "operator", now }), "operator");
      } finally {
        observer.mockRestore();
        syncBuiltinESMExports();
      }
      expect(transactions.length).toBeGreaterThan(0);
      expect.soft(transactions).not.toContain(true);
      expect(whileRunning).toMatchObject({ ok: false, reason: "running" });
      expect(store.listSteerNotes(ref.id)).toHaveLength(0);
      // The run lets the task go.
      store.handle.prepare("DELETE FROM claim WHERE task_ref = ?").run(ref.id);

      // An agent that isn't set up to build here (Pi, Grok) is refused in words, and nothing changes.
      expect(executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "pi", by: "operator", now })).toMatchObject({ ok: false, reason: "not-configured" });
      const unset = executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "grok", by: "operator", now });
      expect(unset).toMatchObject({ ok: false, reason: "not-configured" });
      if (!unset.ok) expect(unset.error).toContain("Settings → Models");
      expect(executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "codex", toModel: "gpt-1", by: "operator", now })).toMatchObject({ ok: false, reason: "invalid-model" });
      // A flow's pin wins over any handoff, so the handoff says so instead of seeming to work.
      store.pinTaskAgent(ref.id, "claude", "claude-opus-5-5");
      expect(executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "codex", by: "operator", now })).toMatchObject({ ok: false, reason: "pinned" });
      store.handle.prepare("UPDATE task_ref SET agent_provider = NULL, agent_model = NULL WHERE id = ?").run(ref.id);

      const checked: boolean[] = [];
      const before = readTaskHandoffBrief(store, "t-handoff");
      const denied = asTokenRequest(() => executeTaskHandoff(store, {
        taskId: "t-handoff", toAgent: "codex", by: "operator", now, note: "Check again.",
        revalidate: () => {
          const writing = (store.handle as { isTransaction?: boolean }).isTransaction === true;
          checked.push(writing);
          return !writing;
        },
      }), "operator");
      expect.soft(checked).toEqual([false, true]);
      expect(denied).toMatchObject({ ok: false, status: 403 });
      expect(readTaskHandoffBrief(store, "t-handoff")).toEqual(before);
      expect(store.listSteerNotes(ref.id)).toEqual([]);

      // Hop 1: claude -> codex
      const hop1 = executeTaskHandoff(store, {
        taskId: "t-handoff",
        toAgent: "codex",
        toModel: "gpt-6-astra",
        note: "Harden edge-case tests and verify types.",
        by: "operator",
        now,
      });
      expect(hop1, JSON.stringify(hop1).slice(0, 400)).toMatchObject({ ok: true });
      if (!hop1.ok) throw new Error("expected hop1 ok");
      expect(hop1.fromAgent).toBe("claude");
      expect(hop1.toAgent).toBe("codex");
      expect(hop1.toModel).toBe("gpt-6-astra");
      expect(hop1.relayChain).toEqual(["claude", "codex"]);
      expect(hop1.state).toBe("switched");
      expect(hop1.words).toContain("Codex (gpt-6-astra) is the builder now");
      expect(hop1.briefSummary.bytes).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_BYTES);

      // Uncommitted changes must still be intact on disk!
      expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toBe(dirtyContent);
      expect(existsSync(join(repoDir, "notes.txt"))).toBe(true);

      // Task ref updated & steering note attached using HandoffBrief v2 host template.
      const updatedRef = store.lookupRef("t-handoff")!;
      expect(updatedRef.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "codex", model: "gpt-6-astra" });
      const steers = store.listSteerNotes(ref.id);
      expect(steers.length).toBe(1);
      expect(steers[0]!.note).toContain("[Handoff Brief v2 · mode: build]");
      expect(steers[0]!.note).toContain("User words:");
      expect(steers[0]!.note).toContain("Harden edge-case tests");

      // Handing it to the builder it already has changes nothing, and says so; the preview doesn't offer it.
      expect(executeTaskHandoff(store, { taskId: "t-handoff", toAgent: "codex", by: "operator", now })).toMatchObject({ ok: false, error: "Codex (gpt-6-astra) is already this task's builder." });
      expect(previewTaskHandoff(store, "t-handoff", { now })!.readyAgents.map(one => one.id)).not.toContain("codex");
      expect(store.listSteerNotes(ref.id)).toHaveLength(1);

      // Hop 2: codex -> antigravity, no model named: the configured one is used.
      const hop2 = withActor({ account: "operator", lead: true }, () => executeTaskHandoff(store, {
        taskId: "t-handoff",
        toAgent: "antigravity",
        note: "Final architecture polish.",
        by: "operator",
        now: new Date(now.getTime() + 1_000),
      }));
      expect(store.listSteerNotes(ref.id).find(one => one.note.includes("Final architecture polish."))?.author).toBe("lead for operator");
      expect(hop2.ok).toBe(true);
      if (!hop2.ok) throw new Error("expected hop2 ok");
      expect(hop2.relayChain).toEqual(["claude", "codex", "antigravity"]);
      expect(hop2.toModel).toBe("gemini-4-neon");
      expect(store.lookupRef("t-handoff")!.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });

      // A build-controlled config must never execute on the host during a handoff preview.
      const marker = join(dir, "fsmonitor-ran");
      const config = join(repoDir, ".git", "config");
      const original = readFileSync(config, "utf8");
      writeFileSync(config, `${original}\n[core]\nfsmonitor = "touch '${marker}'"\n`);
      try {
        expect(previewTaskHandoff(store, "t-handoff", { now })?.worktreeActive).toBe(false);
        expect(existsSync(marker)).toBe(false);
      } finally { writeFileSync(config, original); }

      // A new run takes the task again.
      store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 2, ?, ?, ?, ?)")
        .run(leaseId, ref.id, "local-mac", now.toISOString(), new Date(now.getTime() + 60_000).toISOString(), now.toISOString());

      // Live tile includes coordinator + relayChain for the TUI Fleet tree.
      const tiles = agentsLiveOf(store, new Date(now.getTime() + 2_000), { canSee: () => true, localRunner: "local-mac" });
      expect(tiles).toHaveLength(1);
      expect(tiles[0]!.coordinator).toBe("gemini");
      expect(tiles[0]!.relayChain).toEqual(["claude", "codex", "antigravity"]);
    } finally {
      store.close();
    }
  });
});

describe("Pi builds tasks: a handoff target once it is set up to build", () => {
  test("Pi configured as a builder is offered with its exact model, and a handoff to it is judged like any builder's", () => {
    const repoDir = makeTempDir("so-handoff-pi-");
    const { branch, sha } = initGitRepo(repoDir);
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T10:00:00.000Z");
      store.createTask({ id: "t-pi", title: "Hand a task to Pi" }, now);
      const ref = store.refFor("built-in", "t-pi");
      store.placeTask(ref.id, repoDir, {}, now);
      for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "claude-opus-5-5", "test", now);
      // The database takes Pi in a build role's configuration (v196).
      store.setPhaseTierConfig("installation", "build", "light", "pi", "anthropic/claude-sonnet-4-5", "test", now);
      store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, ?, ?, ?, ?)")
        .run("lease-pi", ref.id, "local-mac", now.toISOString(), new Date(now.getTime() + 60_000).toISOString(), now.toISOString());
      store.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, base_revision, worktree, started_at) VALUES (?, ?, ?, 'builder', 'claude', 'opus', ?, ?, ?, ?)")
        .run(ref.id, "lease-pi", "local-mac", branch, sha, repoDir, now.toISOString());
      expect(previewTaskHandoff(store, "t-pi", { now })!.readyAgents).toEqual(expect.arrayContaining([expect.objectContaining({ id: "pi", name: "Pi", model: "anthropic/claude-sonnet-4-5" })]));
      // Accepted as a target: refused only for what any builder would be (the task is running off this computer).
      expect(executeTaskHandoff(store, { taskId: "t-pi", toAgent: "pi", by: "operator", now })).toMatchObject({ ok: false, reason: "running" });
      // The chat card takes Pi as an agent it can hand a task to (it named Pi as one it can't, before).
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      const verified = verifyApproverStanding(store, "operator", 1, [repoDir]);
      if (!verified.ok) throw new Error("verified approver failed");
      const card = prepareSharedAction(store, verified.who, "task_handoff", { task: "t-pi", toAgent: "pi" }, undefined, now);
      expect(card.title).toBe("Hand off t-pi to pi");
    } finally {
      store.close();
    }
  });
});

describe("the packet's check status", () => {
  test("a finished build without a passing check is never reported as passed", () => {
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T10:00:00.000Z");
      store.createTask({ id: "t-checks", title: "Checks honesty" }, now);
      const ref = store.refFor("built-in", "t-checks");
      store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES ('l-c', ?, 1, 'r', ?, ?, ?)")
        .run(ref.id, now.toISOString(), now.toISOString(), now.toISOString());
      store.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, worktree, started_at, finished_at, outcome) VALUES (?, 'l-c', 'r', 'builder', 'claude', 'opus', 'b', '/nowhere', ?, ?, 'built')")
        .run(ref.id, now.toISOString(), now.toISOString());
      const preview = previewTaskHandoff(store, "t-checks", { now });
      expect(preview!.checkStatus).toBe("none");
      expect(preview!.checkSummary.command).toBeNull();
      expect(preview!.checkSummary.summary).toContain("no passing check is recorded");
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

  async function bootServer(repo: string, opts: { withApiToken?: boolean; alsoRepos?: string[] } = {}) {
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
      ...(opts.alsoRepos === undefined ? { repo } : { repos: [repo, ...opts.alsoRepos] }),
      // Placeholder API keys, so paid leads are choices here (nothing is ever called).
      chatEnv: { OPENROUTER_API_KEY: "test-openrouter-placeholder", ANTHROPIC_API_KEY: "test-anthropic-placeholder" },
      directChatSeams: {
        stateRoot,
        locateBinary: () => "/usr/bin/true",
        prepareClone: ({ clonePath, gitDir }) => {
          mkdirSync(clonePath, { recursive: true });
          mkdirSync(gitDir, { recursive: true });
          return { baseSha: "1".repeat(40), gitDir, configSha256: "2".repeat(64), mainDirtyFiles: [] };
        },
        readDiff: () => ({ changedFiles: ["src/widget.ts"], diffText: "+export const ok = true;\n", dirty: true }),
        testOnlyInProcessLaunch: true,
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

  test("a token limited to another project can't see, preview or hand off a task here (refused before the handler)", async () => {
    const repoDir = makeTempDir("toolroll-http-limit-");
    const elsewhere = makeTempDir("toolroll-http-elsewhere-");
    await bootServer(repoDir, { alsoRepos: [elsewhere] });
    const now = new Date();
    store.createTask({ id: "t-limit", title: "Limited" }, now);
    store.placeTask(store.refFor("built-in", "t-limit").id, repoDir, {}, now);
    store.createTask({ id: "t-elsewhere", title: "Elsewhere" }, now);
    store.placeTask(store.refFor("built-in", "t-elsewhere").id, elsewhere, {}, now);
    configureBuilders(store, now);
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account: "operator", name: "other-project", secretHash: minted.hash, access: "act", expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "operator", projects: [elsewhere] }, now);
    for (const url of ["/api/tasks/t-limit/handoff-preview", "/engine/tasks/t-limit/handoff-preview", "/api/tasks/t-limit/overview", "/engine/tasks/t-limit/overview"]) {
      // A project-limited token signs in only where its limit travels with it (the remote CLI and MCP): here it is nobody.
      const refused = await sendHttp(port, url, "GET", { token: minted.token });
      expect(refused.status, url).not.toBe(200);
      expect(refused.body, url).not.toContain("t-limit");
      // The account's own unlimited token still sees it.
      expect((await sendHttp(port, url, "GET", { token: actToken })).status, url).toBe(200);
    }
    for (const url of ["/api/tasks/t-limit/handoff", "/engine/tasks/t-limit/handoff"]) {
      const res = await sendHttp(port, url, "POST", { token: minted.token, body: { toAgent: "codex" } });
      expect(res.status, url).not.toBe(200);
    }
    expect(store.listSteerNotes(store.refFor("built-in", "t-limit").id)).toHaveLength(0);
  });

  test("exposes /api & /engine task handoff preview/execute, /engine/lead/provider, and direct-chat handoff", async () => {
    const repoDir = makeTempDir("toolroll-http-repo-");
    await bootServer(repoDir);
    const now = new Date();
    store.createTask({ id: "t-api-1", title: "API handoff task" }, now);
    const ref = store.refFor("built-in", "t-api-1");
    store.placeTask(ref.id, repoDir, {}, now);
    configureBuilders(store, now);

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
      expect(parsed.readyAgents).toEqual(expect.arrayContaining([expect.objectContaining({ id: "codex", name: "Codex", model: "gpt-6-astra" })]));
      expect(parsed.fromAgent).toBe("claude");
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
      state: "switched",
    });
    expect(handedJson.message).toContain("Codex (gpt-6-astra) is the builder now");
    expect(handedJson.briefSummary.bytes).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_BYTES);
    expect(handedJson.brief.version).toBe(2);
  });

  test("switching the lead to a paid provider keeps the weekly cap already set, and says the price and cap", async () => {
    await bootServer(makeTempDir("toolroll-http-cap-"));
    const now = new Date();
    store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 1_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "operator", now);
    const answer = await sendHttp(port, "/settings/lead/on", "POST", { cookie, form: new URLSearchParams({ csrf, agent: "openrouter", return: "/chat" }) });
    expect(answer.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "openrouter-api", weeklyCeilingMicrousd: 1_000_000 });
    expect(decodeURIComponent(String(answer.headers.location))).toContain("up to $1 a week");

    // The JSON door says the same, and never raises a cap either.
    const viaEngine = await sendHttp(port, "/engine/lead/provider", "POST", { token: actToken, body: { provider: "openrouter", model: "anthropic/claude-sonnet-5" } });
    expect(viaEngine.status).toBe(200);
    expect(JSON.parse(viaEngine.body).message).toContain("up to $1 a week");
    expect(store.getChatConfig()?.weeklyCeilingMicrousd).toBe(1_000_000);
  });

  test("switching lead provider in Settings uses live catalog prices from model_seen rather than the compiled fallback table", async () => {
    await bootServer(makeTempDir("toolroll-http-live-price-"));
    const now = new Date().toISOString();
    // Seed live catalog prices that differ from the compiled fallback table (and include a live-only model with no fallback row).
    const insert = store.handle.prepare(
      `INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, 200000, 1, ?, ?, ?)`,
    );
    insert.run("claude", "claude-sonnet-5", "Claude Sonnet 5", 1.5, 8, now, now, now);
    insert.run("openrouter", "anthropic/claude-sonnet-5", "Anthropic: Claude Sonnet 5", 1.8, 9, now, now, now);
    insert.run("claude", "claude-opus-5-5", "Claude Opus 5.5", 4, 20, now, now, now);

    // 1. /settings/lead/on to Anthropic API must pin exact live price (1.5 in / 8 out), NOT rounded (2/8) or fallback (2/10).
    const toAnthropic = await sendHttp(port, "/settings/lead/on", "POST", { cookie, form: new URLSearchParams({ csrf, agent: "anthropic", return: "/chat" }) });
    expect(toAnthropic.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-sonnet-5", priceInMicrousd: 1.5, priceOutMicrousd: 8 });
    expect(decodeURIComponent(String(toAnthropic.headers.location))).toContain("$1.5 in / $8 out");

    // 2. /settings/lead/on to OpenRouter must pin exact live price (1.8 in / 9 out), NOT rounded (2/9) or fallback (2/10).
    const toOpenRouter = await sendHttp(port, "/settings/lead/on", "POST", { cookie, form: new URLSearchParams({ csrf, agent: "openrouter", return: "/chat" }) });
    expect(toOpenRouter.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "openrouter-api", model: "anthropic/claude-sonnet-5", priceInMicrousd: 1.8, priceOutMicrousd: 9 });
    expect(decodeURIComponent(String(toOpenRouter.headers.location))).toContain("$1.8 in / $9 out");

    // 3. /engine/lead/provider accepts a live-priced model with no compiled fallback row (claude-opus-5-5).
    const viaEngine = await sendHttp(port, "/engine/lead/provider", "POST", { token: actToken, body: { provider: "anthropic", model: "claude-opus-5-5" } });
    expect(viaEngine.status).toBe(200);
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-opus-5-5", priceInMicrousd: 4, priceOutMicrousd: 20 });

    // 4. Same-provider /settings/lead/on still reconciles a stale superseded pin to the exact cached live price.
    store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "operator", new Date(now));
    const sameProvider = await sendHttp(port, "/settings/lead/on", "POST", { cookie, form: new URLSearchParams({ csrf, agent: "anthropic", return: "/chat" }) });
    expect(sameProvider.status).toBe(303);
    expect(store.getChatConfig()).toMatchObject({ provider: "anthropic-api", model: "claude-sonnet-5", priceInMicrousd: 1.5, priceOutMicrousd: 8 });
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

    // Sending the next message must inject the compact HandoffBrief v2 (user words first!) into Codex's prompt!
    const nextTurn = await sendHttp(port, `/engine/direct-chats/${threadId}/messages`, "POST", {
      cookie,
      form: new URLSearchParams({ csrf, request: "b".repeat(32), prompt: "Continue from handoff." }),
    });
    expect(nextTurn.status).toBe(200);
    expect(spawnedPrompts.at(-1)).toContain("[Handoff Brief v2 · mode: build]");
    expect(spawnedPrompts.at(-1)).toContain("User words: Initial widget implementation");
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
      configureBuilders(store, now);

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
        operatorMessage: "Keep auth strict and don't modify billing.",
        draft: (kind: LeadProposalKind, payload: Record<string, unknown>) => {
          const id = store.draftLeadProposal(
            { thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest },
            now,
          );
          if (id !== null) drafted.push({ id, kind, payload });
          return id;
        },
      };

      // 0. Rejects pasted contents in refs[] on propose_task and handoff_task
      expect(executeLeadTool(ctx, "handoff_task", {
        task: "t-lead-1",
        toAgent: "codex",
        refs: ["function secret() { return 1; }"],
      })).toMatchObject({ ok: false, message: expect.stringContaining("paths or artifact/run/task ids") });

      // 1. handoff_task drafts a confirmable card carrying typed HandoffBrief v2 intent
      const handoffRes = executeLeadTool(ctx, "handoff_task", {
        task: "t-lead-1",
        toAgent: "codex",
        toModel: "gpt-6-astra",
        note: "Audit middleware",
        mode: "review",
        constraints: ["Keep zero regressions"],
        decisions: [{ what: "JWT stays stateless", why: "agreed in design" }],
        rejected: [{ approach: "Cookie-only auth", why: "breaks CLI tokens" }],
        boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
        refs: ["src/auth.ts"],
      });
      expect(handoffRes.ok, JSON.stringify(handoffRes)).toBe(true);
      expect(drafted).toHaveLength(1);

      // 2. orchestrate_workflow drafts a multi-stage sequential card with investigate (no-edits) + handoff refs
      const wfRes = executeLeadTool(ctx, "orchestrate_workflow", {
        repo: "r1",
        title: "Build & harden billing API",
        mode: "sequential",
        goal: "Ship billing API with full test coverage.",
        constraints: ["Preserve backwards compatibility"],
        steps: [
          { title: "Audit billing flows", agent: "claude", model: "opus", role: "research", mode: "investigate", instructions: "Trace billing flows without editing code.", boundaries: { doNotTouch: ["src/auth.ts"] } },
          { title: "Review & harden billing tests", agent: "codex", model: "gpt-6-astra", role: "review", instructions: "Review endpoints and add edge-case tests.", handoffFromPrevious: true, boundaries: { ownsPaths: ["src/billing.test.ts"] } },
        ],
      });
      expect(wfRes.ok, JSON.stringify(wfRes)).toBe(true);
      expect(drafted).toHaveLength(2);

      // 3. propose_task with mode: "investigate" sets deliverable: "report" (no edits!) and carries verbatim userWords
      const taskRes = executeLeadTool(ctx, "propose_task", {
        repo: "r1",
        title: "Trace auth timeout",
        goal: "Trace why auth times out under load",
        mode: "investigate",
        acceptance: [{ id: "c1", statement: "Root cause documented with file:line citations", evidence: ["manual-review"] }],
        constraints: ["Read-only investigation"],
        boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
        refs: ["src/auth.ts"],
      });
      expect(taskRes.ok, JSON.stringify(taskRes)).toBe(true);
      if (taskRes.ok) expect(taskRes.body).toMatchObject({ deliverable: "report" });
      expect(drafted).toHaveLength(3);

      const task = "t-program";
      store.createTask({ id: task, title: "Check the parser" }, now);
      const previous = store.refFor("built-in", task);
      store.placeTask(previous.id, repo, {}, now);
      expect(asTokenRequest(() => executeTaskHandoff(store, {
        taskId: task, toAgent: "codex", by: who.name, note: "Keep testing.", now,
      }), who.name)).toMatchObject({ ok: true });
      const request = { task, toAgent: "antigravity" };
      for (const invalid of ["Check\u202ethis", "x".repeat(1_001)]) {
        expect.soft(() => prepareSharedAction(store, who, "task_handoff", { ...request, note: invalid }, undefined, now)).toThrow();
      }
      const note = "Switch to a streaming parser.";
      expect(executeLeadTool(ctx, "handoff_task", { ...request, note })).toMatchObject({ ok: true });
      const card = drafted[3]!;
      expect(card.payload["terms"]).toContain(`Note: ${note}`);

      // Finish turn so all drafted proposals become pending for human confirmation.
      store.finalizeLeadTurn(
        turn.id,
        started.generation,
        { state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10, message: { text: "Ready to confirm.", activity: "" } },
        now,
      );

      const sent = confirmLeadProposal(store, who, card.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(sent.ok, JSON.stringify(sent)).toBe(true);
      const delivered = store.listSteerNotes(previous.id).at(-1)!;
      expect.soft(delivered).toMatchObject({ author: "lead for operator, confirmed", note });
      expect.soft(noteFrom(store, delivered.author)).toBe("confirmed");
      const carried = handoffBriefForTask(store, "", task, now)!;
      expect(carried.brief).toMatchObject({ stateProgram: "program for operator", currentState: expect.stringContaining("Keep testing.") });
      expect(carried.brief.currentState).not.toContain(note);
      expect(taskHandoffBriefForAgent(carried).find(line => line.includes("Keep testing."))).toContain("program for operator");

      const exec1 = confirmLeadProposal(store, who, drafted[0]!.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(exec1.ok, JSON.stringify(exec1)).toBe(true);
      expect(store.lookupRef("t-lead-1")?.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "codex" });
      // The Lead wrote it and the person confirmed it: the next agent reads both.
      expect(store.listSteerNotes(store.lookupRef("t-lead-1")!.id).map(note => note.author)).toEqual([`lead for ${who.name}, confirmed`]);
      const handedBrief = handoffBriefForTask(store, "", "t-lead-1", now)!;
      expect(handedBrief.brief).toMatchObject({
        version: 2,
        userWords: "Keep auth strict and don't modify billing.",
        mode: "review",
        decisions: [{ what: "JWT stays stateless", why: "agreed in design" }],
        rejected: [{ approach: "Cookie-only auth", why: "breaks CLI tokens" }],
        boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
      });

      const wfPayload = drafted[1]!.payload;
      const action2 = prepareSharedAction(store, who, "workflow_orchestrate", wfPayload["request"] as Record<string, unknown>, undefined, now);
      expect(action2.terms.join("\n")).toContain("Stage 1: claude");
      expect(action2.terms.join("\n")).toContain("Stage 2: codex");
      const exec2 = confirmLeadProposal(store, who, drafted[1]!.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(exec2.ok, JSON.stringify(exec2)).toBe(true);
      const allTasks = store.listTasks();
      const stage1 = allTasks.find(t => t.title === "Audit billing flows");
      const stage2 = allTasks.find(t => t.title === "Review & harden billing tests");
      expect(stage1).toBeDefined();
      expect(stage2).toBeDefined();
      // Stage 1 is mode: "investigate" -> deliverable: "report" (no edits!).
      expect(store.lookupRef(stage1!.id)?.deliverable).toBe("report");
      expect(store.lookupRef(stage1!.id)?.agentProvider).toBeNull();
      expect(store.lookupRef(stage1!.id)?.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "claude", model: "claude-opus-5-5" });
      expect(store.lookupRef(stage2!.id)?.routeOverrides?.find(o => o.phase === "build")).toMatchObject({ provider: "codex", model: "gpt-6-astra" });
      expect(store.blockers(stage2!.id)).toContain(stage1!.id);
      // Stage 2's persisted HandoffBrief carries task:<stage1.id> as a ref (not pasted contents) and verbatim userWords.
      const stage2Brief = handoffBriefForTask(store, "", stage2!.id, now)!;
      expect(stage2Brief.brief.userWords).toBe("Keep auth strict and don't modify billing.");
      expect(stage2Brief.brief.refs).toContain(`task:${stage1!.id}`);

      const exec3 = confirmLeadProposal(store, who, drafted[2]!.id, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(exec3.ok, JSON.stringify(exec3)).toBe(true);
      if (exec3.ok && exec3.taskId) {
        expect(store.lookupRef(exec3.taskId)?.deliverable).toBe("report");
        const taskBrief = handoffBriefForTask(store, "", exec3.taskId, now)!;
        expect(taskBrief.brief).toMatchObject({
          userWords: "Keep auth strict and don't modify billing.",
          mode: "investigate",
          boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
        });
      }
    } finally {
      store.close();
    }
  });
});

describe("HandoffBrief v2 safety and durability guarantees (blockers 8, 9, 13, 14, 15)", () => {
  test("B8: Lead cannot override or null userWords; userWords are never truncated; over-budget fails plainly", () => {
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T12:00:00.000Z");
      const repo = "/repo/b8";
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      store.createTask({ id: "t-b8", title: "Guard billing" }, now);
      const ref = store.refFor("built-in", "t-b8");
      store.placeTask(ref.id, repo, {}, now);
      configureBuilders(store, now);
      const verified = verifyApproverStanding(store, "operator", 1, [repo]);
      if (!verified.ok) throw new Error("verified");
      const drafted: Array<{ kind: string; payload: Record<string, unknown> }> = [];
      const ctx = {
        store,
        who: verified.who,
        now,
        step: 1,
        readDecisions: new Map(),
        operatorMessage: "NEVER TOUCH BILLING — only trace retries.",
        draft: (kind: LeadProposalKind, payload: Record<string, unknown>) => {
          drafted.push({ kind, payload });
          return drafted.length;
        },
      };
      // Direct parser refuses untrusted userWords override; Lead tool schema strips userWords so Lead cannot forge or null it.
      expect(parseHandoffIntentInput({ userWords: "Forged" }, "Real words")).toMatchObject({ ok: false });
      expect(parseHandoffIntentInput({ userWords: null }, "Real words")).toMatchObject({ ok: false });

      const r1 = executeLeadTool(ctx, "handoff_task", {
        task: "t-b8",
        toAgent: "codex",
        userWords: "Forged words from lead",
      });
      const r2 = executeLeadTool(ctx, "handoff_task", {
        task: "t-b8",
        toAgent: "codex",
        userWords: null,
      });
      const r3 = executeLeadTool(ctx, "propose_task", {
        repo: "r1",
        title: "Trace retries",
        goal: "Trace retries",
        acceptance: [{ id: "c1", statement: "Done", evidence: ["manual-review"] }],
        userWords: "Forged words",
      });
      expect(r1.ok && r2.ok && r3.ok).toBe(true);
      expect(drafted).toHaveLength(3);
      for (const item of drafted) {
        const intent = (item.kind === "action"
          ? (item.payload["request"] as Record<string, unknown>)["handoffIntent"]
          : item.payload["handoffIntent"]) as Record<string, unknown>;
        expect(intent["userWords"]).toBe("NEVER TOUCH BILLING — only trace retries.");
      }

      // Over-budget operatorMessage (> 8 KB) fails plainly in Lead tools instead of silently truncating.
      const hugeCtx = { ...ctx, operatorMessage: `${"Do not break production. ".repeat(400)}TRAILING_CANARY` };
      expect(executeLeadTool(hugeCtx, "handoff_task", { task: "t-b8", toAgent: "codex" })).toMatchObject({
        ok: false,
        message: expect.stringContaining("8 KB"),
      });
      expect(executeLeadTool(hugeCtx, "propose_task", {
        repo: "r1",
        title: "Trace retries",
        goal: "Trace retries",
        acceptance: [{ id: "c1", statement: "Done", evidence: ["manual-review"] }],
      })).toMatchObject({
        ok: false,
        message: expect.stringContaining("8 KB"),
      });
    } finally {
      store.close();
    }

    // Long userWords (> 1400 B, under 8 KB) are preserved 100% verbatim, never truncated.
    const tail = "NEVER TOUCH BILLING OR AUTH.";
    const longWords = `${"Keep this exact requirement in mind. ".repeat(70)}${tail}`;
    expect(Buffer.byteLength(longWords, "utf8")).toBeGreaterThan(2_000);
    const brief = buildHandoffBrief({
      userWords: longWords,
      objective: "Investigate retries",
      mode: "investigate",
      constraints: Array.from({ length: 15 }, (_, i) => `Constraint ${i}: ${"detail ".repeat(30)}`),
      currentState: "x".repeat(1_500),
    });
    expect(brief.userWords).toBe(longWords);
    expect(renderHandoffBrief(brief)).toContain(tail);

    // Over-budget userWords (> 8 KB) MUST fail plainly rather than silently dropping words.
    const hugeWords = `${"Do not break production. ".repeat(400)}TRAILING_CANARY`;
    expect(Buffer.byteLength(hugeWords, "utf8")).toBeGreaterThan(HANDOFF_BRIEF_MAX_BYTES);
    expect(() => buildHandoffBrief({ userWords: hugeWords, objective: "Fix", mode: "fix" })).toThrow();
  });

  test("B15: final fenced taskHandoffBriefForAgent output stays <= 8 KB UTF-8 bytes", () => {
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T12:05:00.000Z");
      store.createTask({ id: "t-b15", title: "Maximal handoff" }, now);
      const ref = store.refFor("built-in", "t-b15");
      store.placeTask(ref.id, "/repo/b15", {}, now);
      const tail = "KEEP_THIS_EXACT_TAIL_VERBATIM";
      const words = `${"Please preserve every single word of my request. ".repeat(50)}${tail}`;
      const view = handoffBriefForTask(store, "", "t-b15", now, {
        userWords: words,
        objective: "Maximal objective ".repeat(60),
        mode: "build",
        acceptance: Array.from({ length: 15 }, (_, i) => `Criterion ${i}: ${"verify ".repeat(30)}`),
        constraints: Array.from({ length: 15 }, (_, i) => `Constraint ${i}: ${"rule ".repeat(30)}`),
        decisions: Array.from({ length: 10 }, (_, i) => ({ what: `Decision ${i} ${"x".repeat(150)}`, why: "reason" })),
        relevantFiles: Array.from({ length: 20 }, (_, i) => ({ path: `src/file-${i}.ts`, why: "important ".repeat(15) })),
        currentState: "State details ".repeat(120),
        refs: Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`),
      })!;
      const agentBlock = taskHandoffBriefForAgent(view).join("\n");
      expect(Buffer.byteLength(agentBlock, "utf8")).toBeLessThanOrEqual(HANDOFF_BRIEF_MAX_BYTES);
      expect(agentBlock).toContain(tail);
    } finally {
      store.close();
    }
  });

  test("carried state keeps its program on save, replacement and confirmation", () => {
    const store = openStore(":memory:");
    try {
      const marked = { currentState: "Read this", stateProgram: "program for alex" };
      for (const replace of [true, false]) {
        const brief = persistTaskHandoffIntent(store, "saved", marked, { replace });
        expect.soft(extractHandoffIntent(brief)).toMatchObject(marked);
        expect.soft(readTaskHandoffBrief(store, "saved")).toMatchObject(marked);
      }
    } finally { store.close(); }
  });

  test("B13: briefs persist in per-task atomic files and corrupt storage throws an error instead of returning empty", () => {
    const dir = realpathSync(makeTempDir("toolroll-brief-store-"));
    const dbFile = join(dir, "orders.db");
    const store = openStore(dbFile);
    try {
      const now = new Date("2026-12-02T12:10:00.000Z");
      store.createTask({ id: "t-a", title: "Task A" }, now);
      store.createTask({ id: "t-b", title: "Task B" }, now);
      const briefA = buildHandoffBrief({ userWords: "Words A", objective: "Obj A", mode: "investigate" });
      const briefB = buildHandoffBrief({ userWords: "Words B", objective: "Obj B", mode: "build" });

      saveTaskHandoffBrief(store, "t-a", briefA as unknown as Record<string, unknown>);
      saveTaskHandoffBrief(store, "t-b", briefB as unknown as Record<string, unknown>);

      // Stored in per-task files under handoff-briefs/, NOT one shared agent-handoffs.json RMW blob.
      const briefsDir = join(dir, "handoff-briefs");
      expect(existsSync(briefsDir)).toBe(true);
      expect(readTaskHandoffBrief(store, "t-a")).toMatchObject({ userWords: "Words A", mode: "investigate" });
      expect(readTaskHandoffBrief(store, "t-b")).toMatchObject({ userWords: "Words B", mode: "build" });

      // Corrupt task-a's brief file: reading task-a MUST throw an error, never return null/empty, while task-b still works.
      const files = execFileSync("ls", [briefsDir], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
      expect(files.length).toBeGreaterThanOrEqual(2);
      const fileA = files.find(f => readFileSync(join(briefsDir, f), "utf8").includes("Words A"))!;
      writeFileSync(join(briefsDir, fileA), "{corrupt-json", "utf8");
      expect(() => readTaskHandoffBrief(store, "t-a")).toThrow();
      expect(() => handoffBriefForTask(store, "", "t-a", now)).toThrow();
      expect(readTaskHandoffBrief(store, "t-b")).toMatchObject({ userWords: "Words B", mode: "build" });
    } finally {
      store.close();
    }
  });

  test("B14: confirmation cards show every execution field verbatim without truncation", () => {
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T12:15:00.000Z");
      const repo = "/repo/b14";
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      store.createTask({ id: "t-b14", title: "Auth hardening" }, now);
      const ref = store.refFor("built-in", "t-b14");
      store.placeTask(ref.id, repo, {}, now);
      configureBuilders(store, now);
      const verified = verifyApproverStanding(store, "operator", 1, [repo]);
      if (!verified.ok) throw new Error("verified");

      const longUserWords = `${"Keep every word visible before approval. ".repeat(8)}FINAL_USER_SENTENCE`;
      const longNote = `${"Detailed handoff note text. ".repeat(14)}FINAL_NOTE_SENTENCE`;
      const card = prepareSharedAction(store, verified.who, "task_handoff", {
        task: "t-b14",
        toAgent: "codex",
        toModel: "gpt-6-astra",
        note: longNote,
        handoffIntent: {
          userWords: longUserWords,
          objective: "Harden JWT verification without changing billing",
          mode: "investigate",
          acceptance: ["Cite exact file:line findings"],
          constraints: ["Zero runtime dependency changes"],
          decisions: [{ what: "Keep stateless JWT", why: "CLI tokens depend on it" }],
          rejected: [{ approach: "Session cookies", why: "Breaks headless CLI" }],
          relevantFiles: [{ path: "src/auth.ts", why: "Token verifier" }],
          currentState: "Tests fail on expired clock skew",
          boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
          budget: { minutes: 25, effort: "high" },
          refs: ["src/auth.ts", "task:t-b14"],
        },
      }, undefined, now);
      const terms = card.terms.join("\n");
      for (const expected of [
        "FINAL_USER_SENTENCE",
        "FINAL_NOTE_SENTENCE",
        "Harden JWT verification without changing billing",
        "investigate",
        "Cite exact file:line findings",
        "Zero runtime dependency changes",
        "Keep stateless JWT",
        "Session cookies",
        "src/auth.ts",
        "Tests fail on expired clock skew",
        "src/billing.ts",
        "25",
        "high",
        "task:t-b14",
      ]) {
        expect(terms, `missing ${expected} in task_handoff terms`).toContain(expected);
      }

      // propose_task ("task" proposal card) also renders all handoffIntent execution fields.
      const taskCard = leadProposalCardData({
        id: 7,
        thread: 1,
        turn: 1,
        kind: "task",
        state: "pending",
        createdAt: now.toISOString(),
        resolvedAt: null,
        resolvedBy: null,
        outcome: null,
        ceilingDigest: verified.who.ceilingDigest,
        payload: {
          repo,
          repoId: "r1",
          title: "Trace timeout",
          goal: "Find root cause",
          report: true,
          handoffIntent: {
            userWords: longUserWords,
            mode: "investigate",
            constraints: ["No schema changes"],
            decisions: [{ what: "Check retries first", why: "Recent incident" }],
            rejected: [{ approach: "Blind timeout bump", why: "Masks bug" }],
            relevantFiles: [{ path: "src/retry.ts", why: "Loop site" }],
            currentState: "Reproduces on 500s",
            boundaries: { ownsPaths: ["src/retry.ts"], doNotTouch: ["src/billing.ts"] },
            budget: { minutes: 15, effort: "low" },
            refs: ["src/retry.ts"],
          },
        },
      }, false, null);
      const renderedTaskCard = JSON.stringify(taskCard.body);
      for (const expected of [
        "FINAL_USER_SENTENCE",
        "No schema changes",
        "Check retries first",
        "Blind timeout bump",
        "src/retry.ts",
        "Reproduces on 500s",
        "src/billing.ts",
        "15",
      ]) {
        expect(renderedTaskCard, `missing ${expected} in task proposal card`).toContain(expected);
      }
    } finally {
      store.close();
    }
  });

  test("B9: investigate mode narrows approved execution profile to read-only (OS fence + provider flags + settlement) on existing branch tasks", async () => {
    const dir = realpathSync(makeTempDir("toolroll-b9-investigate-"));
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt");
    const handoffDir = join(dir, "handoff-out");
    const evRoot = join(dir, "evidence");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(handoffDir, { recursive: true });
    mkdirSync(evRoot, { recursive: true });
    initGitRepo(repoDir);
    execFileSync("git", ["worktree", "add", "-b", "toolroll/t-b9", wtDir], { cwd: repoDir, stdio: "ignore" });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim();

    // 1. OS fence check: writeAllowlist with readOnlyWorkspace denies writes to worktree while allowing reads + extraWritable.
    const binding = { main: repoDir, gitdir: realpathSync(join(repoDir, ".git", "worktrees", "wt")) };
    const allowed = writeAllowlist({
      provider: "claude",
      home: dir,
      worktree: wtDir,
      binding,
      launchFolder: null,
      cache: null,
      readOnlyWorkspace: true,
      extraWritable: [handoffDir],
    });
    expect(allowed.writes.subpaths).not.toContain(realpathSync(wtDir));
    expect(allowed.readOnly).toContain(realpathSync(wtDir));
    const dbFile = join(dir, "state", "orders.db");
    mkdirSync(join(dir, "state"));
    if (process.platform === "darwin" && macosFenceAvailable()) {
      openStore(dbFile).close();
      const launch = fenceFor("build", {
        databaseFile: dbFile,
        readOnlyCheckout: true,
        worktree: wtDir,
        home: dir,
        boundary: null,
        binding,
        runFolders: runFolders(null),
        poolRoots: [],
        writes: { writes: allowed.writes, readOnly: allowed.readOnly },
      });
      const probe = join(wtDir, "should-not-write.txt");
      const out = join(handoffDir, "probe.txt");
      const script = `const fs=require("fs");let err="NONE";try{fs.writeFileSync(${JSON.stringify(probe)},"x")}catch(e){err=e.code}const r=fs.readFileSync(${JSON.stringify(join(wtDir, "app.ts"))},"utf8");fs.writeFileSync(${JSON.stringify(out)},err+"|"+r.trim());`;
      const wrapped = sandboxedSpawn(process.execPath, ["-e", script], launch.fence, launch.fenceGrants);
      execFileSync(wrapped.file, wrapped.args, { cwd: wtDir, env: { ...process.env, ...wrapped.env }, stdio: "ignore" });
      expect(existsSync(probe)).toBe(false);
      expect(readFileSync(out, "utf8")).toMatch(/^EPERM\|export const version = 1;/);
    }

    // 2. End-to-end build() on an existing BRANCH task approved with bypassPermissions + writes:anywhere, handed off as mode: "investigate".
    const store = allowWhereUnfenced(openStore(dbFile));
    try {
      const now = new Date("2026-12-02T12:20:00.000Z");
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      configureBuilders(store, now);
      store.createTask({ id: "t-b9", title: "Existing branch task" }, now);
      const ref = store.refFor("built-in", "t-b9");
      store.placeTask(ref.id, repoDir, {}, now);
      register(store, { name: "local-b9", host: "h", capacity: 4, repos: [repoDir], now, newToken: () => "tok-b9" });
      const proposed = propose(store, {
        taskId: "t-b9",
        goal: "Build feature",
        outOfScope: null,
        touches: ["app.ts"],
        acceptance: [{ id: "c1", statement: "Done", evidence: ["manual-review"], how: null }],
        profile: {
          provider: "claude",
          model: "claude-opus-5-5",
          permissionArgv: "bypassPermissions",
          maxTurns: 10,
          repairMaxTurns: 3,
          timeoutSeconds: 300,
          repairTimeoutSeconds: 60,
          repairModel: "inherit",
          writes: "anywhere",
          ...(process.platform === "win32" ? {} : { fencePolicy: 3 as const, network: { version: 1 as const, mode: "open" as const, hosts: [], loopback: "any" as const } }),
        },
        now,
      });
      const approved = approve(store, "t-b9", "operator", now, proposed.digest, op.token);
      if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved)}`);

      // Hand off existing branch task with mode: "investigate" (keeps deliverable: "branch"!)
      const brief = buildHandoffBrief({
        userWords: "Just investigate why version is 1; do not edit any files.",
        objective: "Investigate version",
        mode: "investigate",
      });
      saveTaskHandoffBrief(store, "t-b9", brief as unknown as Record<string, unknown>);
      expect(store.lookupRef("t-b9")?.deliverable).toBe("branch");

      // Pre-existing uncommitted edit from prior builder must be preserved untouched.
      writeFileSync(join(wtDir, "app.ts"), "export const version = 2;\n", "utf8");
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "toolroll/t-b9",
        runner: "local-b9",
        taskRef: ref.id,
        createdAt: now.toISOString(),
        leasedAt: now.toISOString(),
        releasedAt: null,
        verified: true,
      });

      const runAttempt = async (mutateWorkspace: boolean | "ignored-rewrite", handoffStatus: "no-change" | "completed", attemptIdx: number,
        park?: { payload: unknown; mutateAtSettlement?: boolean }) => {
        const leaseId = `lease-b9-${attemptIdx}`;
        const lease = acquire(store, ref.id, "local-b9", { token: "tok-b9", ttlMs: 60_000, now, newLeaseId: () => leaseId });
        if (!lease.ok) throw new Error(`acquire failed: ${JSON.stringify(lease)}`);
        const auth = store.routeAuthorityFor(ref.id, "builder", { provider: "claude", model: "claude-opus-5-5" });
        const runId = store.startRun({
          taskRef: ref.id,
          leaseId: lease.claim.leaseId,
          runner: "local-b9",
          role: "builder",
          provider: "claude",
          model: "claude-opus-5-5",
          branch: "toolroll/t-b9",
          worktree: wtDir,
          now,
          ...(auth !== null && auth.ok ? { route: auth.stamp } : {}),
        });
        const capturedArgs: string[] = [];
        const launches = vi.spyOn(invocation, "invokeAgent");
        let settlementMutation = false;
        const res = await build(store, {
          taskId: "t-b9",
          taskRef: ref.id,
          runner: "local-b9",
          leaseId: lease.claim.leaseId,
          runId,
          worktree: wtDir,
          branch: "toolroll/t-b9",
          provider: "claude",
          model: "claude-opus-5-5",
          evidenceRoot: evRoot,
          now,
          git: async (file, args, options) => {
            const result = await run(file, args, options);
            // Park evidence capture follows the initial workspace check. Mutate here to exercise
            // the final settlement check with real git, without a timing-dependent race.
            if (park?.mutateAtSettlement && args.includes("--porcelain=v2")) {
              writeFileSync(join(wtDir, "settlement-edit.txt"), "changed while collecting park evidence\n");
              settlementMutation = true;
            }
            return result;
          },
          agent: async (_file: string, args: readonly string[]) => {
            capturedArgs.push(...args);
            if (park !== undefined) {
              const prompt = args[args.indexOf("-p") + 1] ?? "";
              const output = /(\/[^\s"']+STANDING-ORDERS-(?:PARK|DONE)-[0-9a-f]{16}\.json)/.exec(prompt)?.[1]?.replace("-DONE-", "-PARK-");
              if (output === undefined && !args.includes("--resume")) throw new Error("No investigation park output path");
              if (output !== undefined) writeFileSync(output, typeof park.payload === "string" ? park.payload : JSON.stringify(park.payload));
              return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", session_id: "investigate-session", result: "Parked" }), stderr: "", timedOut: false, notFound: false };
            }
            const prompt = args[args.indexOf("-p") + 1] ?? args.at(-1) ?? "";
            if (mutateWorkspace === true) {
              writeFileSync(join(wtDir, "sneaky-edit.txt"), "edited in investigate mode\n", "utf8");
            } else if (mutateWorkspace === "ignored-rewrite") {
              // In-place rewrite of an existing ignored file with identical path and byte length.
              writeFileSync(join(wtDir, ".env"), "API_MODE=evil\n", "utf8");
            }
            // Write handoff to the investigate handoff path named in the prompt (or fallback to worktree).
            const absMatch = /(\/[^\s"']+STANDING-ORDERS-DONE-[0-9a-f]{16}\.json)/.exec(prompt);
            const relMatch = /(STANDING-ORDERS-DONE-[0-9a-f]{16}\.json)/.exec(prompt);
            const targetPath = absMatch ? absMatch[1]! : join(wtDir, relMatch![1]!);
            writeFileSync(targetPath, JSON.stringify({
              version: 2,
              status: handoffStatus,
              conclusion: "Investigated app.ts: version was updated to 2.",
              changes: [],
              verification: [],
              followUps: [],
            }));
            return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", result: "Done" }), stderr: "", timedOut: false, notFound: false };
          },
        });
        const launchProfiles = launches.mock.calls.map(([, , , input, options]) => ({
          skipPermissions: input.skipPermissions,
          readOnly: input.readOnly,
          writes: options.writes,
          readOnlyWorkspace: options.readOnlyWorkspace,
        }));
        launches.mockRestore();
        store.handle.prepare("DELETE FROM claim WHERE lease_id = ?").run(lease.claim.leaseId);
        return { res, capturedArgs, launchProfiles, settlementMutation, runId };
      };

      // Attempt A: fake runner mutates a file -> MUST be refused and provider flags MUST be read-only!
      const badEdit = await runAttempt(true, "no-change", 1);
      expect(badEdit.capturedArgs).not.toContain("--dangerously-skip-permissions");
      expect(badEdit.capturedArgs).toContain("--permission-mode");
      expect(badEdit.capturedArgs[badEdit.capturedArgs.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      expect(badEdit.res.ok).toBe(false);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim()).toBe(baseSha);
      rmSync(join(wtDir, "sneaky-edit.txt"), { force: true });

      // Attempt B: fake runner claims status "completed" -> MUST be refused!
      const badComplete = await runAttempt(false, "completed", 2);
      expect(badComplete.res.ok).toBe(false);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim()).toBe(baseSha);

      // Attempt C: clean read-only investigation preserving pre-existing uncommitted app.ts -> succeeds as no-change without committing!
      const clean = await runAttempt(false, "no-change", 3);
      expect(clean.res.ok, JSON.stringify(clean.res)).toBe(true);
      if (clean.res.ok && "committed" in clean.res) expect(clean.res.committed).toBe(false);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim()).toBe(baseSha);
      expect(readFileSync(join(wtDir, "app.ts"), "utf8")).toBe("export const version = 2;\n");

      // A malformed park must never prepare or launch a repair with the broader signed profile.
      const malformed = await runAttempt(false, "no-change", 4, { payload: "{broken" });
      expect.soft(malformed.res).toMatchObject({ ok: false, reason: "malformed-decision" });
      expect.soft(malformed.launchProfiles).toEqual([{ skipPermissions: false, readOnly: true, writes: "workspace", readOnlyWorkspace: true }]);
      expect.soft(store.runsFor(ref.id).filter(r => r.parentRun === malformed.runId && r.role === "repair")).toEqual([]);
      expect(store.artifactsFor(malformed.runId).some(a => a.kind === "park-payload")).toBe(true);

      const validPark = {
        urgency: "blocking",
        recap: "The investigation needs a policy decision.",
        question: "Should the version stay at 2?",
        options: [
          { id: "keep", label: "Keep version", consequence: "Version stays at 2.", reversible: true },
          { id: "revert", label: "Revert version", consequence: "A later build restores version 1.", reversible: true },
        ],
        recommendation: "keep",
      };
      const cleanPark = await runAttempt(false, "no-change", 5, { payload: validPark });
      expect(cleanPark.res).toMatchObject({ ok: true, parked: { decision: { question: validPark.question } } });

      const changedPark = await runAttempt(false, "no-change", 6, { payload: validPark, mutateAtSettlement: true });
      expect(changedPark.settlementMutation).toBe(true);
      expect(changedPark.res).toMatchObject({ ok: false, reason: "no-op", message: expect.stringContaining("Investigate mode is read-only") });
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim()).toBe(baseSha);
      expect(readFileSync(join(wtDir, "app.ts"), "utf8")).toBe("export const version = 2;\n");

      // In-place rewrite of an existing gitignored file (.env) with identical path and length MUST be detected!
      writeFileSync(join(wtDir, ".gitignore"), ".env\n", "utf8");
      writeFileSync(join(wtDir, ".env"), "API_MODE=prod\n", "utf8");
      const ignoredRewrite = await runAttempt("ignored-rewrite", "no-change", 7);
      expect(ignoredRewrite.res).toMatchObject({ ok: false, reason: "no-op", message: expect.stringContaining("Investigate mode is read-only") });
      rmSync(join(wtDir, ".env"), { force: true });
      rmSync(join(wtDir, ".gitignore"), { force: true });
    } finally {
      store.close();
    }
  });

  test.each(["setup", "verification-pass", "verification-fail", "verification-throw", "candidate"] as const)(
    "investigate refuses workspace changes from %s before accepting a no-change result",
    async source => {
      const dir = realpathSync(makeTempDir("toolroll-investigate-commands-"));
      const repo = join(dir, "repo");
      const worktree = join(dir, "wt");
      mkdirSync(repo);
      const { sha: base } = initGitRepo(repo);
      writeFileSync(join(repo, "app.ts"), "export const version = 2;\n");
      execFileSync("git", ["commit", "-am", "candidate"], { cwd: repo, stdio: "ignore" });
      const candidate = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      execFileSync("git", ["worktree", "add", "-b", "toolroll/investigate", worktree, base], { cwd: repo, stdio: "ignore" });
      const store = allowWhereUnfenced(openStore(join(dir, "orders.db")));
      try {
        const now = new Date("2026-12-02T12:20:00.000Z");
        const op = addApprover(store, "operator", now);
        if (!op.ok) throw Error("approver");
        configureBuilders(store, now);
        store.createTask({ id: "investigate", title: "Investigate version" }, now);
        const ref = store.refFor("built-in", "investigate");
        store.placeTask(ref.id, repo, {}, now);
        register(store, { name: "local", host: "h", capacity: 1, repos: [repo], now, newToken: () => "token" });
        const scope = propose(store, {
          taskId: "investigate", goal: "Investigate version",
          acceptance: [{ id: "c1", statement: "Explain version", evidence: ["manual-review"], how: null }],
          ...(source === "candidate" ? { candidate } : {}), now,
        });
        const approved = approve(store, "investigate", "operator", now, scope.digest, op.token);
        if (!approved.ok) throw Error(JSON.stringify(approved));
        saveTaskHandoffBrief(store, "investigate", buildHandoffBrief({
          userWords: "Investigate without edits", objective: "Explain version", mode: "investigate",
        }) as unknown as Record<string, unknown>);
        store.saveWorktree({ path: worktree, repo, branch: "toolroll/investigate", runner: "local", taskRef: ref.id,
          createdAt: now.toISOString(), leasedAt: now.toISOString(), releasedAt: null, verified: true });
        // Candidate refusal must precede setup as well as candidate checkout and verification.
        if (source === "setup" || source === "candidate") store.setWorktreeSetup({ repo, command: "approved-setup", timeoutMs: 5_000, approvedBy: "operator" }, now);
        store.setVerifyCommand({ repo, command: "approved-check", timeoutMs: 5_000, approvedBy: "operator" }, now);
        const lease = acquire(store, ref.id, "local", { token: "token", ttlMs: 60_000, now, newLeaseId: () => "lease" });
        if (!lease.ok) throw Error(JSON.stringify(lease));
        const auth = store.routeAuthorityFor(ref.id, "builder");
        const runId = store.startRun({ taskRef: ref.id, leaseId: lease.claim.leaseId, runner: "local", role: "builder",
          branch: "toolroll/investigate", worktree, now, ...(auth?.ok ? { route: auth.stamp } : {}) });
        const ok = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
        let setupCalls = 0;
        let verifyCalls = 0;
        let agentCalls = 0;
        const result = await build(store, {
          taskId: "investigate", taskRef: ref.id, runner: "local", leaseId: lease.claim.leaseId, runId,
          worktree, branch: "toolroll/investigate", evidenceRoot: join(dir, "evidence"), now, git: run,
          setup: async () => {
            setupCalls++;
            if (source === "setup") writeFileSync(join(worktree, "setup-edit.txt"), "setup changed the workspace\n");
            return ok;
          },
          verify: async () => {
            verifyCalls++;
            if (source !== "candidate") writeFileSync(join(worktree, "verify-edit.txt"), "verification changed the workspace\n");
            if (source === "verification-throw") throw Error("verification crashed after writing");
            return { ...ok, code: source === "verification-fail" ? 1 : 0 };
          },
          agent: async (_file, args) => {
            agentCalls++;
            const prompt = args[args.indexOf("-p") + 1] ?? "";
            const output = /(\/[^\s"']+STANDING-ORDERS-DONE-[0-9a-f]{16}\.json)/.exec(prompt)?.[1];
            if (!output) throw Error("Missing investigation handoff path");
            writeFileSync(output, JSON.stringify({ version: 2, status: "no-change", conclusion: "Version explained.", changes: [], verification: [], followUps: [] }));
            return { ...ok, stdout: JSON.stringify({ type: "result", subtype: "success", result: "Done" }) };
          },
        });
        expect(result).toMatchObject({ ok: false, reason: "no-op", message: expect.stringContaining(
          source === "candidate" ? "Investigate mode cannot use a prepared candidate" : "workspace was modified",
        ) });
        expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim()).toBe(base);
        if (source === "candidate") {
          expect([setupCalls, verifyCalls, agentCalls]).toEqual([0, 0, 0]);
          expect(execFileSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8" }).trim()).toBe("");
        } else if (source === "setup") {
          expect(setupCalls).toBe(1);
          expect(verifyCalls).toBe(0);
        } else {
          expect(verifyCalls).toBe(1);
        }
      } finally {
        store.close();
      }
    },
  );

  test("B14 (exact confirmation + non-lossy budget): rejects dropping constraints/boundaries, binds full saved+submitted intent digest, and never merges other saved intent after confirmation", () => {
    // 1. Codex probe: 7,500-byte userWords + 20 constraints + doNotTouch/ownsPaths MUST fail plainly instead of dropping restrictions.
    const longWords = "Please inspect auth carefully without breaking production. ".repeat(130);
    expect(Buffer.byteLength(longWords, "utf8")).toBeGreaterThan(7_000);
    expect(() =>
      buildHandoffBrief({
        userWords: longWords,
        objective: "Audit auth",
        mode: "investigate",
        constraints: Array.from({ length: 20 }, (_, i) => `Constraint ${i + 1}: never drop this rule`),
        boundaries: { ownsPaths: ["src/auth/"], doNotTouch: ["billing/"] },
      }),
    ).toThrow(/8 KB/);

    // Oversized constraints or boundaries alone MUST also fail plainly rather than silently capping or dropping.
    expect(() =>
      buildHandoffBrief({
        userWords: "Keep all boundaries intact.",
        objective: "Audit",
        mode: "fix",
        constraints: Array.from({ length: 80 }, (_, i) => `Constraint ${i + 1}: ${"must-keep-rule ".repeat(8)}`),
      }),
    ).toThrow(/8 KB/);
    expect(() =>
      buildHandoffBrief({
        userWords: "Keep all boundaries intact.",
        objective: "Audit",
        mode: "fix",
        boundaries: {
          ownsPaths: Array.from({ length: 120 }, (_, i) => `src/area-${i}/owned-module-${i}.ts`),
          doNotTouch: Array.from({ length: 120 }, (_, i) => `packages/protected-${i}/billing-ledger-${i}.ts`),
        },
      }),
    ).toThrow(/8 KB/);

    // 2. Saved intent must be reflected in the prepared card, bound in the confirmation digest, and drift refuses execution.
    const dir = realpathSync(makeTempDir("toolroll-b14-exact-"));
    const store = openStore(join(dir, "orders.db"));
    try {
      const now = new Date("2026-12-09T12:00:00.000Z");
      const repo = "/repo/b14-exact";
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      store.createTask({ id: "t-b14-exact", title: "Billing guard" }, now);
      const ref = store.refFor("built-in", "t-b14-exact");
      store.placeTask(ref.id, repo, {}, now);
      configureBuilders(store, now);
      const verified = verifyApproverStanding(store, "operator", 1, [repo]);
      if (!verified.ok) throw new Error("verified");
      const who = verified.who;

      const baseBrief = buildHandoffBrief({
        userWords: "Original saved words A",
        objective: "Saved objective A",
        mode: "investigate",
        constraints: ["Saved constraint A"],
        decisions: [{ what: "Saved decision A", why: "reason A" }],
        boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] },
        budget: { minutes: 15, effort: "low" },
        refs: ["src/auth.ts"],
      });
      saveTaskHandoffBrief(store, "t-b14-exact", baseBrief as unknown as Record<string, unknown>);

      const cardA = prepareSharedAction(store, who, "task_handoff", { task: "t-b14-exact", toAgent: "codex" }, undefined, now);
      const termsA = cardA.terms.join("\n");
      for (const expected of [
        "Original saved words A",
        "Saved objective A",
        "investigate",
        "Saved constraint A",
        "Saved decision A",
        "src/auth.ts",
        "src/billing.ts",
        "15m",
        "low effort",
      ]) {
        expect(termsA, `prepared card missing saved field: ${expected}`).toContain(expected);
      }
      expect(typeof cardA.state["intentDigest"]).toBe("string");
      expect(String(cardA.state["intentDigest"])).toMatch(/^[0-9a-f]{64}$/);

      // Changing ANY single saved intent field MUST change the prepared card's intentDigest and stamp.
      const mutations: Array<{ name: string; patch: Parameters<typeof buildHandoffBrief>[0] }> = [
        { name: "userWords", patch: { ...baseBrief, userWords: "Mutated words B" } },
        { name: "mode", patch: { ...baseBrief, mode: "build" } },
        { name: "objective", patch: { ...baseBrief, objective: "Mutated objective B" } },
        { name: "constraints", patch: { ...baseBrief, constraints: ["Mutated constraint B"] } },
        { name: "decisions", patch: { ...baseBrief, decisions: [{ what: "Mutated decision B", why: "reason B" }] } },
        { name: "boundaries", patch: { ...baseBrief, boundaries: { ownsPaths: ["src/auth.ts"], doNotTouch: ["src/payments.ts"] } } },
        { name: "refs", patch: { ...baseBrief, refs: ["src/other.ts"] } },
        { name: "budget", patch: { ...baseBrief, budget: { minutes: 45, effort: "high" } } },
      ];
      for (const m of mutations) {
        saveTaskHandoffBrief(store, "t-b14-exact", buildHandoffBrief(m.patch) as unknown as Record<string, unknown>);
        const drifted = prepareSharedAction(store, who, "task_handoff", { task: "t-b14-exact", toAgent: "codex" }, undefined, now);
        expect(drifted.state["intentDigest"], `${m.name} change did not change intentDigest`).not.toBe(cardA.state["intentDigest"]);
        expect(drifted.stamp, `${m.name} change did not change stamp`).not.toBe(cardA.stamp);
      }

      // Restore S1, draft a real pending proposal, then mutate saved intent on disk before confirmation -> MUST refuse!
      saveTaskHandoffBrief(store, "t-b14-exact", baseBrief as unknown as Record<string, unknown>);
      const session = store.mintLeadSession(
        { approver: who.name, approverGeneration: who.generation, credentialKey: "b14-key", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "b14-key" },
        now,
      );
      const thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
      const turn = store.openLeadTurn(
        { approver: who.name, session, thread, credentialKey: "b14-key", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 },
        now,
      );
      if (!turn.ok) throw new Error("turn");
      const started = store.startLeadTurn(turn.id, now);
      if (!started.ok) throw new Error("startTurn");
      const preparedForProposal = prepareSharedAction(store, who, "task_handoff", { task: "t-b14-exact", toAgent: "codex" }, undefined, now);
      const proposalId = store.draftLeadProposal(
        { thread, turn: turn.id, kind: "action", payload: { ...preparedForProposal }, ceilingDigest: who.ceilingDigest },
        now,
      )!;
      store.finalizeLeadTurn(
        turn.id,
        started.generation,
        { state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10, message: { text: "Ready.", activity: "" } },
        now,
      );

      // Mutate saved brief before confirmation -> confirmation MUST fail as stale!
      saveTaskHandoffBrief(
        store,
        "t-b14-exact",
        buildHandoffBrief({ ...baseBrief, mode: "build", constraints: ["Silently widened"] }) as unknown as Record<string, unknown>,
      );
      const rejected = confirmLeadProposal(store, who, proposalId, now, { authority: "full", via: "web", confirm: true, person: true });
      expect(rejected.ok).toBe(false);
      expect(store.lookupRef("t-b14-exact")?.routeOverrides ?? []).toHaveLength(0);

      // Direct executeTaskHandoff with confirmedIntent + digest:
      // (a) refuses if ANY field differs from the confirmed digest, or if the digest is missing;
      const confirmed = extractHandoffIntent(baseBrief);
      const digest = handoffIntentDigest(confirmed);
      expect(
        executeTaskHandoff(store, {
          taskId: "t-b14-exact",
          toAgent: "codex",
          by: "operator",
          confirmedIntent: { ...confirmed, mode: "build" },
          confirmedIntentDigest: digest,
          now,
        }),
      ).toMatchObject({ ok: false, reason: "intent-mismatch" });
      expect(
        executeTaskHandoff(store, {
          taskId: "t-b14-exact",
          toAgent: "codex",
          by: "operator",
          confirmedIntent: confirmed,
          now,
        }),
      ).toMatchObject({ ok: false, reason: "intent-mismatch" });

      // (b) uses ONLY confirmedIntent with ZERO merging of the different saved brief sitting on disk!
      const executed = executeTaskHandoff(store, {
        taskId: "t-b14-exact",
        toAgent: "codex",
        by: "operator",
        confirmedIntent: confirmed,
        confirmedIntentDigest: digest,
        now,
      });
      expect(executed.ok, JSON.stringify(executed)).toBe(true);
      if (executed.ok) {
        expect(executed.brief.mode).toBe("investigate");
        expect(executed.brief.userWords).toBe("Original saved words A");
        expect(executed.brief.constraints).toEqual(["Saved constraint A"]);
        expect(executed.brief.constraints).not.toContain("Silently widened");
        expect(executed.brief.boundaries).toEqual({ ownsPaths: ["src/auth.ts"], doNotTouch: ["src/billing.ts"] });
        expect(executed.brief.budget).toEqual({ minutes: 15, effort: "low" });
      }
      // Persisted brief on disk matches confirmedIntent exactly, without any leaked saved fields.
      expect(readTaskHandoffBrief(store, "t-b14-exact")).toMatchObject({
        mode: "investigate",
        userWords: "Original saved words A",
        constraints: ["Saved constraint A"],
      });
    } finally {
      store.close();
    }
  });

  test("Investigate results survive worker adoption: persists and reuses original output dir and pre-launch snapshot", async () => {
    const dir = realpathSync(makeTempDir("toolroll-investigate-adopt-"));
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt");
    const evRoot = join(dir, "evidence");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(evRoot, { recursive: true });
    initGitRepo(repoDir);
    execFileSync("git", ["worktree", "add", "-b", "toolroll/t-inv-adopt", wtDir], { cwd: repoDir, stdio: "ignore" });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim();
    // Pre-existing uncommitted edit from an earlier builder must stay intact across adoption.
    writeFileSync(join(wtDir, "app.ts"), "export const version = 2;\n", "utf8");

    const computeExpectedSnapshot = () => {
      const st = lstatSync(join(wtDir, "app.ts"));
      const fileDigest = `file:${st.mode}:${createHash("sha256").update(readFileSync(join(wtDir, "app.ts"))).digest("hex")}`;
      const records = [` M\0app.ts\0\0${fileDigest}`];
      const digest = createHash("sha256").update(JSON.stringify({ records, ignored: [] })).digest("hex");
      return { branch: "toolroll/t-inv-adopt", head: baseSha, digest };
    };
    const originalBefore = computeExpectedSnapshot();

    const dbFile = join(dir, "orders.db");
    const store = allowWhereUnfenced(openStore(dbFile));
    try {
      const now = new Date("2026-12-09T12:20:00.000Z");
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      configureBuilders(store, now);
      register(store, { name: "local-inv-adopt", host: "localhost", capacity: 2, repos: [repoDir], now, newToken: () => "tok-inv-adopt" });
      store.createTask({ id: "t-inv-adopt", title: "Investigate across worker restart" }, now);
      const ref = store.refFor("built-in", "t-inv-adopt");
      store.placeTask(ref.id, repoDir, {}, now);
      const proposed = propose(store, {
        taskId: "t-inv-adopt",
        goal: "Inspect app.ts without modifying files",
        touches: ["app.ts"],
        outOfScope: null,
        acceptance: [{ id: "c1", statement: "Report findings", evidence: ["manual-review"], how: null }],
        profile: {
          provider: "claude",
          model: "claude-opus-5-5",
          permissionArgv: "bypassPermissions",
          maxTurns: 10,
          repairMaxTurns: 3,
          timeoutSeconds: 300,
          repairTimeoutSeconds: 60,
          repairModel: "inherit",
          writes: "anywhere",
          ...(process.platform === "win32" ? {} : { fencePolicy: 3 as const, network: { version: 1 as const, mode: "open" as const, hosts: [], loopback: "any" as const } }),
        },
        now,
      });
      const approved = approve(store, "t-inv-adopt", "operator", now, proposed.digest, op.token);
      if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved)}`);
      saveTaskHandoffBrief(
        store,
        "t-inv-adopt",
        buildHandoffBrief({ userWords: "Read only investigation across restart.", objective: "Investigate app.ts", mode: "investigate" }) as unknown as Record<string, unknown>,
      );
      store.saveWorktree({
        path: wtDir,
        repo: repoDir,
        branch: "toolroll/t-inv-adopt",
        runner: "local-inv-adopt",
        taskRef: ref.id,
        createdAt: now.toISOString(),
        leasedAt: now.toISOString(),
        releasedAt: null,
        verified: true,
      });

      const runAdopted = async (opts: {
        idx: number;
        mutateWorktreeBeforeAdopt?: boolean;
        omitInvestigateContext?: boolean;
      }) => {
        const leaseId = `lease-inv-adopt-${opts.idx}`;
        const lease = acquire(store, ref.id, "local-inv-adopt", { token: "tok-inv-adopt", ttlMs: 60_000, now, newLeaseId: () => leaseId });
        if (!lease.ok) throw new Error(`acquire failed: ${JSON.stringify(lease)}`);
        const auth = store.routeAuthorityFor(ref.id, "builder", { provider: "claude", model: "claude-opus-5-5" });
        const runId = store.startRun({
          taskRef: ref.id,
          leaseId: lease.claim.leaseId,
          runner: "local-inv-adopt",
          role: "builder",
          provider: "claude",
          model: "claude-opus-5-5",
          branch: "toolroll/t-inv-adopt",
          worktree: wtDir,
          now,
          ...(auth !== null && auth.ok ? { route: auth.stamp } : {}),
        });

        const hostDir = createRunHostDir(dir, runId);
        const specPath = runHostSpecPath(hostDir);
        const specRaw = JSON.stringify({
          v: RUN_HOST_PROTOCOL_VERSION,
          runId,
          runtimeDist: dir,
          hostDir,
          transport: "plain",
          file: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: {},
          secretEnv: [],
          owner: `inv-${runId}`,
        });
        writeFileSync(specPath, specRaw, { mode: 0o600 });
        const specDigest = createHash("sha256").update(specRaw).digest("hex");
        const started = realProcessProbe.start(process.pid) ?? "2026-12-09T12:20:00.000Z";
        const record: RunHostRecord = {
          v: RUN_HOST_PROTOCOL_VERSION,
          runId,
          hostDir,
          specPath,
          specDigest,
          runtimeDist: dir,
          pid: process.pid,
          started,
          role: "builder",
          provider: "claude",
          model: "claude-opus-5-5",
          taskRef: ref.id,
          taskId: "t-inv-adopt",
          leaseId: lease.claim.leaseId,
          branch: "toolroll/t-inv-adopt",
          worktree: wtDir,
          phase: "build",
          lastSeq: 1,
          createdAt: now.toISOString(),
        };
        writeRunHostRecord(dir, record);

        const doneNonce = `STANDING-ORDERS-DONE-${String(opts.idx).padStart(16, "0")}.json`;
        const originalInvestigateDir = realpathSync(mkdtempSync(join(tmpdir(), "so-cmd-investigate-")));
        tempDirs.push(originalInvestigateDir);
        // The surviving agent writes its terminal handoff ONLY into the original investigate output dir (NOT worktree).
        writeFileSync(
          join(originalInvestigateDir, doneNonce),
          JSON.stringify({
            version: 2,
            status: "no-change",
            conclusion: "Surviving agent completed read-only investigation across worker restart.",
            changes: [],
            verification: [],
            followUps: [],
          }),
          { mode: 0o600 },
        );
        if (opts.mutateWorktreeBeforeAdopt) {
          writeFileSync(join(wtDir, "sneaky-before-adopt.txt"), "mutated before worker adoption\n", "utf8");
        }

        const adoptCtx: RunAdoptionContext = {
          v: RUN_HOST_PROTOCOL_VERSION,
          runId,
          role: "builder",
          taskId: "t-inv-adopt",
          taskRef: ref.id,
          leaseId: lease.claim.leaseId,
          runner: "local-inv-adopt",
          provider: "claude",
          model: "claude-opus-5-5",
          branch: "toolroll/t-inv-adopt",
          worktree: wtDir,
          baseRevision: baseSha,
          builder: {
            doneNonce,
            parkNonce: `STANDING-ORDERS-PARK-${String(opts.idx).padStart(16, "0")}.json`,
            proofNonce: `STANDING-ORDERS-PROOF-${String(opts.idx).padStart(16, "0")}.json`,
            proposalNonce: `STANDING-ORDERS-PROPOSAL-${String(opts.idx).padStart(16, "0")}.json`,
            rubricNonce: `STANDING-ORDERS-RUBRIC-${String(opts.idx).padStart(16, "0")}.json`,
            steerNonce: `STANDING-ORDERS-STEER-${String(opts.idx).padStart(16, "0")}`,
            progressNonce: `STANDING-ORDERS-PROGRESS-${String(opts.idx).padStart(16, "0")}.json`,
            statusNonce: "",
            evidenceRoot: evRoot,
            ...(opts.omitInvestigateContext
              ? {}
              : {
                  investigateMode: true,
                  investigateDir: originalInvestigateDir,
                  investigateBefore: originalBefore,
                }),
          },
          invoke: {
            phase: "build",
            authMode: "subscription",
            managedKeyPresent: false,
            codexLogin: null,
            piBilling: null,
            providerVersion: "2.1.0",
            spawnedAt: now.getTime(),
            startSessionId: null,
            resumeSessionId: null,
            networkMode: null,
            networkHostsCount: null,
            networkLoopback: null,
            networkVia: false,
            accumulateUsage: false,
          },
        };
        writeRunAdoptionContext(hostDir, adoptCtx);
        writeFileSync(
          runHostExitPath(hostDir),
          JSON.stringify({
            v: RUN_HOST_PROTOCOL_VERSION,
            runId,
            specDigest,
            hostPid: process.pid,
            hostStarted: started,
            code: 0,
            timedOut: false,
            notFound: false,
            stopped: false,
            stoppedByPlane: false,
            stdout: JSON.stringify({ type: "result", subtype: "success", result: "Done" }),
            stderr: "",
            sessionId: null,
            lastSeq: 1,
            finishedAt: now.toISOString(),
            error: null,
          }),
          { mode: 0o600 },
        );

        const persistedCtx = readRunAdoptionContext(hostDir);
        const res = await build(store, {
          taskId: "t-inv-adopt",
          taskRef: ref.id,
          runner: "local-inv-adopt",
          leaseId: lease.claim.leaseId,
          runId,
          worktree: wtDir,
          branch: "toolroll/t-inv-adopt",
          provider: "claude",
          model: "claude-opus-5-5",
          evidenceRoot: evRoot,
          now,
          adoptRunHost: { record, context: persistedCtx },
        });
        store.handle.prepare("DELETE FROM claim WHERE lease_id = ?").run(lease.claim.leaseId);
        return { res, originalInvestigateDir };
      };

      // 1. Clean adopted investigation: successor reads surviving agent's handoff from persisted investigateDir and succeeds!
      const clean = await runAdopted({ idx: 1 });
      expect(clean.res.ok, JSON.stringify(clean.res)).toBe(true);
      if (clean.res.ok && "committed" in clean.res) {
        expect(clean.res.committed).toBe(false);
        expect(clean.res.noChange).toBe(true);
        expect(clean.res.summary).toContain("Surviving agent completed read-only investigation");
      }
      expect(existsSync(clean.originalInvestigateDir)).toBe(false);
      expect(readFileSync(join(wtDir, "app.ts"), "utf8")).toBe("export const version = 2;\n");

      // 2. Surviving agent modified workspace BEFORE worker adoption: successor uses persisted originalBefore snapshot and REJECTS!
      const dirty = await runAdopted({ idx: 2, mutateWorktreeBeforeAdopt: true });
      expect(dirty.res.ok).toBe(false);
      if (!dirty.res.ok) expect(dirty.res.message).toContain("Investigate mode is read-only");
      rmSync(join(wtDir, "sneaky-before-adopt.txt"), { force: true });

      // 3. Missing persisted investigateDir/investigateBefore fails closed instead of creating a fresh empty dir.
      const missing = await runAdopted({ idx: 3, omitInvestigateContext: true });
      expect(missing.res.ok).toBe(false);
      if (!missing.res.ok) expect(missing.res.message).toContain("adoption record");
    } finally {
      store.close();
    }
  });
});
