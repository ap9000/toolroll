/**
 * Unified local memory tests (RM-MEMORY):
 * - Deterministic, atomic, fail-safe .toolroll/memory.md snapshot
 * - Bounded managed profile block sync (AGENTS.md, CLAUDE.md, GEMINI.md)
 * - Read-only MCP tools (search_memory, list_memory_decisions) with strict repo scoping
 * - Gemini CLI session log discovery and distillation in memory-pass.ts
 * - Library indexing and detail retrieval of .toolroll/memory.md
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mintCoordinator } from "./coordinator.js";
import { libraryActor } from "./library/access.js";
import { indexLibrary } from "./library/indexer.js";
import { libraryDetail } from "./library/items.js";
import { libraryList } from "./library/search.js";
import { callCoordinatorTool } from "./mcp-core.js";
import { geminiProjectDir, runMemoryPass } from "./memory-pass.js";
import {
  AGENT_PROFILE_FILES,
  MANAGED_MEMORY_END,
  MANAGED_MEMORY_MAX_BYTES,
  MANAGED_MEMORY_START,
  MEMORY_SNAPSHOT_REL,
  renderManagedMemoryBlock,
  renderMemorySnapshot,
  syncAgentProfileBlocks,
  updateManagedBlock,
  writeMemorySnapshot,
} from "./memory-snapshot.js";
import { changeKnowledge, knowledgeView } from "./project-knowledge.js";
import { recordDecision, retireDecision } from "./project-memory.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const T0 = new Date("2026-12-21T08:00:00.000Z");

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  writeFileSync(join(dir, "README.md"), "# Test Repo\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed");
}

function callToolJson(
  store: Store,
  token: string,
  enrolled: readonly string[],
  name: string,
  args: Record<string, unknown>,
): { isError: boolean; payload: Record<string, unknown> | string } {
  const outcome = callCoordinatorTool(
    {
      store,
      token,
      enrolled,
      canvasRepos: () => enrolled,
      clock: () => T0,
      readDecisions: new Set<number>(),
    },
    { name, arguments: args },
  );
  if (outcome.kind !== "result") throw new Error(`Unexpected JSON-RPC error: ${outcome.message}`);
  const content = outcome.result["content"] as { text: string }[];
  const text = content[0]?.text ?? "";
  const isError = outcome.result["isError"] === true;
  if (isError) return { isError: true, payload: text };
  return { isError: false, payload: JSON.parse(text) as Record<string, unknown> };
}

describe("RM-MEMORY unified local memory", () => {
  let root: string;
  let repoA: string;
  let repoB: string;
  let home: string;
  let store: Store;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "rm-memory-test-")));
    repoA = join(root, "repo-a");
    repoB = join(root, "repo-b");
    home = join(root, "home");
    initGitRepo(repoA);
    initGitRepo(repoB);
    mkdirSync(home, { recursive: true });
    store = openStore(join(root, "test.db"));
    if (!addApprover(store, "sam", T0).ok) throw new Error("failed to add approver");
    store.upsertProject(repoA, "Alpha", T0);
    store.upsertProject(repoB, "Beta", T0);
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("auto-writes deterministic .toolroll/memory.md on memory mutations and stays fail-safe when unwritable", () => {
    const view = knowledgeView(store, repoA, "sam");
    changeKnowledge(
      store,
      {
        repo: repoA,
        actor: "sam",
        identity: view.identity,
        revision: view.revision,
        action: "instructions",
        draft: { instructions: "Prefer atomic temp-file writes." },
      },
      T0,
    );

    const d1 = recordDecision(
      store,
      {
        repo: repoA,
        actor: "sam",
        draft: {
          claim: "Use SQLite FTS5 for local project memory search",
          why: "Zero external dependencies and fast local queries.",
          decidedAt: "2026-12-21T08:01:00.000Z",
        },
      },
      T0,
    );
    const d2 = recordDecision(
      store,
      {
        repo: repoA,
        actor: "sam",
        draft: {
          claim: "Keep managed profile blocks under 2KB",
          why: "Avoid bloating agent context windows on startup.",
          decidedAt: "2026-12-21T08:02:00.000Z",
        },
      },
      T0,
    );

    const snapPath = join(repoA, MEMORY_SNAPSHOT_REL);
    expect(existsSync(snapPath)).toBe(true);
    const firstText = readFileSync(snapPath, "utf8");
    expect(firstText).toContain(`[D-${d1.id}]`);
    expect(firstText).toContain(`[D-${d2.id}]`);
    expect(firstText).toContain("Prefer atomic temp-file writes.");
    // Deterministic ordering: D-1 appears before D-2
    expect(firstText.indexOf(`[D-${d1.id}]`)).toBeLessThan(firstText.indexOf(`[D-${d2.id}]`));

    // Re-rendering & rewriting with no changes produces byte-for-byte identical output and skips disk write
    expect(renderMemorySnapshot(store, repoA)).toBe(firstText);
    const secondWrite = writeMemorySnapshot(store, repoA);
    expect(secondWrite.written).toBe(false);
    expect(secondWrite.reason).toBe("unchanged");

    // Retiring a decision removes it from active snapshot
    retireDecision(store, { repo: repoA, actor: "sam", id: d1.id, reason: "Superseded by newer design." }, T0);
    const afterRetire = readFileSync(snapPath, "utf8");
    expect(afterRetire).not.toContain(`[D-${d1.id}]`);
    expect(afterRetire).toContain(`[D-${d2.id}]`);

    // Fail-safe when .toolroll cannot be created (blocked by a regular file): decision write still succeeds
    writeFileSync(join(repoB, ".toolroll"), "blocking file", "utf8");
    const blockedDecision = recordDecision(
      store,
      {
        repo: repoB,
        actor: "sam",
        draft: { claim: "Never crash SQLite writes when snapshot dir is unwritable", why: "Local disk errors are non-fatal." },
      },
      T0,
    );
    expect(blockedDecision.id).toBeGreaterThan(0);
    const failedWrite = writeMemorySnapshot(store, repoB);
    expect(failedWrite.written).toBe(false);
  });

  test("bounded managed-block sync preserves user prose, never creates unsolicited files, and enforces <= 2KB budget", () => {
    // Only CLAUDE.md exists initially; AGENTS.md and GEMINI.md do not
    const claudePath = join(repoA, "CLAUDE.md");
    const prefix = "# Project Guide\n\nHand-written prose before markers.\n\n";
    const suffix = "\n\n## Footer\nHand-written prose after markers.\n";
    writeFileSync(claudePath, `${prefix}${MANAGED_MEMORY_START}\nold stale content\n${MANAGED_MEMORY_END}${suffix}`, "utf8");

    // Insert 25 long decisions to stress-test the 2KB byte ceiling
    for (let i = 1; i <= 25; i += 1) {
      recordDecision(
        store,
        {
          repo: repoA,
          actor: "sam",
          draft: {
            claim: `Decision #${i}: Always validate deterministic serialization and bounded wire payloads for subsystem-${i}`,
            why: `Prevents regressions in subsystem-${i}.`,
            decidedAt: `2026-12-21T08:${String(i).padStart(2, "0")}:00.000Z`,
          },
        },
        T0,
      );
    }

    // AGENTS.md and GEMINI.md must NOT be created unsolicited
    expect(existsSync(join(repoA, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(repoA, "GEMINI.md"))).toBe(false);
    expect(AGENT_PROFILE_FILES).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

    // CLAUDE.md preserves exact prefix and suffix outside markers
    const claudeContent = readFileSync(claudePath, "utf8");
    expect(claudeContent.startsWith(prefix)).toBe(true);
    expect(claudeContent.endsWith(suffix)).toBe(true);
    expect(claudeContent).not.toContain("old stale content");

    // Managed block itself stays strictly <= MANAGED_MEMORY_MAX_BYTES (2048 bytes)
    const block = renderManagedMemoryBlock(store, repoA);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(MANAGED_MEMORY_MAX_BYTES);
    expect(block.startsWith(MANAGED_MEMORY_START)).toBe(true);
    expect(block.endsWith(MANAGED_MEMORY_END)).toBe(true);
    expect(block).toContain("Decision #25");
    expect(block).toContain(MEMORY_SNAPSHOT_REL);

    // Pure updateManagedBlock appends cleanly when markers are absent
    const appended = updateManagedBlock("# GEMINI\n\nUser notes.", block);
    expect(appended.startsWith("# GEMINI\n\nUser notes.\n\n")).toBe(true);
    expect(appended).toContain(block);

    // Existing GEMINI.md without markers gets appended when synced; AGENTS.md still skipped
    writeFileSync(join(repoA, "GEMINI.md"), "# Gemini Notes\n", "utf8");
    const syncRes = syncAgentProfileBlocks(store, repoA);
    expect(syncRes.updated).toContain("GEMINI.md");
    expect(syncRes.skipped).toContain("AGENTS.md");
    expect(existsSync(join(repoA, "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(repoA, "GEMINI.md"), "utf8")).toContain("# Gemini Notes");
    expect(readFileSync(join(repoA, "GEMINI.md"), "utf8")).toContain(MANAGED_MEMORY_START);
  });

  test("read-only MCP search_memory and list_memory_decisions respect repo allowlist, categories, and superseded history", () => {
    const dOld = recordDecision(
      store,
      {
        repo: repoA,
        actor: "sam",
        draft: {
          claim: "Store memory index in JSON flat files",
          why: "Initial prototype choice.",
          decidedAt: "2026-12-20T10:00:00.000Z",
        },
      },
      T0,
    );
    const dNew = recordDecision(
      store,
      {
        repo: repoA,
        actor: "sam",
        draft: {
          claim: "Store memory index in SQLite FTS5 tables",
          why: "Instant ranked search with transactional integrity.",
          supersedes: dOld.id,
          decidedAt: "2026-12-21T08:00:00.000Z",
        },
      },
      T0,
    );
    recordDecision(
      store,
      {
        repo: repoB,
        actor: "sam",
        draft: {
          claim: "Secret beta architecture using SQLite FTS5",
          why: "Must never leak to Alpha-only coordinator.",
        },
      },
      T0,
    );

    const minted = mintCoordinator(store, { name: "alpha-agent", repos: [repoA], by: "sam", now: T0 });
    const enrolled = [repoA, repoB];

    // search_memory returns only repoA hits, never repoB
    const searchRes = callToolJson(store, minted.token, enrolled, "search_memory", {
      query: "SQLite FTS5",
      category: "decision",
      limit: 10,
    });
    expect(searchRes.isError).toBe(false);
    const searchBody = searchRes.payload as { hits: { kind: string; repo: string; title: string }[]; notice: string };
    expect(searchBody.hits.length).toBe(1);
    expect(searchBody.hits[0]?.repo).toBe(repoA);
    expect(searchBody.hits[0]?.kind).toBe("decision");
    expect(searchBody.hits[0]?.title).toContain("SQLite FTS5");

    // Out-of-allowlist repo is refused
    const deniedSearch = callToolJson(store, minted.token, enrolled, "search_memory", {
      query: "SQLite",
      repo: repoB,
    });
    expect(deniedSearch.isError).toBe(true);

    // list_memory_decisions returns active decisions + recent superseded history
    const listRes = callToolJson(store, minted.token, enrolled, "list_memory_decisions", {
      repo: repoA,
      include_history: true,
    });
    expect(listRes.isError).toBe(false);
    const listBody = listRes.payload as {
      decisions: { id: number; status: string; claim: string }[];
      superseded: { id: number; status: string; claim: string }[];
    };
    expect(listBody.decisions.map(d => d.id)).toEqual([dNew.id]);
    expect(listBody.superseded.map(d => d.id)).toEqual([dOld.id]);

    // Out-of-allowlist repo is refused for list_memory_decisions
    const deniedList = callToolJson(store, minted.token, enrolled, "list_memory_decisions", { repo: repoB });
    expect(deniedList.isError).toBe(true);
  });

  test("memory-pass discovers and distills Gemini CLI session logs and gracefully no-ops when absent", async () => {
    const view = knowledgeView(store, repoA, "sam");
    changeKnowledge(
      store,
      {
        repo: repoA,
        actor: "sam",
        identity: view.identity,
        revision: view.revision,
        action: "instructions",
        draft: { instructions: "Always run quick-check before pushing." },
      },
      T0,
    );

    // Absent ~/.gemini gracefully no-ops
    const seenEmpty: string[] = [];
    await runMemoryPass(store, {
      repo: repoA,
      actor: "sam",
      home,
      analyzer: async ({ kind }) => {
        seenEmpty.push(kind);
        return { ok: true, text: JSON.stringify({ positive: [], negative: [], gaps: [] }) };
      },
    });
    expect(seenEmpty).toEqual([]);

    // Create a Gemini CLI session JSON under ~/.gemini/tmp/<sha256(repo)>/chats/session-1.json
    const chatsDir = join(geminiProjectDir(repoA, home), "chats");
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(
      join(chatsDir, "session-2026-12-21.json"),
      JSON.stringify({
        sessionId: "gem-1",
        messages: [
          { type: "user", content: "Please check memory snapshot tests." },
          {
            type: "gemini",
            content: [{ text: "Running vitest on memory-snapshot now." }],
            toolCalls: [{ name: "run_shell", args: { cmd: "npm test" }, result: "All tests passed." }],
          },
        ],
      }),
      "utf8",
    );

    const captured: { kind: string; trace: string }[] = [];
    await runMemoryPass(store, {
      repo: repoA,
      actor: "sam",
      home,
      analyzer: async ({ kind, trace }) => {
        captured.push({ kind, trace });
        return { ok: true, text: JSON.stringify({ positive: [], negative: [], gaps: [] }) };
      },
    });
    expect(captured.length).toBe(1);
    expect(captured[0]?.kind).toBe("gemini");
    expect(captured[0]?.trace).toContain("user: Please check memory snapshot tests.");
    expect(captured[0]?.trace).toContain("assistant: Running vitest on memory-snapshot now.");
    expect(captured[0]?.trace).toContain("tool run_shell:");
    expect(captured[0]?.trace).toContain("result: All tests passed.");
  });

  test("memory-pass finds Gemini CLI JSONL logs by projectHash or .project_root, including subagent folders, and skips other projects", async () => {
    const { createHash } = await import("node:crypto");
    const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
    const tmp = join(home, ".gemini", "tmp");
    const jsonl = (projectHash: string, user: string, answer: string) =>
      [
        { sessionId: "gem-" + user.length + "-" + answer.length, projectHash, startTime: "2026-12-21T07:00:00.000Z", lastUpdated: "2026-12-21T07:05:00.000Z" },
        { id: "m1", timestamp: "2026-12-21T07:00:01.000Z", type: "user", content: [{ text: user }] },
        {
          id: "m2",
          timestamp: "2026-12-21T07:00:09.000Z",
          type: "gemini",
          content: answer,
          toolCalls: [{ id: "t1", name: "run_shell_command", args: { command: "npm test" }, status: "success", result: [{ functionResponse: { id: "t1", name: "run_shell_command", response: { output: "ok" } } }] }],
        },
        { $set: { lastUpdated: "2026-12-21T07:05:00.000Z" } },
      ]
        .map(row => JSON.stringify(row))
        .join("\n") + "\n";

    // Newer Gemini CLI: a short-name folder with .project_root, holding a JSONL main session and a nested subagent log.
    const slugChats = join(tmp, "repo-a", "chats");
    mkdirSync(join(slugChats, "parent-session-id"), { recursive: true });
    writeFileSync(join(tmp, "repo-a", ".project_root"), repoA + "\n", "utf8");
    writeFileSync(join(slugChats, "session-2026-12-21T07-00-abcd1234.jsonl"), jsonl(hashOf(repoA), "Slug folder prompt.", "Slug folder answer."), "utf8");
    writeFileSync(join(slugChats, "parent-session-id", "subagent-1.jsonl"), jsonl(hashOf(repoA), "Subagent prompt.", "Subagent answer."), "utf8");

    // A short-name folder without .project_root: only the JSONL header's projectHash ties it to repoA.
    const bareChats = join(tmp, "repo-a-1", "chats");
    mkdirSync(bareChats, { recursive: true });
    writeFileSync(join(bareChats, "session-2026-12-21T07-10-bbbb2222.jsonl"), jsonl(hashOf(repoA), "Bare folder prompt.", "Bare folder answer."), "utf8");

    // Another project's sessions: its own .project_root, and a bare folder whose header hash is repoB's.
    const otherChats = join(tmp, "repo-b", "chats");
    mkdirSync(otherChats, { recursive: true });
    writeFileSync(join(tmp, "repo-b", ".project_root"), repoB + "\n", "utf8");
    writeFileSync(join(otherChats, "session-2026-12-21T07-20-cccc3333.jsonl"), jsonl(hashOf(repoB), "Other project prompt.", "Other project answer."), "utf8");
    const otherBare = join(tmp, "repo-b-1", "chats");
    mkdirSync(otherBare, { recursive: true });
    writeFileSync(join(otherBare, "session-2026-12-21T07-30-dddd4444.jsonl"), jsonl(hashOf(repoB), "Other bare prompt.", "Other bare answer."), "utf8");

    const captured: { kind: string; trace: string }[] = [];
    await runMemoryPass(store, {
      repo: repoA,
      actor: "sam",
      home,
      analyzer: async ({ kind, trace }) => {
        captured.push({ kind, trace });
        return { ok: true, text: JSON.stringify({ positive: [], negative: [], gaps: [] }) };
      },
    });
    expect(captured.every(one => one.kind === "gemini")).toBe(true);
    const traces = captured.map(one => one.trace).join("\n");
    expect(traces).toContain("user: Slug folder prompt.");
    expect(traces).toContain("assistant: Slug folder answer.");
    expect(traces).toContain("user: Subagent prompt.");
    expect(traces).toContain("user: Bare folder prompt.");
    expect(traces).toContain("tool run_shell_command:");
    expect(traces).not.toContain("Other project");
    expect(traces).not.toContain("Other bare");
    expect(captured.length).toBe(3);
  });

  test("Library indexes .toolroll/memory.md so global search finds settled decisions and detail returns full snapshot", () => {
    recordDecision(
      store,
      {
        repo: repoA,
        actor: "sam",
        draft: {
          claim: "Adopt deterministic markdown snapshots for cross-agent context",
          why: "Makes git history readable and searchable in Cmd+K.",
        },
      },
      T0,
    );

    indexLibrary(store, root, () => true, () => home);
    const actor = libraryActor(store, "sam", 1, () => true, "chat")!;
    const found = libraryList(actor, { q: "deterministic" }, T0);
    expect(found.count).toBeGreaterThanOrEqual(1);
    const hit = found.items.find(item => item.title.includes("Project Memory"));
    expect(hit).toBeDefined();
    expect(hit?.kind).toBe("reference");

    const detail = libraryDetail(actor, hit!.id, root, T0, () => home);
    expect(detail?.detail).toMatchObject({ type: "reference" });
    if (detail?.detail.type === "reference") {
      expect(detail.detail.content).toContain("Adopt deterministic markdown snapshots for cross-agent context");
    }
  });
});
