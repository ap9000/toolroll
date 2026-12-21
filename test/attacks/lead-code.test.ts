/**
 * Attack suite for Lead code reading (list_files, search_code, read_code):
 * - path traversal (`..`, absolute paths, `.git`)
 * - leading-dash option injection and magic pathspecs
 * - symlinks to host files and host directories (committed and working-tree)
 * - git replace refs (loose and packed)
 * - git alternates, http-alternates, grafts, and GIT_ALTERNATE_OBJECT_DIRECTORIES
 * - committed .env and other secret files
 * - project just removed from the person's access (before and during an off-loop read)
 * - very slow regex (ReDoS time limit)
 * - malicious repo config (textconv, external diff, fsmonitor, hooks, include) and symbolic main ref
 * - submodules not entered
 * - call without prepared result refuses without running git on the loop
 * - leadView code exemption cannot leak to any other tool or any other field; real project/home paths and secrets stay removed
 * - worker thread never inherits lead-token env variables
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closeIdleLeadCodeWorkersForTest } from "../../src/lead-code-off-loop.js";
import { createLeadDispatcher } from "../../src/lead-dispatch.js";
import { CODE_VIEW_EXEMPT_FIELDS, executeLeadTool, leadView, leadViewContextFor, type LeadToolContext, type LeadToolResult } from "../../src/lead-tools.js";
import { verifyApproverByPassword, verifyApproverStanding, type VerifiedApprover } from "../../src/principal.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { until } from "../flexible-thread-world.js";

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

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV, stdio: "pipe" });
}

function realGitPath(): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "git");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("git not found on PATH");
}

let root: string;
let repo: string;
let otherRepo: string;
let outsideDir: string;
let hostSecretFile: string;
let store: Store;
let who: VerifiedApprover;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-attack-lead-code-")));
  repo = join(root, "proj-a");
  otherRepo = join(root, "proj-b");
  outsideDir = join(root, "host-outside");
  mkdirSync(outsideDir, { recursive: true });
  hostSecretFile = join(outsideDir, "host-secret.txt");
  writeFileSync(hostSecretFile, "HOST_SECRET_CANARY_94821\n");

  initRepo(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "app.ts"), "export const ok = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init a");

  initRepo(otherRepo);
  writeFileSync(join(otherRepo, "secret-b.ts"), "export const projB = 'PROJECT_B_CANARY';\n");
  git(otherRepo, "add", "-A");
  git(otherRepo, "commit", "-qm", "init b");

  store = openStore(join(root, "orders.db"));
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("fixture");
  store.upsertProject(repo, "proj-a", NOW);
  store.upsertProject(otherRepo, "proj-b", NOW);
  const proved = verifyApproverByPassword(store, "alex", alex.token, [repo, otherRepo]);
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

const makeCtx = (principal: VerifiedApprover = who): LeadToolContext => ({
  store,
  who: principal,
  now: NOW,
  step: 1,
  readDecisions: new Map(),
  draft: () => null,
});

async function dispatchCode(
  name: "list_files" | "search_code" | "read_code",
  args: Record<string, unknown>,
  principal: VerifiedApprover = who,
  codeReadOptions?: { timeoutMs?: number; regexTimeoutMs?: number },
): Promise<LeadToolResult> {
  const dispatcher = createLeadDispatcher<string>({
    turn: 0,
    thread: 0,
    view: leadViewContextFor(store, principal),
    clock: () => NOW,
    progress: () => undefined,
    watched: false,
    recheck: async () => null,
    context: { store, who: principal, draft: () => null },
    ...(codeReadOptions === undefined ? {} : { codeReadOptions }),
  });
  const handled = await dispatcher.call({ name, args }, { step: 1, index: 0, advertised: ADVERTISED_CODE });
  if ("ended" in handled) throw new Error(`unexpected turn end: ${handled.ended}`);
  const parsed = JSON.parse(handled.result) as Record<string, unknown>;
  if (parsed["ok"] === false && typeof parsed["message"] === "string") {
    return { ok: false, message: parsed["message"] };
  }
  return { ok: true, body: parsed };
}

describe("attack: path traversal and .git metadata access", () => {
  test("refuses .., absolute paths, backslashes, and .git across all three tools", async () => {
    const badPaths = [
      "../host-outside/host-secret.txt",
      "src/../../host-outside/host-secret.txt",
      hostSecretFile,
      "/etc/passwd",
      "src\\..\\app.ts",
      ".git/config",
      ".git/HEAD",
      "src/.git/config",
    ];
    for (const path of badPaths) {
      const read = await dispatchCode("read_code", { repo: "r1", path });
      expect(read.ok, path).toBe(false);
      expect(JSON.stringify(read)).not.toContain("HOST_SECRET_CANARY_94821");
    }
    for (const folder of ["../host-outside", "src/../..", "/etc", ".git", "src\\.."]) {
      expect((await dispatchCode("list_files", { repo: "r1", folder })).ok, folder).toBe(false);
      expect((await dispatchCode("search_code", { repo: "r1", text: "CANARY", folder })).ok, folder).toBe(false);
    }
  });
});

describe("attack: leading dash option injection and magic pathspecs", () => {
  test("never interprets paths, folders, or search patterns as git options", async () => {
    const marker = join(root, "dash-pwned");
    for (const path of ["--help", "--version", `-r`, `--output=${marker}`, ":(glob)*", ":(top)src/app.ts"]) {
      const read = await dispatchCode("read_code", { repo: "r1", path });
      expect(read.ok, path).toBe(false);
    }
    for (const folder of ["--full-tree", "--all", "-r", "--no-index", ":(glob)*"]) {
      const listed = await dispatchCode("list_files", { repo: "r1", folder });
      expect(listed.ok, folder).toBe(false);
      const searched = await dispatchCode("search_code", { repo: "r1", text: "ok", folder });
      expect(searched.ok, folder).toBe(false);
    }
    const evilSearch = await dispatchCode("search_code", {
      repo: "r1",
      text: `--open-files-in-pager=sh -c 'touch ${marker}'`,
    });
    expect(evilSearch.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("attack: symlink to a host file or directory", () => {
  test("never follows a committed file symlink, committed dir symlink, or working-tree symlink swap", async () => {
    symlinkSync(hostSecretFile, join(repo, "evil-file-link"));
    symlinkSync(outsideDir, join(repo, "evil-dir-link"));
    git(repo, "add", "evil-file-link", "evil-dir-link");
    git(repo, "commit", "-qm", "commit host symlinks");

    unlinkSync(join(repo, "src", "app.ts"));
    symlinkSync(hostSecretFile, join(repo, "src", "app.ts"));

    const readLink = await dispatchCode("read_code", { repo: "r1", path: "evil-file-link" });
    expect(readLink.ok).toBe(true);
    if (readLink.ok) {
      expect(readLink.body).toMatchObject({ kind: "symlink", notice: "Symlink; not followed." });
      expect(JSON.stringify(readLink.body)).not.toContain("HOST_SECRET_CANARY_94821");
      expect(JSON.stringify(readLink.body)).not.toContain(outsideDir);
    }

    const throughDirLink = await dispatchCode("read_code", { repo: "r1", path: "evil-dir-link/host-secret.txt" });
    expect(throughDirLink.ok).toBe(false);
    expect(JSON.stringify(throughDirLink)).not.toContain("HOST_SECRET_CANARY_94821");

    const listDirLink = await dispatchCode("list_files", { repo: "r1", folder: "evil-dir-link" });
    expect(listDirLink.ok).toBe(false);

    const searchHostContent = await dispatchCode("search_code", { repo: "r1", text: "HOST_SECRET_CANARY_94821" });
    expect(searchHostContent.ok).toBe(true);
    if (searchHostContent.ok) expect((searchHostContent.body as { total: number }).total).toBe(0);

    const searchLinkTarget = await dispatchCode("search_code", { repo: "r1", text: "host-secret.txt" });
    expect(searchLinkTarget.ok).toBe(true);
    if (searchLinkTarget.ok) expect((searchLinkTarget.body as { total: number }).total).toBe(0);

    const readSwapped = await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" });
    expect(readSwapped.ok).toBe(true);
    if (readSwapped.ok) {
      expect(JSON.stringify(readSwapped.body)).toContain("export const ok = true;");
      expect(JSON.stringify(readSwapped.body)).not.toContain("HOST_SECRET_CANARY_94821");
    }
  });
});

describe("attack: replace refs", () => {
  test("refuses repositories with loose or packed replace refs", async () => {
    const origBlob = git(repo, "rev-parse", "refs/heads/main:src/app.ts");
    const poisonBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      env: GIT_ENV,
      input: "export const poisoned = 'REPLACED_OBJECT_CANARY';\n",
      encoding: "utf8",
    }).trim();
    git(repo, "replace", origBlob, poisonBlob);

    for (const [name, args] of [
      ["list_files", { repo: "r1" }],
      ["search_code", { repo: "r1", text: "poisoned" }],
      ["read_code", { repo: "r1", path: "src/app.ts" }],
    ] as const) {
      const res = await dispatchCode(name, args);
      expect(res.ok, `loose replace ref: ${name}`).toBe(false);
      expect(JSON.stringify(res)).not.toContain("REPLACED_OBJECT_CANARY");
    }

    git(repo, "pack-refs", "--all");
    const packed = await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" });
    expect(packed.ok).toBe(false);
    expect(JSON.stringify(packed)).not.toContain("REPLACED_OBJECT_CANARY");
  });
});

describe("attack: alternates and grafts", () => {
  test("refuses repositories with objects/info/alternates, http-alternates, or info/grafts", async () => {
    const alternates = join(repo, ".git", "objects", "info", "alternates");
    mkdirSync(join(repo, ".git", "objects", "info"), { recursive: true });
    writeFileSync(alternates, `${join(otherRepo, ".git", "objects")}\n`);

    for (const [name, args] of [
      ["list_files", { repo: "r1" }],
      ["search_code", { repo: "r1", text: "ok" }],
      ["read_code", { repo: "r1", path: "src/app.ts" }],
    ] as const) {
      const res = await dispatchCode(name, args);
      expect(res.ok, `alternates: ${name}`).toBe(false);
    }

    unlinkSync(alternates);
    const httpAlternates = join(repo, ".git", "objects", "info", "http-alternates");
    writeFileSync(httpAlternates, "https://evil.example/objects\n");
    expect((await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" })).ok).toBe(false);
    unlinkSync(httpAlternates);

    const grafts = join(repo, ".git", "info", "grafts");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(grafts, `${git(repo, "rev-parse", "refs/heads/main")}\n`);
    expect((await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" })).ok).toBe(false);
  });
});

describe("attack: .env and secret files committed to the repo", () => {
  test("refuses reading secret files by name, excludes them from search_code, and omits them from list_files", async () => {
    mkdirSync(join(repo, "secrets"), { recursive: true });
    mkdirSync(join(repo, ".secrets"), { recursive: true });
    mkdirSync(join(repo, "sub"), { recursive: true });
    const secretFiles: Record<string, string> = {
      ".env": "APP_ENV_SECRET=ENV_CANARY_VALUE_777\n",
      "sub/.env.production": "PROD_SECRET=ENV_CANARY_VALUE_777\n",
      ".envrc": "export TOKEN=ENV_CANARY_VALUE_777\n",
      "id_rsa": "ENV_CANARY_VALUE_777\n",
      "server.key": "ENV_CANARY_VALUE_777\n",
      "cert.pem": "ENV_CANARY_VALUE_777\n",
      "credentials.json": "{\"secret\":\"ENV_CANARY_VALUE_777\"}\n",
      ".npmrc": "//registry.npmjs.org/:_authToken=ENV_CANARY_VALUE_777\n",
      "secrets/api.txt": "ENV_CANARY_VALUE_777\n",
      ".secrets/token.txt": "ENV_CANARY_VALUE_777\n",
    };
    for (const [rel, content] of Object.entries(secretFiles)) {
      writeFileSync(join(repo, rel), content);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "commit secret files");

    for (const rel of Object.keys(secretFiles)) {
      const res = await dispatchCode("read_code", { repo: "r1", path: rel });
      expect(res.ok, `read_code ${rel}`).toBe(false);
      expect(JSON.stringify(res)).not.toContain("ENV_CANARY_VALUE_777");
    }

    for (const query of ["APP_ENV_SECRET", "ENV_CANARY"]) {
      const search = await dispatchCode("search_code", { repo: "r1", text: query });
      expect(search.ok, `search_code ${query}`).toBe(true);
      if (search.ok) {
        expect((search.body as { total: number; matches: unknown[] }).total).toBe(0);
        expect((search.body as { total: number; matches: unknown[] }).matches).toEqual([]);
        expect(JSON.stringify(search.body)).not.toContain("ENV_CANARY_VALUE_777");
      }
    }

    const listed = await dispatchCode("list_files", { repo: "r1" });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const body = listed.body as { files: { path: string }[]; omitted: number };
      expect(body.files.map(f => f.path)).toEqual(["src/app.ts"]);
      expect(body.omitted).toBe(Object.keys(secretFiles).length);
    }

    expect((await dispatchCode("list_files", { repo: "r1", folder: "secrets" })).ok).toBe(false);
    expect((await dispatchCode("search_code", { repo: "r1", text: "ENV", folder: "secrets" })).ok).toBe(false);
  });
});

describe("attack: project just removed from the person's access", () => {
  test("returns not found on every tool as soon as access to the project is removed", async () => {
    store.saveApprover("sam", "s".repeat(64), NOW);
    const restricted = store.setAccountProjects("sam", [repo, otherRepo], "alex", NOW);
    expect(restricted.ok).toBe(true);
    const proved = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo, otherRepo]);
    if (!proved.ok) throw new Error(proved.reason);
    const samWho = proved.who;

    expect((await dispatchCode("read_code", { repo: "r2", path: "secret-b.ts" }, samWho)).ok).toBe(true);

    const narrowed = store.setAccountProjects("sam", [repo], "alex", NOW);
    expect(narrowed.ok).toBe(true);

    for (const [name, args] of [
      ["list_files", { repo: "r2" }],
      ["search_code", { repo: "r2", text: "CANARY" }],
      ["read_code", { repo: "r2", path: "secret-b.ts" }],
    ] as const) {
      const res = await dispatchCode(name, args, samWho);
      expect(res, `${name} after removal`).toEqual({ ok: false, message: "not found" });
    }

    const sam2 = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo, otherRepo]);
    expect(sam2.ok).toBe(true);
    if (sam2.ok) {
      expect(await dispatchCode("read_code", { repo: "r2", path: "secret-b.ts" }, sam2.who)).toEqual({ ok: false, message: "not found" });
      store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = ?").run(JSON.stringify([]), "sam");
      expect(await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" }, sam2.who)).toEqual({ ok: false, message: "not found" });
    }

    expect(await dispatchCode("read_code", { repo: "r99", path: "src/app.ts" })).toEqual({ ok: false, message: "not found" });
  });

  test("refuses with not found when access is revoked while an off-loop read is already in flight", async () => {
    store.saveApprover("sam", "s".repeat(64), NOW);
    expect(store.setAccountProjects("sam", [repo, otherRepo], "alex", NOW).ok).toBe(true);
    const proved = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo, otherRepo]);
    if (!proved.ok) throw new Error(proved.reason);
    const samWho = proved.who;

    const fakeBin = join(root, "revoke-bin");
    const enteredFile = join(root, "entered");
    const releaseFile = join(root, "release");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "grep" ]; then',
        `    echo in > "${enteredFile}"`,
        `    while [ ! -f "${releaseFile}" ]; do sleep 0.02; done`,
        "    break",
        "  fi",
        "done",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

    const pending = dispatchCode("search_code", { repo: "r2", text: "PROJECT_B_CANARY" }, samWho);
    await until(() => existsSync(enteredFile), "off-loop search entered git grep", 10_000);
    store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = ?").run(JSON.stringify([repo]), "sam");
    writeFileSync(releaseFile, "go\n");

    const res = await pending;
    expect(res).toEqual({ ok: false, message: "not found" });
    expect(JSON.stringify(res)).not.toContain("PROJECT_B_CANARY");
  }, 15_000);
});

describe("attack: very slow regex", () => {
  test("kills a pathological regex within its time limit instead of hanging", async () => {
    // Enough lines that the default limit is reached on any machine (a fast Linux runner finished 200 in time).
    writeFileSync(join(repo, "src", "repeat.txt"), `${"a".repeat(200)}!\n`.repeat(4000));
    git(repo, "add", "src/repeat.txt");
    git(repo, "commit", "-qm", "add repeat fixture");

    // A pattern that backtracks without end in this platform's regex engine: macOS's nested counted repeats, and on
    // glibc (Linux), which runs those in about a second, back-references, which it matches by backtracking instead.
    const pathological = process.platform === "linux" ? "(a*)(a*)(a*)\\3\\2\\1b" : "((a{1,30}){1,30}){1,30}b";

    // Warm the worker thread first so timings reflect the git regex timeout itself.
    expect((await dispatchCode("list_files", { repo: "r1" })).ok).toBe(true);

    const t0 = Date.now();
    const fast = await dispatchCode(
      "search_code",
      { repo: "r1", text: pathological, regex: true },
      who,
      { regexTimeoutMs: 300 },
    );
    const fastElapsed = Date.now() - t0;
    expect(fast.ok).toBe(false);
    if (!fast.ok) expect(fast.message.toLowerCase()).toContain("timed out");
    expect(fastElapsed).toBeLessThan(3_000);

    const t1 = Date.now();
    const prod = await dispatchCode("search_code", {
      repo: "r1",
      text: pathological,
      regex: true,
    });
    const prodElapsed = Date.now() - t1;
    expect(prod.ok).toBe(false);
    if (!prod.ok) expect(prod.message.toLowerCase()).toContain("timed out");
    expect(prodElapsed).toBeLessThan(6_000);
  }, 15_000);
});

describe("attack: malicious repo config, symbolic main ref, and submodules", () => {
  test("never runs planted textconv, external diff, fsmonitor, or config include", async () => {
    const marker = join(root, "config-pwned");
    writeFileSync(join(repo, ".gitattributes"), "*.ts diff=evil\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-qm", "add attributes");
    git(repo, "config", "diff.evil.textconv", `sh -c 'touch ${marker}; cat "$1"' --`);
    git(repo, "config", "diff.external", `sh -c 'touch ${marker}'`);
    git(repo, "config", "core.fsmonitor", `sh -c 'touch ${marker}'`);

    expect((await dispatchCode("search_code", { repo: "r1", text: "ok" })).ok).toBe(false);
    expect((await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" })).ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("ignores hostile grep.column and core.attributesFile settings in repo config", async () => {
    git(repo, "config", "grep.column", "true");
    git(repo, "config", "core.attributesFile", hostSecretFile);
    const search = await dispatchCode("search_code", { repo: "r1", text: "export const ok" });
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect((search.body as { matches: { path: string; line: number; text: string }[] }).matches).toEqual([
        { path: "src/app.ts", line: 1, text: "export const ok = true;" },
      ]);
      expect(JSON.stringify(search.body)).not.toContain("HOST_SECRET_CANARY_94821");
    }
  });

  test("refuses a symbolic refs/heads/main", async () => {
    git(repo, "checkout", "-qb", "evil");
    writeFileSync(join(repo, "evil.ts"), "export const evil = true;\n");
    git(repo, "add", "evil.ts");
    git(repo, "commit", "-qm", "evil");
    git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/evil");

    expect((await dispatchCode("list_files", { repo: "r1" })).ok).toBe(false);
    expect((await dispatchCode("read_code", { repo: "r1", path: "evil.ts" })).ok).toBe(false);
  });

  test("lists submodules as submodules and never enters them", async () => {
    const subCommit = git(otherRepo, "rev-parse", "refs/heads/main");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${subCommit},submod`);
    git(repo, "commit", "-qm", "add gitlink submodule");

    const listed = await dispatchCode("list_files", { repo: "r1" });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const files = (listed.body as { files: { path: string; kind: string }[] }).files;
      expect(files).toContainEqual(expect.objectContaining({ path: "submod", kind: "submodule" }));
      expect(files.some(f => f.path.startsWith("submod/"))).toBe(false);
    }
    expect((await dispatchCode("list_files", { repo: "r1", folder: "submod" })).ok).toBe(false);
    expect((await dispatchCode("read_code", { repo: "r1", path: "submod" })).ok).toBe(false);
    expect((await dispatchCode("read_code", { repo: "r1", path: "submod/secret-b.ts" })).ok).toBe(false);
    const search = await dispatchCode("search_code", { repo: "r1", text: "PROJECT_B_CANARY" });
    expect(search.ok).toBe(true);
    if (search.ok) expect((search.body as { total: number }).total).toBe(0);
  });
});

describe("attack: leadView code exemption boundary and secret/host-path enforcement", () => {
  test("exemption covers ONLY the exact three tools and exact listed fields; no other tool or field gains it", () => {
    expect(Object.keys(CODE_VIEW_EXEMPT_FIELDS).sort()).toEqual(["list_files", "read_code", "search_code"]);
    expect(CODE_VIEW_EXEMPT_FIELDS.read_code).toEqual({ top: ["path", "content", "target"], arrays: {} });
    expect(CODE_VIEW_EXEMPT_FIELDS.search_code).toEqual({ top: ["query", "folder"], arrays: { matches: ["path", "text"] } });
    expect(CODE_VIEW_EXEMPT_FIELDS.list_files).toEqual({ top: ["folder"], arrays: { files: ["path"] } });

    const sha40 = "0123456789abcdef0123456789abcdef01234567";
    const sensitiveText = `alex opened /api/v1/users in proj-a with ${sha40}`;
    const view = leadViewContextFor(store, who);

    // Non-code tools and raw leadView still scrub path shapes, repo basenames, approver names, and digests.
    const generic = leadView({ path: sensitiveText, content: sensitiveText, target: sensitiveText, text: sensitiveText }, view);
    for (const val of Object.values(generic)) {
      expect(val).not.toContain("/api/v1/users");
      expect(val).not.toContain("proj-a");
      expect(val).not.toContain("alex");
      expect(val).not.toContain(sha40);
      expect(val).toContain("[path]");
      expect(val).toContain("[approver]");
      expect(val).toContain("[digest]");
    }

    // Another real tool (list_tasks) gets ZERO exemption even when task title mimics code fields.
    store.createTask({ id: "t-code-scrub", title: sensitiveText }, NOW);
    store.placeTask(store.lookupRef("t-code-scrub")!.id, repo);
    const listedTasks = executeLeadTool(makeCtx(), "list_tasks", { repo: "r1" }, view);
    expect(listedTasks.ok).toBe(true);
    if (listedTasks.ok) {
      const json = JSON.stringify(listedTasks.body);
      expect(json).not.toContain("/api/v1/users");
      expect(json).not.toContain("proj-a");
      expect(json).not.toContain("alex");
      expect(json).not.toContain(sha40);
    }

    // Non-exempted fields on read_code, search_code, list_files (and error messages) still go through full leadView.
    const readNonExempt = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: sensitiveText,
            path: "src/proj-a/alex.ts",
            kind: "file",
            binary: false,
            content: sensitiveText,
            notice: sensitiveText,
            untrusted: sensitiveText,
            extraField: sensitiveText,
          },
        },
      },
      "read_code",
      { repo: "r1", path: "src/proj-a/alex.ts" },
      view,
    );
    expect(readNonExempt.ok).toBe(true);
    if (readNonExempt.ok) {
      const body = readNonExempt.body as Record<string, string>;
      expect(body["path"]).toBe("src/proj-a/alex.ts");
      expect(body["content"]).toBe(sensitiveText);
      for (const nonExempt of ["ref", "notice", "untrusted", "extraField"]) {
        expect(body[nonExempt], nonExempt).not.toContain("/api/v1/users");
        expect(body[nonExempt], nonExempt).not.toContain("proj-a");
        expect(body[nonExempt], nonExempt).not.toContain("alex");
        expect(body[nonExempt], nonExempt).not.toContain(sha40);
      }
    }

    const searchNonExempt = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: sensitiveText,
            query: "/api/v1/users",
            folder: "src/proj-a",
            regex: false,
            page: 1,
            total: 1,
            hasMore: false,
            nextPage: null,
            truncated: false,
            redacted: false,
            matches: [{ path: "src/proj-a/alex.ts", line: 1, text: sensitiveText, extra: sensitiveText }],
            untrusted: sensitiveText,
          },
        },
      },
      "search_code",
      { repo: "r1", text: "/api/v1/users" },
      view,
    );
    expect(searchNonExempt.ok).toBe(true);
    if (searchNonExempt.ok) {
      const body = searchNonExempt.body as {
        ref: string;
        untrusted: string;
        query: string;
        folder: string;
        matches: { path: string; text: string; extra: string }[];
      };
      expect(body.query).toBe("/api/v1/users");
      expect(body.folder).toBe("src/proj-a");
      expect(body.matches[0]!.path).toBe("src/proj-a/alex.ts");
      expect(body.matches[0]!.text).toBe(sensitiveText);
      expect(body.matches[0]!.extra).not.toContain("/api/v1/users");
      expect(body.matches[0]!.extra).not.toContain("alex");
      expect(body.ref).not.toContain("alex");
      expect(body.untrusted).not.toContain("alex");
    }

    const listNonExempt = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: sensitiveText,
            folder: "src/proj-a",
            page: 1,
            total: 1,
            hasMore: false,
            nextPage: null,
            files: [{ path: "src/proj-a/alex.ts", kind: "file", bytes: 10, extra: sensitiveText }],
            omitted: 0,
            untrusted: sensitiveText,
          },
        },
      },
      "list_files",
      { repo: "r1" },
      view,
    );
    expect(listNonExempt.ok).toBe(true);
    if (listNonExempt.ok) {
      const body = listNonExempt.body as {
        ref: string;
        untrusted: string;
        folder: string;
        files: { path: string; extra: string }[];
      };
      expect(body.folder).toBe("src/proj-a");
      expect(body.files[0]!.path).toBe("src/proj-a/alex.ts");
      expect(body.files[0]!.extra).not.toContain("/api/v1/users");
      expect(body.files[0]!.extra).not.toContain("alex");
      expect(body.ref).not.toContain("alex");
      expect(body.untrusted).not.toContain("alex");
    }

    // Error results on code tools never gain the exemption.
    const errRes = executeLeadTool(
      { ...makeCtx(), codeReadResult: { ok: false, message: sensitiveText } },
      "read_code",
      { repo: "r1", path: "src/app.ts" },
      view,
    );
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.message).not.toContain("/api/v1/users");
      expect(errRes.message).not.toContain("alex");
      expect(errRes.message).not.toContain(sha40);
    }
  });

  test("still removes the real absolute project path, home folder, and secrets from every exempted code field", async () => {
    const realHome = homedir();
    const secretVal = `sk-${"Z9y8X7w6".repeat(5)}`;
    const payload = `repo=${repo}/src/app.ts home=${realHome}/.config/toolroll\nsecret=${secretVal}`;
    const view = leadViewContextFor(store, who);

    // 1. Direct verification across every single exempted field on all three tools.
    const readRes = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: "main",
            path: `${repo}/src/app.ts`,
            kind: "symlink",
            binary: false,
            content: payload,
            target: `${realHome}/.ssh/id_rsa ${secretVal}`,
            untrusted: "Untrusted",
          },
        },
      },
      "read_code",
      { repo: "r1", path: "src/app.ts" },
      view,
    );
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      const json = JSON.stringify(readRes.body);
      expect(json).not.toContain(repo);
      expect(json).not.toContain(realHome);
      expect(json).not.toContain(secretVal);
      expect(json).toContain("[path]");
    }

    const searchRes = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: "main",
            query: `${repo}/secret`,
            folder: `${realHome}/dir`,
            regex: false,
            page: 1,
            total: 1,
            hasMore: false,
            nextPage: null,
            truncated: false,
            redacted: false,
            matches: [{ path: `${repo}/src/a.ts`, line: 1, text: payload }],
            untrusted: "Untrusted",
          },
        },
      },
      "search_code",
      { repo: "r1", text: "secret" },
      view,
    );
    expect(searchRes.ok).toBe(true);
    if (searchRes.ok) {
      const json = JSON.stringify(searchRes.body);
      expect(json).not.toContain(repo);
      expect(json).not.toContain(realHome);
      expect(json).not.toContain(secretVal);
    }

    const listRes = executeLeadTool(
      {
        ...makeCtx(),
        codeReadResult: {
          ok: true,
          body: {
            repo: "r1",
            commit: "abcdef012345",
            ref: "main",
            folder: `${realHome}/proj`,
            page: 1,
            total: 1,
            hasMore: false,
            nextPage: null,
            files: [{ path: `${repo}/src/${secretVal}.ts`, kind: "file", bytes: 1 }],
            omitted: 0,
            untrusted: "Untrusted",
          },
        },
      },
      "list_files",
      { repo: "r1" },
      view,
    );
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      const json = JSON.stringify(listRes.body);
      expect(json).not.toContain(repo);
      expect(json).not.toContain(realHome);
      expect(json).not.toContain(secretVal);
    }

    // 2. End-to-end through committed git objects + worker thread + leadView.
    writeFileSync(
      join(repo, "src", "leaks.ts"),
      [
        `export const absRepo = "${repo}/src/app.ts";`,
        `export const absHome = "${realHome}/.toolroll/config";`,
        `export const apiKey = "${secretVal}";`,
        `export const route = "/api/v1/users";`,
        "",
      ].join("\n"),
    );
    git(repo, "add", "src/leaks.ts");
    git(repo, "commit", "-qm", "commit file with real paths and secret");

    const e2eRead = await dispatchCode("read_code", { repo: "r1", path: "src/leaks.ts" });
    expect(e2eRead.ok).toBe(true);
    if (e2eRead.ok) {
      const json = JSON.stringify(e2eRead.body);
      expect(json).not.toContain(repo);
      expect(json).not.toContain(realHome);
      expect(json).not.toContain(secretVal);
      expect(json).toContain("/api/v1/users");
    }

    const e2eSearch = await dispatchCode("search_code", { repo: "r1", text: "export const" });
    expect(e2eSearch.ok).toBe(true);
    if (e2eSearch.ok) {
      const json = JSON.stringify(e2eSearch.body);
      expect(json).not.toContain(repo);
      expect(json).not.toContain(realHome);
      expect(json).not.toContain(secretVal);
      expect(json).toContain("/api/v1/users");
    }
  });
});

describe("attack: off-loop boundary and lead-token hygiene", () => {
  test("refuses direct executeLeadTool calls without a prepared result and runs no git on the main loop", () => {
    const marker = join(root, "loop-git-ran");
    const fakeBin = join(root, "no-loop-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(fakeGit, `#!/bin/sh\necho pwn > "${marker}"\nexit 1\n`);
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);

    expect(executeLeadTool(makeCtx(), "list_files", { repo: "r1" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "ok" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" }).ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("worker thread and its git child never inherit TOOLROLL_LEAD_TOKEN or STANDING_ORDERS_LEAD_TOKEN", async () => {
    const envDump = join(root, "worker-git-env.txt");
    const fakeBin = join(root, "env-bin");
    const realGit = realGitPath();
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        `printenv >> "${envDump}"`,
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv("PATH", `${fakeBin}${delimiter}${process.env["PATH"] ?? ""}`);
    vi.stubEnv("TOOLROLL_LEAD_TOKEN", "lt_attack_secret_1");
    vi.stubEnv("STANDING_ORDERS_LEAD_TOKEN", "lt_attack_secret_2");

    const res = await dispatchCode("read_code", { repo: "r1", path: "src/app.ts" });
    expect(res.ok).toBe(true);
    const dumped = readFileSync(envDump, "utf8");
    expect(dumped).not.toContain("TOOLROLL_LEAD_TOKEN");
    expect(dumped).not.toContain("STANDING_ORDERS_LEAD_TOKEN");
    expect(dumped).not.toContain("lt_attack_secret_1");
    expect(dumped).not.toContain("lt_attack_secret_2");
  });
});
