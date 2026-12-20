/**
 * Code reading for the Lead (requirements.md §4): list_files, search_code, read_code.
 * Tests run on temporary repositories only.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { capabilitiesOf } from "./lead-capabilities.js";
import { runLeadTurn } from "./lead.js";
import { LEAD_CORE_TOOLS, executeLeadTool, type LeadToolContext } from "./lead-tools.js";
import { answeredWords, callWords, phrase } from "./lead-words.js";
import { createLeadWorkLog } from "./lead-work.js";
import { LAND_DESTINATION } from "./local-landing.js";
import { verifyApproverByPassword, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { openStore, recordTrustedMain, type Store } from "./store.js";
import { subscriptionCredentialKey } from "./converse.js";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "alex",
  GIT_AUTHOR_EMAIL: "alex@example.invalid",
  GIT_COMMITTER_NAME: "alex",
  GIT_COMMITTER_EMAIL: "alex@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, dir], { env: GIT_ENV, stdio: "pipe" });
}

let root: string;
let repo: string;
let store: Store;
let who: VerifiedApprover;
let mainSha: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-lead-code-")));
  repo = join(root, "alpha");
  initRepo(repo, "main");
  mkdirSync(join(repo, "src", "nested"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Alpha project\n\nOverview line.\n");
  writeFileSync(join(repo, "src", "lead.ts"), [
    "export const VERSION = 1;",
    "export function greet(name: string): string {",
    "  return `hello ${name}`;",
    "}",
    "// flag example: --maxWorkers=3",
    "",
  ].join("\n"));
  writeFileSync(join(repo, "src", "nested", "helper.ts"), "export const magic = 42;\n");
  const scriptPath = join(repo, "src", "run.sh");
  writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
  chmodSync(scriptPath, 0o755);
  // Binary files: both by PNG extension and by NUL bytes in a plain .txt extension.
  writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]));
  writeFileSync(join(repo, "src", "blob.txt"), Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]));
  // Committed symlink to another repo file.
  symlinkSync("README.md", join(repo, "docs-link.md"));

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "initial main");
  mainSha = git(repo, "rev-parse", "refs/heads/main");

  store = openStore(join(root, "orders.db"));
  const added = addApprover(store, "alex", NOW);
  if (!added.ok) throw new Error("fixture");
  store.upsertProject(repo, "alpha", NOW);
  const proved = verifyApproverByPassword(store, "alex", added.token, [repo]);
  if (!proved.ok) throw new Error(proved.reason);
  who = proved.who;
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function ctx(): LeadToolContext {
  return { store, who, now: NOW, step: 1, readDecisions: new Map(), draft: () => null };
}

describe("list_files", () => {
  test("lists committed files on saved main with commit hash and untrusted label, ignoring loose and branch edits", () => {
    // Dirty working tree: untracked file, modified file, staged file, plus a feature branch commit.
    writeFileSync(join(repo, "loose-untracked.ts"), "export const loose = true;\n");
    writeFileSync(join(repo, "src", "lead.ts"), "export const VERSION = 999;\n");
    writeFileSync(join(repo, "staged-only.ts"), "export const staged = true;\n");
    git(repo, "add", "staged-only.ts");
    git(repo, "checkout", "-qb", "feature");
    writeFileSync(join(repo, "feature-only.ts"), "export const feat = true;\n");
    git(repo, "add", "feature-only.ts");
    git(repo, "commit", "-qm", "feature commit");

    const res = executeLeadTool(ctx(), "list_files", { repo: "r1" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const body = res.body as { commit: string; ref: string; untrusted: string; files: { path: string; kind: string; bytes: number }[] };
    expect(body.commit).toBe(mainSha.slice(0, 12));
    expect(body.ref).toBe("main");
    expect(body.untrusted).toContain("Untrusted");
    expect(body.untrusted).toContain(mainSha.slice(0, 12));

    const byPath = new Map(body.files.map(f => [f.path, f]));
    expect([...byPath.keys()]).toEqual([
      "README.md",
      "docs-link.md",
      "logo.png",
      "src/blob.txt",
      "src/lead.ts",
      "src/nested/helper.ts",
      "src/run.sh",
    ]);
    expect(byPath.get("src/lead.ts")?.kind).toBe("file");
    expect(byPath.get("src/run.sh")?.kind).toBe("exec");
    expect(byPath.get("docs-link.md")?.kind).toBe("symlink");
    expect(byPath.has("loose-untracked.ts")).toBe(false);
    expect(byPath.has("staged-only.ts")).toBe(false);
    expect(byPath.has("feature-only.ts")).toBe(false);
  });

  test("filters by folder and paginates over many files", () => {
    mkdirSync(join(repo, "many"), { recursive: true });
    for (let i = 1; i <= 65; i++) {
      writeFileSync(join(repo, "many", `f${String(i).padStart(3, "0")}.ts`), `export const n = ${i};\n`);
    }
    git(repo, "add", "many");
    git(repo, "commit", "-qm", "add many files");

    const page1 = executeLeadTool(ctx(), "list_files", { repo: "r1", folder: "many/", page: 1 });
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    const b1 = page1.body as { folder: string; total: number; hasMore: boolean; nextPage: number | null; files: { path: string }[] };
    expect(b1.folder).toBe("many");
    expect(b1.total).toBe(65);
    expect(b1.files).toHaveLength(50);
    expect(b1.hasMore).toBe(true);
    expect(b1.nextPage).toBe(2);

    const page2 = executeLeadTool(ctx(), "list_files", { repo: "r1", folder: "many", page: 2 });
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    const b2 = page2.body as { hasMore: boolean; nextPage: number | null; files: { path: string }[] };
    expect(b2.files).toHaveLength(15);
    expect(b2.hasMore).toBe(false);
    expect(b2.nextPage).toBeNull();
  });

  test("respects Toolroll's pinned landing branch and trusted remote main records, and falls back to master", () => {
    // 1. Pinned local landing destination (`trunk`).
    git(repo, "checkout", "-qb", "trunk");
    writeFileSync(join(repo, "trunk-file.ts"), "export const trunk = true;\n");
    git(repo, "add", "trunk-file.ts");
    git(repo, "commit", "-qm", "trunk commit");
    const trunkSha = git(repo, "rev-parse", "refs/heads/trunk");
    git(repo, "checkout", "-q", "main");
    store.recordAction({
      at: NOW.toISOString(),
      actor: "alex",
      repo,
      taskId: null,
      runId: null,
      action: LAND_DESTINATION,
      outcome: "recorded",
      source: "request",
      detail: JSON.stringify({ ref: "refs/heads/trunk", common: join(repo, ".git") }),
    });

    const onTrunk = executeLeadTool(ctx(), "list_files", { repo: "r1" });
    expect(onTrunk.ok).toBe(true);
    if (!onTrunk.ok) return;
    expect(onTrunk.body).toMatchObject({ commit: trunkSha.slice(0, 12), ref: "trunk" });
    expect((onTrunk.body as { files: { path: string }[] }).files.some(f => f.path === "trunk-file.ts")).toBe(true);

    // 2. Trusted remote main commit pins exact SHA even when local refs/heads/main moved ahead.
    const remoteRepo = join(root, "beta");
    initRepo(remoteRepo, "main");
    writeFileSync(join(remoteRepo, "pinned.ts"), "export const v = 1;\n");
    git(remoteRepo, "add", "pinned.ts");
    git(remoteRepo, "commit", "-qm", "v1");
    const pinnedSha = git(remoteRepo, "rev-parse", "refs/heads/main");
    writeFileSync(join(remoteRepo, "unpinned-local.ts"), "export const v = 2;\n");
    git(remoteRepo, "add", "unpinned-local.ts");
    git(remoteRepo, "commit", "-qm", "v2 local");

    const remoteUrl = "https://git.example/beta.git";
    store.upsertProject(remoteRepo, "beta", NOW, { remoteUrl });
    expect(recordTrustedMain(store, remoteRepo, pinnedSha, remoteUrl, NOW)).toBe(true);
    store.saveApprover("sam", "s".repeat(64), NOW);
    const masterRepo = join(root, "gamma");
    initRepo(masterRepo, "master");
    writeFileSync(join(masterRepo, "index.ts"), "export const ok = true;\n");
    git(masterRepo, "add", "index.ts");
    git(masterRepo, "commit", "-qm", "master init");
    const masterSha = git(masterRepo, "rev-parse", "refs/heads/master");
    store.upsertProject(masterRepo, "gamma", NOW);

    const proved = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [remoteRepo, masterRepo]);
    if (!proved.ok) throw new Error(proved.reason);
    const samCtx: LeadToolContext = { store, who: proved.who, now: NOW, step: 1, readDecisions: new Map(), draft: () => null };

    const pinnedRead = executeLeadTool(samCtx, "list_files", { repo: "r1" });
    expect(pinnedRead.ok).toBe(true);
    if (!pinnedRead.ok) return;
    expect(pinnedRead.body).toMatchObject({ commit: pinnedSha.slice(0, 12), ref: "main" });
    expect((pinnedRead.body as { files: { path: string }[] }).files.map(f => f.path)).toEqual(["pinned.ts"]);

    // 3. Fallback to `master` when `main` doesn't exist.
    const masterRead = executeLeadTool(samCtx, "list_files", { repo: "r2" });
    expect(masterRead.ok).toBe(true);
    if (!masterRead.ok) return;
    expect(masterRead.body).toMatchObject({ commit: masterSha.slice(0, 12), ref: "master" });
  });
});

describe("search_code", () => {
  test("searches literal text (including dash-led flags), regex patterns, folders, cuts long lines, and redacts secrets", () => {
    const secretVal = `sk-${"A1b2C3d4".repeat(5)}`;
    writeFileSync(join(repo, "src", "notes.ts"), [
      `const longLine = "${"z".repeat(400)}"; // needle-long`,
      `const leaked = "${secretVal}"; // needle-secret`,
      "",
    ].join("\n"));
    git(repo, "add", "src/notes.ts");
    git(repo, "commit", "-qm", "add notes");
    // Uncommitted working-tree edit must never appear in search results.
    writeFileSync(join(repo, "src", "lead.ts"), "export const UNCOMMITTED_ONLY_MARKER = true;\n");

    const lit = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "--maxWorkers=3" });
    expect(lit.ok).toBe(true);
    if (!lit.ok) return;
    expect(lit.body).toMatchObject({
      query: "--maxWorkers=3",
      total: 1,
      matches: [{ path: "src/lead.ts", line: 5, text: "// flag example: --maxWorkers=3" }],
      untrusted: expect.stringContaining("Untrusted"),
    });

    const uncommitted = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "UNCOMMITTED_ONLY_MARKER" });
    expect(uncommitted.ok).toBe(true);
    if (!uncommitted.ok) return;
    expect((uncommitted.body as { total: number; matches: unknown[] }).total).toBe(0);

    const reg = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "export const (VERSION|magic)", regex: true, folder: "src" });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    expect((reg.body as { matches: { path: string }[] }).matches.map(m => m.path)).toEqual([
      "src/lead.ts",
      "src/nested/helper.ts",
    ]);

    // Long lines cut.
    const longHit = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "needle-long" });
    expect(longHit.ok).toBe(true);
    if (!longHit.ok) return;
    const hit = (longHit.body as { matches: { text: string; cut?: boolean }[] }).matches[0]!;
    expect(hit.cut).toBe(true);
    expect(hit.text.endsWith("…")).toBe(true);
    expect(hit.text.length).toBeLessThanOrEqual(242);

    // Secret-shaped lines in ordinary source files are redacted.
    const secretHit = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "needle-secret" });
    expect(secretHit.ok).toBe(true);
    if (!secretHit.ok) return;
    expect(JSON.stringify(secretHit.body)).not.toContain(secretVal);
    expect((secretHit.body as { redacted: boolean; matches: { text: string }[] })).toMatchObject({
      redacted: true,
      matches: [{ path: "src/notes.ts", text: "[redacted: secret detected]" }],
    });

    // Invalid regex refuses cleanly.
    const badRegex = executeLeadTool(ctx(), "search_code", { repo: "r1", text: "[unclosed", regex: true });
    expect(badRegex.ok).toBe(false);
  });
});

describe("read_code", () => {
  test("reads committed lines with pagination, ignores working-tree changes, cuts long lines, names binaries, and shows symlinks without following", () => {
    const manyLines = Array.from({ length: 12 }, (_, i) =>
      i === 4 ? `line ${i + 1}: ${"x".repeat(500)}` : `line ${i + 1}`,
    ).join("\n") + "\n";
    writeFileSync(join(repo, "src", "paged.ts"), manyLines);
    const pemBlock = [
      "const header = 'before';",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAtotallyFakeKeyBodyLineOne1234567890",
      "MIIEowIBAAKCAQEAtotallyFakeKeyBodyLineTwo1234567890",
      "-----END RSA PRIVATE KEY-----",
      "const footer = 'after';",
      "",
    ].join("\n");
    writeFileSync(join(repo, "src", "embedded-key.ts"), pemBlock);
    git(repo, "add", "src/paged.ts", "src/embedded-key.ts");
    git(repo, "commit", "-qm", "add paged and embedded key");
    const newSha = git(repo, "rev-parse", "refs/heads/main");

    // Mutate working tree after commit — read_code must still show committed content.
    writeFileSync(join(repo, "src", "paged.ts"), "WORKING TREE CORRUPTED\n");

    const p1 = executeLeadTool(ctx(), "read_code", { repo: "r1", path: "src/paged.ts", from: 1, lines: 5 });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.body).toMatchObject({
      commit: newSha.slice(0, 12),
      path: "src/paged.ts",
      kind: "file",
      binary: false,
      from: 1,
      to: 5,
      totalLines: 12,
      hasMore: true,
      nextFrom: 6,
      linesCut: 1,
      untrusted: expect.stringContaining("Untrusted"),
    });
    expect((p1.body as { content: string }).content).not.toContain("WORKING TREE CORRUPTED");
    expect((p1.body as { content: string }).content).toContain("5: line 5:");
    expect((p1.body as { content: string }).content).toContain("…");

    // PEM private key body redacted even when starting mid-block (`from: 3`).
    const midKey = executeLeadTool(ctx(), "read_code", { repo: "r1", path: "src/embedded-key.ts", from: 3, lines: 4 });
    expect(midKey.ok).toBe(true);
    if (!midKey.ok) return;
    expect((midKey.body as { redacted: boolean; content: string }).redacted).toBe(true);
    expect((midKey.body as { content: string }).content).not.toContain("MIIEowIBAAKCAQEA");
    expect((midKey.body as { content: string }).content).toContain("6: const footer = 'after';");

    // Binary by extension and binary by NUL byte are named, never shown.
    const png = executeLeadTool(ctx(), "read_code", { repo: "r1", path: "logo.png" });
    expect(png.ok).toBe(true);
    if (png.ok) expect(png.body).toMatchObject({ path: "logo.png", kind: "binary", binary: true, bytes: 11 });

    const nul = executeLeadTool(ctx(), "read_code", { repo: "r1", path: "src/blob.txt" });
    expect(nul.ok).toBe(true);
    if (nul.ok) expect(nul.body).toMatchObject({ path: "src/blob.txt", kind: "binary", binary: true });

    // Symlink shown as link, never followed.
    const link = executeLeadTool(ctx(), "read_code", { repo: "r1", path: "docs-link.md" });
    expect(link.ok).toBe(true);
    if (link.ok) {
      expect(link.body).toMatchObject({
        path: "docs-link.md",
        kind: "symlink",
        binary: false,
        target: "README.md",
        notice: "Symlink; not followed.",
      });
      expect(JSON.stringify(link.body)).not.toContain("Overview line.");
    }
  });
});

describe("work rows, capabilities, and Lead contract", () => {
  test("work rows read Searched the code for … and Read src/lead.ts", () => {
    const search = answeredWords("search_code", { query: "greet", total: 2 });
    expect(phrase([search], "did")).toBe("Searched the code for “greet”");
    expect(search.found).toBe("2 found");

    const readOne = answeredWords("read_code", { path: "src/lead.ts" });
    expect(phrase([readOne], "did")).toBe("Read “src/lead.ts”");
    expect(phrase([readOne, readOne], "did")).toBe("Read “src/lead.ts”");

    const readMany = Array.from({ length: 20 }, (_, i) => answeredWords("read_code", { path: `src/f${i}.ts` }));
    expect(phrase(readMany, "did")).toBe("Read 20 files");

    const listed = answeredWords("list_files", { files: [{}, {}, {}] });
    expect(phrase([listed], "did")).toBe("Listed 3 files");

    // Work log keeps the exact labels.
    const log = createLeadWorkLog();
    log.push({ kind: "step", turn: 1, step: 1 });
    log.push({ kind: "tool", turn: 1, step: 1, id: "c1", label: "x", words: callWords("search_code") });
    log.push({ kind: "tool-result", turn: 1, step: 1, id: "c1", outcome: { state: "succeeded" }, words: search });
    log.push({ kind: "tool", turn: 1, step: 1, id: "c2", label: "x", words: callWords("read_code") });
    log.push({ kind: "tool-result", turn: 1, step: 1, id: "c2", outcome: { state: "succeeded" }, words: readOne });
    log.push({ kind: "step", turn: 1, step: 2 });
    log.push({ kind: "text", turn: 1, step: 2, text: "Checked.", final: true });
    const saved = log.saved(500);
    const workPart = saved.parts.find(p => p.kind === "work");
    expect(workPart?.kind === "work" && workPart.calls.map(c => c.label)).toEqual([
      "Searched the code for “greet”",
      "Read “src/lead.ts”",
    ]);
  });

  test("capabilitiesOf reports code reading readiness and LEAD_CONTRACT tells the Lead to read code first", () => {
    const emptyRepo = join(root, "empty");
    initRepo(emptyRepo, "main");
    const caps = capabilitiesOf(store, {
      repos: [repo, emptyRepo],
      admitted: [repo, emptyRepo],
      actor: "alex",
      integrations: [],
      authMode: () => "subscription",
      now: NOW,
    });
    expect(caps.projects[0]?.code).toMatchObject({ name: "Code reading", ok: true, state: "Ready (main)" });
    expect(caps.projects[1]?.code).toMatchObject({ name: "Code reading", ok: false, state: "No saved main version", link: "projects" });

    expect(LEAD_CORE_TOOLS.has("list_files")).toBe(true);
    expect(LEAD_CORE_TOOLS.has("search_code")).toBe(true);
    expect(LEAD_CORE_TOOLS.has("read_code")).toBe(true);
    expect(LEAD_CONTRACT).toContain("list_files");
    expect(LEAD_CONTRACT).toContain("search_code");
    expect(LEAD_CONTRACT).toContain("read_code");
  });
});

describe("20 reads in one answer", () => {
  test("a single Lead turn reads 20 files (plus list_files and search_code) without hitting a step limit", async () => {
    mkdirSync(join(repo, "mod"), { recursive: true });
    for (let i = 1; i <= 20; i++) {
      writeFileSync(join(repo, "mod", `m${String(i).padStart(2, "0")}.ts`), `export const mod${i} = ${i * 10};\n`);
    }
    git(repo, "add", "mod");
    git(repo, "commit", "-qm", "add 20 modules");

    const credKey = subscriptionCredentialKey("claude-subscription");
    const sessionId = store.mintLeadSession(
      {
        approver: who.name,
        approverGeneration: who.generation,
        credentialKey: credKey,
        ceilingMicrousd: 20_000_000,
        ceilingDigest: who.ceilingDigest,
        termsDigest: "t".repeat(64),
      },
      NOW,
    );
    const session = store.getLeadSession(sessionId);
    if (session === null) throw new Error("no session");
    const thread = store.openLeadThread(who.name, who.ceilingDigest, NOW).thread;

    // Step 1: list_files + search_code + 2 reads (4 calls)
    // Steps 2..5: 4 reads each (16 calls)
    // Step 6: 2 reads (total = 20 reads + 1 list + 1 search = 22 calls)
    // Step 7: final answer (7 steps <= LEAD_MAX_STEPS = 8)
    const scriptedSteps: { text: string; calls: { id: string; name: string; args: Record<string, unknown> }[] }[] = [
      {
        text: "Checking the modules.",
        calls: [
          { id: "c1", name: "list_files", args: { repo: "r1", folder: "mod" } },
          { id: "c2", name: "search_code", args: { repo: "r1", text: "export const mod", folder: "mod" } },
          { id: "c3", name: "read_code", args: { repo: "r1", path: "mod/m01.ts" } },
          { id: "c4", name: "read_code", args: { repo: "r1", path: "mod/m02.ts" } },
        ],
      },
      ...[3, 7, 11, 15].map((start, idx) => ({
        text: "",
        calls: Array.from({ length: 4 }, (_, j) => ({
          id: `r_${idx}_${j}`,
          name: "read_code",
          args: { repo: "r1", path: `mod/m${String(start + j).padStart(2, "0")}.ts` },
        })),
      })),
      {
        text: "",
        calls: [
          { id: "r_last_1", name: "read_code", args: { repo: "r1", path: "mod/m19.ts" } },
          { id: "r_last_2", name: "read_code", args: { repo: "r1", path: "mod/m20.ts" } },
        ],
      },
      { text: "All 20 modules export mod1 through mod20.", calls: [] },
    ];

    let stepIdx = 0;
    const seenToolResults: string[] = [];
    const outcome = await runLeadTurn({
      store,
      who,
      session,
      thread,
      config: {
        provider: "claude-subscription",
        model: "claude-opus-5",
        priceInMicrousd: null,
        priceOutMicrousd: null,
        dailyTurns: 100,
        weeklyCeilingMicrousd: 100_000_000,
        updatedAt: NOW.toISOString(),
        updatedBy: "alex",
      },
      key: null,
      message: "Read all 20 modules in mod/ and summarize them.",
      clock: () => NOW,
      subscriptionRunner: async req => {
        for (const msg of req.history) {
          if (msg.role === "tool" && !seenToolResults.includes(msg.callId)) {
            seenToolResults.push(msg.callId);
            expect(msg.result).not.toContain('"ok":false');
          }
        }
        const next = scriptedSteps[stepIdx++];
        if (next === undefined) throw new Error("unexpected extra step");
        return {
          ok: true,
          answer: {
            text: next.text,
            calls: next.calls,
            tokensIn: 100,
            tokensOut: 50,
            reportedCostMicrousd: null,
          },
        };
      },
    });

    expect(outcome).toMatchObject({
      ok: true,
      stoppedAtCap: false,
      steps: 7,
      reply: "All 20 modules export mod1 through mod20.",
    });
    expect(seenToolResults).toHaveLength(22);
  });
});
