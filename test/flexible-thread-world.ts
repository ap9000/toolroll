/**
 * A plane with one project for Flexible thread tests (flexible-thread.ts): a state folder named as Toolroll's own or
 * as a shared folder, its database, a project repository with two commits (a branch at the first) registered in the
 * store, and git with a fixed identity and no global or system config. The test file's own HOME (test/setup-state.ts)
 * is the home every fence denies credentials in.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/store.js";
import { FLEXIBLE_TERMS_VERSION, flexibleNetworkOf, flexibleDigestOf, flexibleTermsJson, type FlexibleTerms } from "../src/agent-thread/guards.js";

export const tid = (n: number): string => n.toString(16).padStart(32, "0");

export function seedFlexibleTerms(store: Store, repo: string, signer = "alex", now = new Date("2026-11-14T12:00:00.000Z"),
  over: Partial<Omit<FlexibleTerms, "caps">> & { caps?: Partial<FlexibleTerms["caps"]> } = {}): { terms: FlexibleTerms; digest: string } {
  const { caps: capOver, ...rest } = over;
  const terms: FlexibleTerms = { version: FLEXIBLE_TERMS_VERSION, repo, signer, signerGeneration: store.accountOf(signer)!.generation, starters: "approvers-with-access",
    passwordFreeUpTo: "full", max: "full", default: "full", network: flexibleNetworkOf(store, repo), ...rest,
    caps: { liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null, ...capOver } };
  const digest = flexibleDigestOf(terms);
  store.handle.prepare(`INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'password-now', ?, ?)`).run(repo, flexibleTermsJson(terms), digest, flexibleTermsJson(terms), digest, signer, now.toISOString(), signer, now.toISOString());
  return { terms, digest };
}

export async function until(check: () => boolean, what = "condition", budgetMs = 5_000): Promise<void> {
  for (let waited = 0; waited < budgetMs && !check(); waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

/** No automatic maintenance, as the plane's own hardened git (teardown-git.ts TEARDOWN_FLAGS): commit, merge and fetch
 * otherwise start a detached `git maintenance run --auto` that outlives the command, and since git 2.54's geometric
 * default it writes into the repository even when nothing needs doing, racing a test's later reads and its rmSync. */
export const THREAD_GIT_ENV: Record<string, string> = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Thread test", GIT_AUTHOR_EMAIL: "thread@example.invalid", GIT_COMMITTER_NAME: "Thread test", GIT_COMMITTER_EMAIL: "thread@example.invalid",
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0",
};

export function tgit(cwd: string, ...args: string[]): string {
  const ran = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: THREAD_GIT_ENV });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${ran.stderr}`);
  return ran.stdout.trim();
}

/** Every file in a repository's objects folder (loose objects, packs, indexes, info) with the SHA-256 of its bytes: equal
 * before and after means nothing there was added, removed, or rewritten in place. */
export function objectsInventory(objects: string): string[] {
  return (readdirSync(objects, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
    .filter(one => one.isFile()).map(one => { const path = join(one.parentPath, one.name); return `${path.slice(objects.length)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`; }).sort();
}

export type ThreadWorld = { dir: string; state: string; databaseFile: string; store: Store; project: string; objects: string; first: string; second: string; other: string };

export function threadWorld(options: { stateName?: string } = {}): ThreadWorld {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-flex-thread-")));
  const state = join(dir, options.stateName ?? "toolroll");
  mkdirSync(state);
  const databaseFile = join(state, "orders.db");
  const store = openStore(databaseFile);
  const project = join(dir, "projects", "shop");
  mkdirSync(project, { recursive: true });
  tgit(project, "init", "-q");
  writeFileSync(join(project, "README.md"), "shop\n");
  tgit(project, "add", "README.md");
  tgit(project, "commit", "-qm", "first");
  const first = tgit(project, "rev-parse", "HEAD");
  tgit(project, "branch", "release");
  writeFileSync(join(project, "app.js"), "console.log('shop');\n");
  tgit(project, "add", "app.js");
  tgit(project, "commit", "-qm", "second");
  const second = tgit(project, "rev-parse", "HEAD");
  // Packed, so the shared objects include a pack a thread could try to destroy.
  tgit(project, "gc", "-q");
  writeFileSync(join(project, "loose.txt"), "loose\n");
  tgit(project, "add", "loose.txt");
  const other = join(dir, "projects", "other");
  mkdirSync(other, { recursive: true });
  tgit(other, "init", "-q");
  writeFileSync(join(other, "secret.txt"), "other project\n");
  const now = new Date();
  store.upsertProject(project, "shop", now);
  store.upsertProject(other, "other", now);
  return { dir, state, databaseFile, store, project, objects: realpathSync(join(project, ".git", "objects")), first, second, other };
}
