/**
 * Code reading for the Lead (requirements.md §4): list_files, search_code, read_code.
 * Tests run through the real off-loop dispatcher pipeline on temporary Git repositories only.
 */
import { privateKeys } from "../test/key-formats.js";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { until } from "../test/flexible-thread-world.js";
import { LEAD_TOOL_RESULT_CAP_BYTES, subscriptionCredentialKey } from "./converse.js";
import { capabilitiesOf } from "./lead-capabilities.js";
import { CODE_LIMITS } from "./lead-code.js";
import { MAX_LEAD_CODE_THREADS, closeIdleLeadCodeWorkersForTest, leadCodePoolStatsForTest, runLeadCodeOffLoop } from "./lead-code-off-loop.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { createLeadDispatcher } from "./lead-dispatch.js";
import { leadToolLabel } from "./lead-progress.js";
import { LEAD_CORE_TOOLS, executeLeadTool, leadViewContextFor, toolResultBytes, type LeadToolContext, type LeadToolResult } from "./lead-tools.js";
import { answeredWords, callWords, phrase } from "./lead-words.js";
import { createLeadWorkLog } from "./lead-work.js";
import { runLeadTurn } from "./lead.js";
import { LAND_DESTINATION } from "./local-landing.js";
import { verifyApproverByPassword, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { addApprover } from "./scope.js";
import { openStore, recordTrustedMain, type Store } from "./store.js";
import { composeSubscriptionLeadParts } from "./subscription-chat.js";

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
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

const ADVERTISED_CODE = new Set(["list_files", "search_code", "read_code"]);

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

function realGitPath(): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "git");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("git not found on PATH");
}

function parseDispatchResult(handled: { result: string } | { ended: unknown }): LeadToolResult {
  if ("ended" in handled) throw new Error(`unexpected turn end: ${JSON.stringify(handled.ended)}`);
  const parsed = JSON.parse(handled.result) as Record<string, unknown>;
  if (parsed["ok"] === false && typeof parsed["message"] === "string") {
    return { ok: false, message: parsed["message"] };
  }
  return { ok: true, body: parsed };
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
  writeFileSync(join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]));
  writeFileSync(join(repo, "src", "blob.txt"), Buffer.from([0x61, 0x62, 0x00, 0x63, 0x64]));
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
  vi.unstubAllEnvs();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

afterAll(async () => {
  await closeIdleLeadCodeWorkersForTest();
});

function ctx(principal: VerifiedApprover = who): LeadToolContext {
  return { store, who: principal, now: NOW, step: 1, readDecisions: new Map(), draft: () => null };
}

function makeDispatcher(
  principal: VerifiedApprover = who,
  opts?: { turn?: number; signal?: AbortSignal; codeReadOptions?: { timeoutMs?: number; regexTimeoutMs?: number; cancelGraceMs?: number }; recheck?: () => Promise<string | null> },
) {
  return createLeadDispatcher<string>({
    turn: opts?.turn ?? 0,
    thread: 0,
    view: leadViewContextFor(store, principal),
    clock: () => NOW,
    progress: () => undefined,
    watched: false,
    recheck: opts?.recheck ?? (async () => null),
    context: { store, who: principal, draft: () => null },
    ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
    ...(opts?.codeReadOptions === undefined ? {} : { codeReadOptions: opts.codeReadOptions }),
  });
}

async function callCode(
  name: "list_files" | "search_code" | "read_code",
  args: Record<string, unknown>,
  principal: VerifiedApprover = who,
): Promise<LeadToolResult> {
  const dispatcher = makeDispatcher(principal);
  const handled = await dispatcher.call({ name, args }, { step: 1, index: 0, advertised: ADVERTISED_CODE });
  return parseDispatchResult(handled);
}

describe("list_files", () => {
  test("lists committed files on saved main with commit hash and untrusted label, ignoring loose and branch edits", async () => {
    writeFileSync(join(repo, "loose-untracked.ts"), "export const loose = true;\n");
    writeFileSync(join(repo, "src", "lead.ts"), "export const VERSION = 999;\n");
    writeFileSync(join(repo, "staged-only.ts"), "export const staged = true;\n");
    git(repo, "add", "staged-only.ts");
    git(repo, "checkout", "-qb", "feature");
    writeFileSync(join(repo, "feature-only.ts"), "export const feat = true;\n");
    git(repo, "add", "feature-only.ts");
    git(repo, "commit", "-qm", "feature commit");

    const res = await callCode("list_files", { repo: "r1" });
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

  test("filters by folder and paginates over many files", async () => {
    mkdirSync(join(repo, "many"), { recursive: true });
    for (let i = 1; i <= 65; i++) {
      writeFileSync(join(repo, "many", `f${String(i).padStart(3, "0")}.ts`), `export const n = ${i};\n`);
    }
    git(repo, "add", "many");
    git(repo, "commit", "-qm", "add many files");

    const page1 = await callCode("list_files", { repo: "r1", folder: "many/", page: 1 });
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    const b1 = page1.body as { folder: string; total: number; hasMore: boolean; nextPage: number | null; files: { path: string }[] };
    expect(b1.folder).toBe("many");
    expect(b1.total).toBe(65);
    expect(b1.files).toHaveLength(50);
    expect(b1.hasMore).toBe(true);
    expect(b1.nextPage).toBe(2);

    const page2 = await callCode("list_files", { repo: "r1", folder: "many", page: 2 });
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    const b2 = page2.body as { hasMore: boolean; nextPage: number | null; files: { path: string }[] };
    expect(b2.files).toHaveLength(15);
    expect(b2.hasMore).toBe(false);
    expect(b2.nextPage).toBeNull();
  });

  test("packs 120 long paths across pages by both count and byte budget with no skips and no repeats", async () => {
    const deepDir = join(
      "long-paths",
      "segment-01-aaaaaaaaaaaaaaaaaaaaaaaa",
      "segment-02-bbbbbbbbbbbbbbbbbbbbbbbb",
      "segment-03-cccccccccccccccccccccccc",
      "segment-04-dddddddddddddddddddddddd",
      "segment-05-eeeeeeeeeeeeeeeeeeeeeeee",
      "segment-06-ffffffffffffffffffffffff",
    );
    mkdirSync(join(repo, deepDir), { recursive: true });
    const expected: string[] = [];
    for (let i = 1; i <= 120; i++) {
      const file = `${"long-module-name-".repeat(11)}${String(i).padStart(3, "0")}.ts`;
      const rel = `${deepDir}/${file}`;
      expected.push(rel);
      writeFileSync(join(repo, rel), `export const idx = ${i};\n`);
    }
    expected.sort();
    git(repo, "add", "long-paths");
    git(repo, "commit", "-qm", "add 120 long paths");

    const collected: string[] = [];
    const pageSizes: number[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const res = await callCode("list_files", { repo: "r1", folder: "long-paths", page });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(toolResultBytes(JSON.stringify(res.body))).toBeLessThanOrEqual(LEAD_TOOL_RESULT_CAP_BYTES);
      const body = res.body as { total: number; hasMore: boolean; nextPage: number | null; files: { path: string }[] };
      expect(body.total).toBe(120);
      pageSizes.push(body.files.length);
      for (const f of body.files) collected.push(f.path);
      expect(body.hasMore).toBe(body.nextPage !== null);
      page = body.nextPage;
    }

    // Byte budget must split pages below listPageSize (50) — proving the old skipping bug would have dropped items.
    expect(pageSizes.some(n => n < CODE_LIMITS.listPageSize)).toBe(true);
    expect(pageSizes.length).toBeGreaterThan(3);
    expect(collected).toHaveLength(120);
    expect(new Set(collected).size).toBe(120);
    expect(collected).toEqual(expected);
  });

  test("respects Toolroll's pinned landing branch and trusted remote main records, and falls back to master", async () => {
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

    const onTrunk = await callCode("list_files", { repo: "r1" });
    expect(onTrunk.ok).toBe(true);
    if (!onTrunk.ok) return;
    expect(onTrunk.body).toMatchObject({ commit: trunkSha.slice(0, 12), ref: "trunk" });
    expect((onTrunk.body as { files: { path: string }[] }).files.some(f => f.path === "trunk-file.ts")).toBe(true);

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

    const pinnedRead = await callCode("list_files", { repo: "r1" }, proved.who);
    expect(pinnedRead.ok).toBe(true);
    if (!pinnedRead.ok) return;
    expect(pinnedRead.body).toMatchObject({ commit: pinnedSha.slice(0, 12), ref: "main" });
    expect((pinnedRead.body as { files: { path: string }[] }).files.map(f => f.path)).toEqual(["pinned.ts"]);

    const masterRead = await callCode("list_files", { repo: "r2" }, proved.who);
    expect(masterRead.ok).toBe(true);
    if (!masterRead.ok) return;
    expect(masterRead.body).toMatchObject({ commit: masterSha.slice(0, 12), ref: "master" });
  });
});

describe("search_code", () => {
  test("searches literal text (including dash-led flags), regex patterns, folders, cuts long lines, and redacts secrets", async () => {
    const secretVal = `sk-${"A1b2C3d4".repeat(5)}`;
    writeFileSync(join(repo, "src", "notes.ts"), [
      `const longLine = "${"z".repeat(400)}"; // needle-long`,
      `const leaked = "${secretVal}"; // needle-secret`,
      "",
    ].join("\n"));
    git(repo, "add", "src/notes.ts");
    git(repo, "commit", "-qm", "add notes");
    writeFileSync(join(repo, "src", "lead.ts"), "export const UNCOMMITTED_ONLY_MARKER = true;\n");

    const lit = await callCode("search_code", { repo: "r1", text: "--maxWorkers=3" });
    expect(lit.ok).toBe(true);
    if (!lit.ok) return;
    expect(lit.body).toMatchObject({
      query: "--maxWorkers=3",
      total: 1,
      matches: [{ path: "src/lead.ts", line: 5, text: "// flag example: --maxWorkers=3" }],
      untrusted: expect.stringContaining("Untrusted"),
    });

    const uncommitted = await callCode("search_code", { repo: "r1", text: "UNCOMMITTED_ONLY_MARKER" });
    expect(uncommitted.ok).toBe(true);
    if (!uncommitted.ok) return;
    expect((uncommitted.body as { total: number; matches: unknown[] }).total).toBe(0);

    const reg = await callCode("search_code", { repo: "r1", text: "export const (VERSION|magic)", regex: true, folder: "src" });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    expect((reg.body as { matches: { path: string }[] }).matches.map(m => m.path)).toEqual([
      "src/lead.ts",
      "src/nested/helper.ts",
    ]);

    const longHit = await callCode("search_code", { repo: "r1", text: "needle-long" });
    expect(longHit.ok).toBe(true);
    if (!longHit.ok) return;
    const hit = (longHit.body as { matches: { text: string; cut?: boolean }[] }).matches[0]!;
    expect(hit.cut).toBe(true);
    expect(hit.text.endsWith("…")).toBe(true);
    expect(hit.text.length).toBeLessThanOrEqual(242);

    const secretHit = await callCode("search_code", { repo: "r1", text: "needle-secret" });
    expect(secretHit.ok).toBe(true);
    if (!secretHit.ok) return;
    expect(JSON.stringify(secretHit.body)).not.toContain(secretVal);
    expect((secretHit.body as { redacted: boolean; matches: { text: string }[] })).toMatchObject({
      redacted: true,
      matches: [{ path: "src/notes.ts", text: "[redacted: secret detected]" }],
    });

    const badRegex = await callCode("search_code", { repo: "r1", text: "[unclosed", regex: true });
    expect(badRegex.ok).toBe(false);
  });

  test("packs 120 long matches across pages by both count and byte budget with no skips and no repeats", async () => {
    const deepDir = join(
      "long-matches",
      "package-one-aaaaaaaaaaaaaaaaaaaaaaaa",
      "package-two-bbbbbbbbbbbbbbbbbbbbbbbb",
      "package-three-cccccccccccccccccccccc",
      "package-four-ddddddddddddddddddddddd",
      "package-five-eeeeeeeeeeeeeeeeeeeeeee",
    );
    mkdirSync(join(repo, deepDir), { recursive: true });
    const expectedKeys = new Set<string>();
    // 12 files × 10 matches each = 120 long matches (~650 embedded bytes each -> ~23 matches/page < searchPageSize 30).
    for (let f = 1; f <= 12; f++) {
      const rel = `${deepDir}/${"long-matching-module-".repeat(8)}${String(f).padStart(2, "0")}.ts`;
      const lines: string[] = [];
      for (let l = 1; l <= 10; l++) {
        const line = `export const hit_${f}_${l} = "LONG_MATCH_TOKEN_${String(f).padStart(2, "0")}_${String(l).padStart(2, "0")}_${"m".repeat(180)}";`;
        lines.push(line);
        expectedKeys.add(`${rel}:${l}:${line}`);
      }
      writeFileSync(join(repo, rel), `${lines.join("\n")}\n`);
    }
    git(repo, "add", "long-matches");
    git(repo, "commit", "-qm", "add 120 long matches");

    const seenKeys: string[] = [];
    const pageSizes: number[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const res = await callCode("search_code", { repo: "r1", text: "LONG_MATCH_TOKEN_", folder: "long-matches", page });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(toolResultBytes(JSON.stringify(res.body))).toBeLessThanOrEqual(LEAD_TOOL_RESULT_CAP_BYTES);
      const body = res.body as {
        total: number;
        hasMore: boolean;
        nextPage: number | null;
        truncated: boolean;
        matches: { path: string; line: number; text: string }[];
      };
      expect(body.total).toBe(120);
      expect(body.truncated).toBe(false);
      pageSizes.push(body.matches.length);
      for (const m of body.matches) seenKeys.push(`${m.path}:${m.line}:${m.text}`);
      expect(body.hasMore).toBe(body.nextPage !== null);
      page = body.nextPage;
    }

    expect(pageSizes.some(n => n < CODE_LIMITS.searchPageSize)).toBe(true);
    expect(pageSizes.length).toBeGreaterThan(4);
    expect(seenKeys).toHaveLength(120);
    expect(new Set(seenKeys).size).toBe(120);
    expect(new Set(seenKeys)).toEqual(expectedKeys);
  });

  test("uses --threads=4 for plain searches and --threads=1 for regex searches", async () => {
    const fakeBin = join(root, "threads-bin");
    const argLog = join(root, "grep-args.log");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "grep" ]; then',
        `    printf '%s\\n' "$*" >> "${argLog}"`,
        "    break",
        "  fi",
        "done",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

    const plain = await callCode("search_code", { repo: "r1", text: "VERSION" });
    expect(plain.ok).toBe(true);
    const regex = await callCode("search_code", { repo: "r1", text: "VERSION|magic", regex: true });
    expect(regex.ok).toBe(true);

    const lines = readFileSync(argLog, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("--threads=4");
    expect(lines[0]).not.toContain("--threads=1");
    expect(lines[1]).toContain("--threads=1");
    expect(lines[1]).not.toContain("--threads=4");
  });

  test("reports truncated when a single file has more than searchMaxPerFile matches, not at the exact limit or in sensitive files", async () => {
    const exactLines = Array.from({ length: CODE_LIMITS.searchMaxPerFile }, (_, i) => `const exact_${i} = "EXACT_LIMIT_TOKEN";`).join("\n");
    const overLines = Array.from({ length: CODE_LIMITS.searchMaxPerFile + 5 }, (_, i) => `const over_${i} = "OVER_LIMIT_TOKEN";`).join("\n");
    const secretLines = Array.from({ length: CODE_LIMITS.searchMaxPerFile + 5 }, (_, i) => `SECRET_LINE_${i}=SENSITIVE_OVER_TOKEN`).join("\n");
    writeFileSync(join(repo, "src", "exact-limit.ts"), `${exactLines}\n`);
    writeFileSync(join(repo, "src", "over-limit-a.ts"), `${overLines}\n`);
    writeFileSync(join(repo, "src", "over-limit-b.ts"), `const b1 = "OVER_LIMIT_TOKEN";\nconst b2 = "OVER_LIMIT_TOKEN";\n`);
    writeFileSync(join(repo, ".env.local"), `${secretLines}\n`);
    writeFileSync(join(repo, "src", "visible-sibling.ts"), `const s1 = "SENSITIVE_OVER_TOKEN";\nconst s2 = "SENSITIVE_OVER_TOKEN";\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "add per-file limit fixtures");

    const exact = await callCode("search_code", { repo: "r1", text: "EXACT_LIMIT_TOKEN" });
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      const body = exact.body as { total: number; truncated: boolean; matches: { path: string; line: number }[] };
      expect(body.total).toBe(CODE_LIMITS.searchMaxPerFile);
      expect(body.matches).toHaveLength(CODE_LIMITS.searchMaxPerFile);
      expect(body.truncated).toBe(false);
    }

    const over = await callCode("search_code", { repo: "r1", text: "OVER_LIMIT_TOKEN" });
    expect(over.ok).toBe(true);
    if (over.ok) {
      const body = over.body as { total: number; truncated: boolean; matches: { path: string; line: number }[] };
      expect(body.truncated).toBe(true);
      expect(body.total).toBe(CODE_LIMITS.searchMaxPerFile + 2);
      expect(body.matches.filter(m => m.path === "src/over-limit-a.ts")).toHaveLength(CODE_LIMITS.searchMaxPerFile);
      expect(body.matches.filter(m => m.path === "src/over-limit-b.ts")).toHaveLength(2);
    }

    // Extra matches inside a sensitive file must never leak via truncated: true.
    const secret = await callCode("search_code", { repo: "r1", text: "SENSITIVE_OVER_TOKEN" });
    expect(secret.ok).toBe(true);
    if (secret.ok) {
      const body = secret.body as { total: number; truncated: boolean; matches: { path: string }[] };
      expect(body.total).toBe(2);
      expect(body.matches.every(m => m.path === "src/visible-sibling.ts")).toBe(true);
      expect(body.truncated).toBe(false);
    }
  });
});

describe("read_code", () => {
  test("no line of a private key is read or found, from its first line, its middle or its last", async () => {
    const files = Object.entries(privateKeys).map(([name, make], n) => {
      const { text, body } = make("read " + name), lines = ["const before = 1;", ...text.split("\n"), "const after = 2;"];
      return { name, body, lines, path: `src/kept-${n}.ts` };
    });
    const [putty, pem] = ["putty 3", "pem RSA "].map(name => files.find(one => one.name === name)!);
    // Another kind's end line doesn't end a key, and a key with no end hides the rest of its file.
    files.push({ ...putty!, name: "putty with another end", path: "src/mixed.ts", lines: putty!.lines.toSpliced(3, 0, pem!.lines.at(-2)!) });
    files.push({ ...putty!, name: "unfinished", path: "src/open.ts", lines: putty!.lines.filter(line => !line.startsWith("Private-MAC")) });
    for (const { path, lines } of files) writeFileSync(join(repo, path), lines.join("\n") + "\n");
    git(repo, "add", "src");
    git(repo, "commit", "-qm", "add samples");
    for (const { name, path, body, lines } of files) {
      const parts = body.flatMap(one => Array.from({ length: one.length - 7 }, (_, at) => one.slice(at, at + 8)));
      const last = lines.findLastIndex(line => body.some(one => line.includes(one))) + 1, first = lines.findIndex(line => line.includes(body[0]!)) + 1;
      for (const from of [1, 2, first, first + 1, last]) for (const count of [1, 60]) {
        const read = await callCode("read_code", { repo: "r1", path, from, lines: count }), shown = JSON.stringify(read);
        expect(read.ok).toBe(true);
        expect.soft(parts.filter(part => shown.includes(part)), `${name} from ${from}, ${count} lines`).toEqual([]);
        if (count === 60) expect.soft(shown.includes("const after"), `${name} from ${from}`).toBe(name !== "unfinished");
      }
      for (const one of body) {
        const found = await callCode("search_code", { repo: "r1", text: one.slice(0, 6) });
        expect.soft(JSON.stringify(found.ok && (found.body as { matches: unknown }).matches), name).not.toContain(one.slice(6, 14));
      }
    }
    const around = await callCode("search_code", { repo: "r1", text: "const after" });
    expect(around.ok && (around.body as { matches: { text: string }[] }).matches.filter(one => one.text === "const after = 2;")).toHaveLength(files.length - 1);
  });

  test("a key is found behind unseen characters, escapes and any grep settings, and a file too large to check shows no line", async () => {
    const { text, body } = privateKeys["pem RSA "]!("behind"), putty = privateKeys["putty 3"]!("behind");
    const unicode = (line: string) => Array.from(line, one => "\\u" + one.charCodeAt(0).toString(16).padStart(4, "0")).join("");
    const lines = text.split("\n"), first = lines[0]!, other = putty.text.split("\n");
    const files: [path: string, lines: string[], body: string[]][] = [
      ["src/nested/plain.txt", lines, body],
      ["src/nested/unseen.txt", lines.with(0, first.slice(0, 14) + "\u200b" + first.slice(14)), body],
      ["src/nested/escaped.txt", lines.with(0, unicode(first)), body],
      ["src/nested/twice.txt", lines.with(0, unicode(unicode(first))), body],
      ["src/nested/putty.txt", other.with(0, unicode(other[0]!)), putty.body],
      ["src/nested/large.txt", [...lines, "x".repeat(CODE_LIMITS.readMaxBlobBytes)], body],
    ];
    for (const [path, key] of files) writeFileSync(join(repo, path), ["before = 1", ...key, "after = 2", ""].join("\n"));
    git(repo, "add", "src");
    git(repo, "commit", "-qm", "add samples");
    for (const setting of ["color.grep", "color.ui"]) git(repo, "config", setting, "always");
    git(repo, "config", "grep.fullName", "false");
    git(repo, "config", "grep.lineNumber", "false");
    for (const folder of ["", "src/nested"]) for (const [path, , secret] of files) for (const one of secret) {
      const found = await callCode("search_code", { repo: "r1", text: one.slice(0, 6), folder });
      expect(found.ok).toBe(true);
      const { matches, redacted } = (found as { body: { matches: { path: string; text: string }[]; redacted: boolean } }).body;
      expect.soft(matches.some(match => match.path === path), path).toBe(true);
      expect.soft(JSON.stringify(matches), path).not.toContain(one.slice(6, 14));
      expect(redacted).toBe(true);
    }
    const after = await callCode("search_code", { repo: "r1", text: "after = 2", folder: "src/nested" });
    expect(after).toMatchObject({ ok: true, body: { matches: files.toSorted(([a], [b]) => a.localeCompare(b)).map(([path]) => ({ path, text: path.includes("large") ? "[not shown: this file wasn't checked for private keys]" : "after = 2" })) } });
    for (const [path, , secret] of files) if (!path.includes("large")) {
      const read = await callCode("read_code", { repo: "r1", path, from: 3, lines: 60 });
      expect.soft(secret.filter(one => JSON.stringify(read).includes(one.slice(0, 12))), path).toEqual([]);
      expect.soft(JSON.stringify(read), path).toContain("after = 2");
    }
  });

  test("reads committed lines with pagination, ignores working-tree changes, cuts long lines, names binaries, and shows symlinks without following", async () => {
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

    writeFileSync(join(repo, "src", "paged.ts"), "WORKING TREE CORRUPTED\n");

    const p1 = await callCode("read_code", { repo: "r1", path: "src/paged.ts", from: 1, lines: 5 });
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

    writeFileSync(join(repo, "src", "pgp-key.txt"), "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBFtotally\nFakeKeyBody\n-----END PGP PRIVATE KEY BLOCK-----\nafter\n");
    git(repo, "add", "src/pgp-key.txt");
    git(repo, "commit", "-qm", "add a PGP key");
    for (const from of [1, 3]) {
      const read = await callCode("read_code", { repo: "r1", path: "src/pgp-key.txt", from, lines: 6 });
      expect(read).toMatchObject({ ok: true, body: { redacted: true, content: expect.stringContaining("6: after") } });
      expect(JSON.stringify(read)).not.toMatch(/lQOYBF|FakeKeyBody/);
    }

    const midKey = await callCode("read_code", { repo: "r1", path: "src/embedded-key.ts", from: 3, lines: 4 });
    expect(midKey.ok).toBe(true);
    if (!midKey.ok) return;
    expect((midKey.body as { redacted: boolean; content: string }).redacted).toBe(true);
    expect((midKey.body as { content: string }).content).not.toContain("MIIEowIBAAKCAQEA");
    expect((midKey.body as { content: string }).content).toContain("6: const footer = 'after';");

    const png = await callCode("read_code", { repo: "r1", path: "logo.png" });
    expect(png.ok).toBe(true);
    if (png.ok) expect(png.body).toMatchObject({ path: "logo.png", kind: "binary", binary: true, bytes: 11 });

    const nul = await callCode("read_code", { repo: "r1", path: "src/blob.txt" });
    expect(nul.ok).toBe(true);
    if (nul.ok) expect(nul.body).toMatchObject({ path: "src/blob.txt", kind: "binary", binary: true });

    const link = await callCode("read_code", { repo: "r1", path: "docs-link.md" });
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

  test("preserves URL paths, project folder name, approver names, and hex digests in exempted code fields while stripping real repo and home paths", async () => {
    const sha40 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    mkdirSync(join(repo, "src", "alpha"), { recursive: true });
    writeFileSync(
      join(repo, "src", "alpha", "alex-routes.ts"),
      [
        'export const route = "/api/v1/users";',
        'export const owner = "alex";',
        'export const app = "alpha";',
        `export const emptyTree = "${sha40}";`,
        `export const leakedRepo = "${repo}/src/alpha/alex-routes.ts";`,
        `export const leakedHome = "${homedir()}/.ssh/id_rsa";`,
        "",
      ].join("\n"),
    );
    symlinkSync("../alpha/alex-routes.ts", join(repo, "src", "alpha", "alex-link.ts"));
    git(repo, "add", "src/alpha");
    git(repo, "commit", "-qm", "add code with routes, folder name, approver name, digest, and host paths");

    // read_code: path, content, target preserve code text; real repo & home paths are scrubbed.
    const read = await callCode("read_code", { repo: "r1", path: "src/alpha/alex-routes.ts" });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const readBody = read.body as { path: string; content: string };
    expect(readBody.path).toBe("src/alpha/alex-routes.ts");
    expect(readBody.content).toContain('export const route = "/api/v1/users";');
    expect(readBody.content).toContain('export const owner = "alex";');
    expect(readBody.content).toContain('export const app = "alpha";');
    expect(readBody.content).toContain(`export const emptyTree = "${sha40}";`);
    expect(readBody.content).not.toContain(repo);
    expect(readBody.content).not.toContain(homedir());
    expect(readBody.content).toContain('export const leakedRepo = "[path]/src/alpha/alex-routes.ts";');
    expect(readBody.content).toContain('export const leakedHome = "[path]/.ssh/id_rsa";');

    const link = await callCode("read_code", { repo: "r1", path: "src/alpha/alex-link.ts" });
    expect(link.ok).toBe(true);
    if (!link.ok) return;
    expect(link.body).toMatchObject({ path: "src/alpha/alex-link.ts", target: "../alpha/alex-routes.ts" });

    // search_code: query, folder, matches[].path, matches[].text preserved verbatim.
    const search = await callCode("search_code", { repo: "r1", text: "/api/v1/users", folder: "src/alpha" });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    expect(search.body).toMatchObject({
      query: "/api/v1/users",
      folder: "src/alpha",
      matches: [{ path: "src/alpha/alex-routes.ts", line: 1, text: 'export const route = "/api/v1/users";' }],
    });

    // list_files: folder, files[].path preserved verbatim.
    const listed = await callCode("list_files", { repo: "r1", folder: "src/alpha" });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.body).toMatchObject({
      folder: "src/alpha",
      files: [
        expect.objectContaining({ path: "src/alpha/alex-link.ts" }),
        expect.objectContaining({ path: "src/alpha/alex-routes.ts" }),
      ],
    });
  });
});

describe("off-loop worker thread, concurrency cap, and turn stop", () => {
  test("refuses direct executeLeadTool calls without a prepared result and never runs git on the loop", () => {
    const marker = join(root, "git-ran-on-loop");
    const poisonBin = join(root, "poison-bin");
    mkdirSync(poisonBin, { recursive: true });
    const fakeGit = join(poisonBin, "git");
    writeFileSync(fakeGit, `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`);
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${poisonBin}${delimiter}${process.env["PATH"] ?? ""}`);

    for (const [name, args] of [
      ["list_files", { repo: "r1" }],
      ["search_code", { repo: "r1", text: "VERSION" }],
      ["read_code", { repo: "r1", path: "src/lead.ts" }],
    ] as const) {
      const res = executeLeadTool(ctx(), name, args);
      expect(res.ok, name).toBe(false);
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("a search leaves the main event loop alone: the loop turns while git is held, and git goes on while the loop is held", async () => {
    const fakeBin = join(root, "held-bin");
    const grepAsked = join(root, "grep.asked");
    const grepMayGo = join(root, "grep.may-go");
    const nextAsked = join(root, "ls-tree.asked");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    // grep can't end before this test lets it; ls-tree is the search's next step after grep.
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "grep" ]; then',
        `    echo asked >> "${grepAsked}"`,
        `    while [ -d "${root}" ] && [ ! -e "${grepMayGo}" ]; do sleep 0.02; done`,
        "    break",
        "  fi",
        `  if [ "$a" = "ls-tree" ]; then : > "${nextAsked}"; break; fi`,
        "done",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

    let ended = false;
    const search = makeDispatcher(who, { codeReadOptions: { timeoutMs: 10_000 } })
      .call({ name: "search_code", args: { repo: "r1", text: "VERSION" } }, { step: 1, index: 0, advertised: ADVERTISED_CODE })
      .finally(() => { ended = true; });
    await until(() => ended || existsSync(grepAsked), "the search to reach git grep", 10_000);

    // The search is running and can't end: the loop still turns and answers messages.
    const { port1, port2 } = new MessageChannel();
    port2.on("message", (n: number) => port2.postMessage(n + 1));
    let answered = 0;
    while (answered < 50) {
      answered = await new Promise<number>(done => { port1.once("message", done); port1.postMessage(answered); });
    }
    port1.close();
    expect(ended).toBe(false);
    expect(existsSync(nextAsked)).toBe(false);

    // The loop is held from here on: only a search on a thread of its own can reach its next step.
    writeFileSync(grepMayGo, "");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let waited = 0; waited < 10_000 && !existsSync(nextAsked); waited += 10) Atomics.wait(pause, 0, 0, 10);
    expect(existsSync(nextAsked), "the search went on while the main loop was held").toBe(true);

    const res = parseDispatchResult(await search);
    expect(readFileSync(grepAsked, "utf8")).toBe("asked\n");
    expect(res.ok && (res.body as { matches: { path: string }[] }).matches.map(one => one.path)).toEqual(["src/lead.ts"]);
  }, 15_000);

  test("caps concurrent worker threads at 2, serves extras in FIFO order, and counts timeouts from when each read starts", async () => {
    const fakeBin = join(root, "pool-bin");
    const activeDir = join(root, "active");
    const orderFile = join(root, "order.log");
    const maxFile = join(root, "max.log");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(maxFile, "0\n");

    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'is_grep=0',
        'query=""',
        'prev=""',
        'for a in "$@"; do',
        '  if [ "$a" = "grep" ]; then is_grep=1; fi',
        '  if [ "$prev" = "-e" ]; then query="$a"; fi',
        '  prev="$a"',
        "done",
        'if [ "$is_grep" = "1" ]; then',
        `  marker="${activeDir}/$$"`,
        '  touch "$marker"',
        `  printf '%s\\n' "$query" >> "${orderFile}"`,
        `  count=$(ls -1 "${activeDir}" | wc -l | tr -d ' ')`,
        `  printf '%s\\n' "$count" >> "${maxFile}"`,
        '  case "$query" in',
        "    HOLD_ONE) sleep 1.1 ;;",
        "    SLOW_TWO|SLOW_THREE) sleep 0.45 ;;",
        "  esac",
        '  rm -f "$marker"',
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

    const runOne = (text: string, timeoutMs: number) =>
      runLeadCodeOffLoop(
        { store, who, repo, call: { tool: "search_code", args: { repo: "r1", text } } },
        { timeoutMs },
      );

    // Fire 4 reads together:
    // - HOLD_ONE holds slot 1 for 1.1s.
    // - SLOW_TWO holds slot 2 for 0.45s, then frees slot 2 for SLOW_THREE (FIFO).
    // - SLOW_THREE holds slot 2 for another 0.45s (until ~0.9s), while slot 1 is still held by HOLD_ONE.
    // - FAST_FOUR waits ~0.9s in queue with timeoutMs=700 (shorter than its queue wait!) and still succeeds.
    const [r1, r2, r3, r4] = await Promise.all([
      runOne("HOLD_ONE", 4_000),
      runOne("SLOW_TWO", 4_000),
      runOne("SLOW_THREE", 4_000),
      runOne("FAST_FOUR", 700),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(r4.ok).toBe(true);

    const observedCounts = readFileSync(maxFile, "utf8").trim().split("\n").map(Number);
    expect(Math.max(...observedCounts)).toBeLessThanOrEqual(MAX_LEAD_CODE_THREADS);
    expect(leadCodePoolStatsForTest().workers).toBeLessThanOrEqual(MAX_LEAD_CODE_THREADS);

    const order = readFileSync(orderFile, "utf8").trim().split("\n");
    expect(order).toHaveLength(4);
    expect(order.indexOf("SLOW_THREE")).toBeLessThan(order.indexOf("FAST_FOUR"));
  }, 20_000);

  test.each([
    ["finishes", undefined],
    ["fails", "exit 128"],
  ])("a read that %s just as Stop arrives ends at once and frees its slot", async (_how, instead) => {
    await closeIdleLeadCodeWorkersForTest();
    if (instead !== undefined) {
      const fakeBin = join(root, "failing-bin");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, "git"), `#!/bin/sh\n${instead}\n`);
      chmodSync(join(fakeBin, "git"), 0o755);
      vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);
    }
    const stop = new AbortController();
    // Stop lands when the worker's answer has arrived and the console hasn't read it yet.
    const emit = Reflect.get(Worker.prototype, "emit") as (event: string | symbol, ...args: unknown[]) => boolean;
    const arriving = vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      if (event === "message" && (args[0] as { type?: unknown }).type === "result") stop.abort();
      return Reflect.apply(emit, this, [event, ...args]);
    });
    try {
      let ended: LeadToolResult | null = null;
      // The grace outlasts this test, so only the worker's answer can end the read.
      void runLeadCodeOffLoop(
        { store, who, repo, call: { tool: "search_code", args: { repo: "r1", text: "VERSION" } } },
        { signal: stop.signal, cancelGraceMs: 600_000 },
      ).then(result => { ended = result; });
      await until(() => ended !== null, "the stopped read to end", 10_000);
      expect(stop.signal.aborted).toBe(true);
      expect(ended).toEqual({ ok: false, message: "That read was cancelled." });
      expect(leadCodePoolStatsForTest()).toEqual({ active: 0, queued: 0, workers: 0 });
    } finally { arriving.mockRestore(); }
  }, 15_000);

  test.each([
    ["in time", {}],
    ["too late, as on a busy computer", { cancelGraceMs: 0 }],
  ])("stopping a running turn leaves no git child, not even a dead one, and ends the worker thread, which answers %s", async (_when, grace) => {
    await closeIdleLeadCodeWorkersForTest();
    const fakeBin = join(root, "stop-bin");
    const pidFile = join(root, "git.pid");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "grep" ]; then',
        `    printf '%s' "$$" > "${pidFile}"`,
        "    sleep 30",
        "    exit 0",
        "  fi",
        "done",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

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
    const session = store.getLeadSession(sessionId)!;
    const thread = store.openLeadThread(who.name, who.ceilingDigest, NOW).thread;
    const opened = store.openLeadTurn({
      thread: thread.id,
      session: session.id,
      approver: who.name,
      credentialKey: credKey,
      provider: "claude-subscription",
      reservedMicrousd: 0,
      dailyTurns: 100,
      weeklyCeilingMicrousd: 100_000_000,
      deadlineMs: 60_000,
    }, NOW);
    if (!opened.ok) throw new Error("could not open turn");
    const started = store.startLeadTurn(opened.id, NOW);
    if (!started.ok) throw new Error("could not start turn");

    const dispatcher = makeDispatcher(who, {
      turn: opened.id,
      codeReadOptions: { timeoutMs: 30_000, ...grace },
      recheck: async () => {
        const row = store.getLeadTurn(opened.id);
        return row !== null && row.state === "running" && row.generation === started.generation ? null : "superseded";
      },
    });

    const pending = dispatcher.call({ name: "search_code", args: { repo: "r1", text: "VERSION" } }, { step: 1, index: 0, advertised: ADVERTISED_CODE });

    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "fake git pid file", 10_000);
    const gitPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(gitPid) && gitPid > 0).toBe(true);
    expect(leadCodePoolStatsForTest().active).toBe(1);

    // Stop the turn the exact way server/chat.ts stops a Lead turn.
    expect(store.failLiveLeadTurnsFor(who.name, "stopped", NOW, true, opened.id)).toBe(1);

    // git itself takes 30 s, longer than this test may: only the stop can end the read.
    expect(await pending).toEqual({ ended: "superseded" });

    // Both the git child AND the worker thread must be gone. A killed git nobody collected still answers here, and
    // would for as long as the console runs.
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    expect(alive(gitPid)).toBe(false);
    expect(leadCodePoolStatsForTest()).toEqual({ active: 0, queued: 0, workers: 0 });
  }, 15_000);
});

describe("work rows, capabilities, progress labels, subscription hint, and Lead contract", () => {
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

  test("counts code tools as READ_TOOLS, provides TOOL_LABELS, and includes code hint in subscription prompt", async () => {
    expect(leadToolLabel("list_files")).toBe("Listing files");
    expect(leadToolLabel("search_code")).toBe("Searching code");
    expect(leadToolLabel("read_code")).toBe("Reading code");

    const dispatcher = makeDispatcher();
    expect(dispatcher.reads()).toBe(0);
    await dispatcher.call({ name: "list_files", args: { repo: "r1" } }, { step: 1, index: 0, advertised: ADVERTISED_CODE });
    await dispatcher.call({ name: "search_code", args: { repo: "r1", text: "VERSION" } }, { step: 1, index: 1, advertised: ADVERTISED_CODE });
    await dispatcher.call({ name: "read_code", args: { repo: "r1", path: "src/lead.ts" } }, { step: 1, index: 2, advertised: ADVERTISED_CODE });
    expect(dispatcher.reads()).toBe(3);

    const parts = composeSubscriptionLeadParts({
      system: LEAD_CONTRACT,
      dataDocument: "{}",
      history: [{ role: "operator", text: "Read src/lead.ts" }],
      tools: [],
    });
    expect(parts.systemPrompt).toContain("list_files, search_code, read_code");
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
  }, 20_000);
});
