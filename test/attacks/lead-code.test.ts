/**
 * Attack suite for Lead code reading (list_files, search_code, read_code):
 * - path traversal (`..`, absolute paths, `.git`)
 * - leading-dash option injection and magic pathspecs
 * - symlinks to host files and host directories (committed and working-tree)
 * - git replace refs (loose and packed)
 * - git alternates, http-alternates, grafts, and GIT_ALTERNATE_OBJECT_DIRECTORIES
 * - committed .env and other secret files
 * - project just removed from the person's access
 * - very slow regex (ReDoS time limit)
 * - malicious repo config (textconv, external diff, fsmonitor, hooks, include) and symbolic main ref
 * - submodules not entered
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { leadSearchCode } from "../../src/lead-code.js";
import { executeLeadTool, type LeadToolContext } from "../../src/lead-tools.js";
import { verifyApproverByPassword, verifyApproverStanding, type VerifiedApprover } from "../../src/principal.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";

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

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV, stdio: "pipe" });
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
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const makeCtx = (principal: VerifiedApprover = who): LeadToolContext => ({
  store,
  who: principal,
  now: NOW,
  step: 1,
  readDecisions: new Map(),
  draft: () => null,
});

describe("attack: path traversal and .git metadata access", () => {
  test("refuses .., absolute paths, backslashes, and .git across all three tools", () => {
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
      const read = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path });
      expect(read.ok, path).toBe(false);
      expect(JSON.stringify(read)).not.toContain("HOST_SECRET_CANARY_94821");
    }
    for (const folder of ["../host-outside", "src/../..", "/etc", ".git", "src\\.."]) {
      expect(executeLeadTool(makeCtx(), "list_files", { repo: "r1", folder }).ok, folder).toBe(false);
      expect(executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "CANARY", folder }).ok, folder).toBe(false);
    }
  });
});

describe("attack: leading dash option injection and magic pathspecs", () => {
  test("never interprets paths, folders, or search patterns as git options", () => {
    const marker = join(root, "dash-pwned");
    for (const path of ["--help", "--version", `-r`, `--output=${marker}`, ":(glob)*", ":(top)src/app.ts"]) {
      const read = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path });
      expect(read.ok, path).toBe(false);
    }
    for (const folder of ["--full-tree", "--all", "-r", "--no-index", ":(glob)*"]) {
      const listed = executeLeadTool(makeCtx(), "list_files", { repo: "r1", folder });
      expect(listed.ok, folder).toBe(false);
      const searched = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "ok", folder });
      expect(searched.ok, folder).toBe(false);
    }
    const evilSearch = executeLeadTool(makeCtx(), "search_code", {
      repo: "r1",
      text: `--open-files-in-pager=sh -c 'touch ${marker}'`,
    });
    expect(evilSearch.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("attack: symlink to a host file or directory", () => {
  test("never follows a committed file symlink, committed dir symlink, or working-tree symlink swap", () => {
    symlinkSync(hostSecretFile, join(repo, "evil-file-link"));
    symlinkSync(outsideDir, join(repo, "evil-dir-link"));
    git(repo, "add", "evil-file-link", "evil-dir-link");
    git(repo, "commit", "-qm", "commit host symlinks");

    // Also swap a committed file in the working folder with a symlink to the host secret.
    unlinkSync(join(repo, "src", "app.ts"));
    symlinkSync(hostSecretFile, join(repo, "src", "app.ts"));

    const readLink = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "evil-file-link" });
    expect(readLink.ok).toBe(true);
    if (readLink.ok) {
      expect(readLink.body).toMatchObject({ kind: "symlink", notice: "Symlink; not followed." });
      expect(JSON.stringify(readLink.body)).not.toContain("HOST_SECRET_CANARY_94821");
      // Host path is also scrubbed by leadView.
      expect(JSON.stringify(readLink.body)).not.toContain(outsideDir);
    }

    const throughDirLink = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "evil-dir-link/host-secret.txt" });
    expect(throughDirLink.ok).toBe(false);
    expect(JSON.stringify(throughDirLink)).not.toContain("HOST_SECRET_CANARY_94821");

    const listDirLink = executeLeadTool(makeCtx(), "list_files", { repo: "r1", folder: "evil-dir-link" });
    expect(listDirLink.ok).toBe(false);

    const searchHostContent = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "HOST_SECRET_CANARY_94821" });
    expect(searchHostContent.ok).toBe(true);
    if (searchHostContent.ok) expect((searchHostContent.body as { total: number }).total).toBe(0);

    // Symlink target blob itself is excluded from search_code results (mode 120000 filtered out).
    const searchLinkTarget = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "host-secret.txt" });
    expect(searchLinkTarget.ok).toBe(true);
    if (searchLinkTarget.ok) expect((searchLinkTarget.body as { total: number }).total).toBe(0);

    // Working-tree symlink swap over src/app.ts still returns the committed blob, never the host secret.
    const readSwapped = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" });
    expect(readSwapped.ok).toBe(true);
    if (readSwapped.ok) {
      expect(JSON.stringify(readSwapped.body)).toContain("export const ok = true;");
      expect(JSON.stringify(readSwapped.body)).not.toContain("HOST_SECRET_CANARY_94821");
    }
  });
});

describe("attack: replace refs", () => {
  test("refuses repositories with loose or packed replace refs", () => {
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
      const res = executeLeadTool(makeCtx(), name, args);
      expect(res.ok, `loose replace ref: ${name}`).toBe(false);
      expect(JSON.stringify(res)).not.toContain("REPLACED_OBJECT_CANARY");
    }

    // Also pack refs so refs/replace/* lives only in packed-refs.
    git(repo, "pack-refs", "--all");
    const packed = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" });
    expect(packed.ok).toBe(false);
    expect(JSON.stringify(packed)).not.toContain("REPLACED_OBJECT_CANARY");
  });
});

describe("attack: alternates and grafts", () => {
  test("refuses repositories with objects/info/alternates, http-alternates, or info/grafts", () => {
    const alternates = join(repo, ".git", "objects", "info", "alternates");
    mkdirSync(join(repo, ".git", "objects", "info"), { recursive: true });
    writeFileSync(alternates, `${join(otherRepo, ".git", "objects")}\n`);

    for (const [name, args] of [
      ["list_files", { repo: "r1" }],
      ["search_code", { repo: "r1", text: "ok" }],
      ["read_code", { repo: "r1", path: "src/app.ts" }],
    ] as const) {
      const res = executeLeadTool(makeCtx(), name, args);
      expect(res.ok, `alternates: ${name}`).toBe(false);
    }

    unlinkSync(alternates);
    const httpAlternates = join(repo, ".git", "objects", "info", "http-alternates");
    writeFileSync(httpAlternates, "https://evil.example/objects\n");
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" }).ok).toBe(false);
    unlinkSync(httpAlternates);

    const grafts = join(repo, ".git", "info", "grafts");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(grafts, `${git(repo, "rev-parse", "refs/heads/main")}\n`);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" }).ok).toBe(false);
  });
});

describe("attack: .env and secret files committed to the repo", () => {
  test("refuses reading secret files by name, excludes them from search_code, and omits them from list_files", () => {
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
      const res = executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: rel });
      expect(res.ok, `read_code ${rel}`).toBe(false);
      expect(JSON.stringify(res)).not.toContain("ENV_CANARY_VALUE_777");
    }

    for (const query of ["APP_ENV_SECRET", "ENV_CANARY"]) {
      const search = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: query });
      expect(search.ok, `search_code ${query}`).toBe(true);
      if (search.ok) {
        expect((search.body as { total: number; matches: unknown[] }).total).toBe(0);
        expect((search.body as { total: number; matches: unknown[] }).matches).toEqual([]);
        expect(JSON.stringify(search.body)).not.toContain("ENV_CANARY_VALUE_777");
      }
    }

    const listed = executeLeadTool(makeCtx(), "list_files", { repo: "r1" });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const body = listed.body as { files: { path: string }[]; omitted: number };
      expect(body.files.map(f => f.path)).toEqual(["src/app.ts"]);
      expect(body.omitted).toBe(Object.keys(secretFiles).length);
    }

    expect(executeLeadTool(makeCtx(), "list_files", { repo: "r1", folder: "secrets" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "ENV", folder: "secrets" }).ok).toBe(false);
  });
});

describe("attack: project just removed from the person's access", () => {
  test("returns not found on every tool as soon as access to the project is removed", () => {
    store.saveApprover("sam", "s".repeat(64), NOW);
    const restricted = store.setAccountProjects("sam", [repo, otherRepo], "alex", NOW);
    expect(restricted.ok).toBe(true);
    const proved = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo, otherRepo]);
    if (!proved.ok) throw new Error(proved.reason);
    const samWho = proved.who;

    // Works while sam has access to both projects.
    expect(executeLeadTool(makeCtx(samWho), "read_code", { repo: "r2", path: "secret-b.ts" }).ok).toBe(true);

    // Operator removes proj-b from sam's access mid-turn.
    const narrowed = store.setAccountProjects("sam", [repo], "alex", NOW);
    expect(narrowed.ok).toBe(true);

    for (const [name, args] of [
      ["list_files", { repo: "r2" }],
      ["search_code", { repo: "r2", text: "CANARY" }],
      ["read_code", { repo: "r2", path: "secret-b.ts" }],
    ] as const) {
      const res = executeLeadTool(makeCtx(samWho), name, args);
      expect(res, `${name} after removal`).toEqual({ ok: false, message: "not found" });
    }

    // Even if projects_json changed without bumping generation, accountCanAccess still catches it.
    const sam2 = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo, otherRepo]);
    expect(sam2.ok).toBe(true);
    if (sam2.ok) {
      // sam2 only admitted [repo], so r2 is outside sam2.who.repos -> "not found".
      expect(executeLeadTool(makeCtx(sam2.who), "read_code", { repo: "r2", path: "secret-b.ts" })).toEqual({ ok: false, message: "not found" });
      store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = ?").run(JSON.stringify([]), "sam");
      expect(executeLeadTool(makeCtx(sam2.who), "read_code", { repo: "r1", path: "src/app.ts" })).toEqual({ ok: false, message: "not found" });
    }

    // Unknown repo id also reads "not found".
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r99", path: "src/app.ts" })).toEqual({ ok: false, message: "not found" });
  });
});

describe("attack: very slow regex", () => {
  test("kills a pathological regex within its time limit instead of hanging", () => {
    writeFileSync(join(repo, "src", "repeat.txt"), `${"a".repeat(200)}!\n`.repeat(200));
    git(repo, "add", "src/repeat.txt");
    git(repo, "commit", "-qm", "add repeat fixture");

    // Fast test with tightened regexTimeoutMs verifies the timeout code path deterministically.
    const t0 = Date.now();
    const fast = leadSearchCode(
      makeCtx(),
      repo,
      { repo: "r1", text: "((a{1,30}){1,30}){1,30}b", regex: true },
      { regexTimeoutMs: 300 },
    );
    const fastElapsed = Date.now() - t0;
    expect(fast.ok).toBe(false);
    if (!fast.ok) expect(fast.message.toLowerCase()).toContain("timed out");
    expect(fastElapsed).toBeLessThan(3_000);

    // Default production regex timeout (2s) via executeLeadTool also kills it promptly.
    const t1 = Date.now();
    const prod = executeLeadTool(makeCtx(), "search_code", {
      repo: "r1",
      text: "((a{1,30}){1,30}){1,30}b",
      regex: true,
    });
    const prodElapsed = Date.now() - t1;
    expect(prod.ok).toBe(false);
    if (!prod.ok) expect(prod.message.toLowerCase()).toContain("timed out");
    expect(prodElapsed).toBeLessThan(6_000);
  });
});

describe("attack: malicious repo config, symbolic main ref, and submodules", () => {
  test("never runs planted textconv, external diff, fsmonitor, or config include", () => {
    const marker = join(root, "config-pwned");
    writeFileSync(join(repo, ".gitattributes"), "*.ts diff=evil\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-qm", "add attributes");
    git(repo, "config", "diff.evil.textconv", `sh -c 'touch ${marker}; cat "$1"' --`);
    git(repo, "config", "diff.external", `sh -c 'touch ${marker}'`);
    git(repo, "config", "core.fsmonitor", `sh -c 'touch ${marker}'`);

    expect(executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "ok" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "src/app.ts" }).ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("ignores hostile grep.column and core.attributesFile settings in repo config", () => {
    git(repo, "config", "grep.column", "true");
    git(repo, "config", "core.attributesFile", hostSecretFile);
    const search = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "export const ok" });
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect((search.body as { matches: { path: string; line: number; text: string }[] }).matches).toEqual([
        { path: "src/app.ts", line: 1, text: "export const ok = true;" },
      ]);
      expect(JSON.stringify(search.body)).not.toContain("HOST_SECRET_CANARY_94821");
    }
  });

  test("refuses a symbolic refs/heads/main", () => {
    git(repo, "checkout", "-qb", "evil");
    writeFileSync(join(repo, "evil.ts"), "export const evil = true;\n");
    git(repo, "add", "evil.ts");
    git(repo, "commit", "-qm", "evil");
    git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/evil");

    expect(executeLeadTool(makeCtx(), "list_files", { repo: "r1" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "evil.ts" }).ok).toBe(false);
  });

  test("lists submodules as submodules and never enters them", () => {
    const subCommit = git(otherRepo, "rev-parse", "refs/heads/main");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${subCommit},submod`);
    git(repo, "commit", "-qm", "add gitlink submodule");

    const listed = executeLeadTool(makeCtx(), "list_files", { repo: "r1" });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const files = (listed.body as { files: { path: string; kind: string }[] }).files;
      expect(files).toContainEqual(expect.objectContaining({ path: "submod", kind: "submodule" }));
      expect(files.some(f => f.path.startsWith("submod/"))).toBe(false);
    }
    expect(executeLeadTool(makeCtx(), "list_files", { repo: "r1", folder: "submod" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "submod" }).ok).toBe(false);
    expect(executeLeadTool(makeCtx(), "read_code", { repo: "r1", path: "submod/secret-b.ts" }).ok).toBe(false);
    const search = executeLeadTool(makeCtx(), "search_code", { repo: "r1", text: "PROJECT_B_CANARY" });
    expect(search.ok).toBe(true);
    if (search.ok) expect((search.body as { total: number }).total).toBe(0);
  });
});
