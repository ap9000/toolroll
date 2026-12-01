import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRunCheckLevel } from "../check-levels.js";
import { CHECK_RECOVERY_HELD, checkRequestDigest, representCheckHoldDetail } from "../check-recovery-hold.js";
import { storeEvidence } from "../evidence.js";
import { addApprover, hashPassword } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { createSignInSecret } from "../tool-secret-store.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import type { CustodyIO, ProcRow, ProcessWitness, SignalResult } from "./custody.js";
import { admitFlexibleTurn, beginFlexibleTurn, flexibleDigestOf, flexibleTermsJson, setFlexibleSetting, type FlexibleClock, type FlexibleLevel, type FlexibleTerms } from "./guards.js";

export const GIT_TEST_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

export function mkTempDir(dirs: string[], prefix = "so-test-"): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
export function cleanTempDirs(dirs: string[]): void {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
}
export function makeGitRepo(root: string, name = "payments-api"): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_TEST_ENV });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.venv/\n.next/\n.turbo/\n");
  writeFileSync(join(repo, "README.md"), "# Payments\nLine one\n");
  execFileSync("git", ["-C", repo, "add", ".gitignore", "README.md"], { env: GIT_TEST_ENV });
  execFileSync("git", ["-C", repo, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "initial"], { env: GIT_TEST_ENV });
  return repo;
}
export function commitRepoFiles(repo: string, files: Record<string, string>, msg = "thread work"): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(repo, name, ".."), { recursive: true });
    writeFileSync(join(repo, name), text);
    execFileSync("git", ["-C", repo, "add", "-f", "--", name], { env: GIT_TEST_ENV });
  }
  execFileSync("git", ["-C", repo, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", msg], { env: GIT_TEST_ENV });
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { env: GIT_TEST_ENV, encoding: "utf8" }).trim();
}

export class FakeCustody implements CustodyIO {
  readonly platform: NodeJS.Platform = "darwin";
  readonly self = 1;
  readonly identityBound = true;
  readonly rows = new Map<number, ProcRow>();
  readonly signaled: Array<{ targets: readonly ProcessWitness[]; signal: NodeJS.Signals }> = [];
  add(pid: number, pgid = pid, start = "s1764028800"): void { this.rows.set(pid, { pid, ppid: 1, pgid, uid: 501, start, zombie: false }); }
  kill(pid: number): void { this.rows.delete(pid); }
  table(): ProcRow[] { return [...this.rows.values()]; }
  namespaceOf(): string | null { return null; }
  holdersOf(): number[] { return []; }
  bootId(): string | null { return "boot-1"; }
  sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }
  signal(targets: readonly ProcessWitness[], sig: NodeJS.Signals): Map<number, SignalResult> {
    this.signaled.push({ targets, signal: sig });
    const res = new Map<number, SignalResult>();
    for (const t of targets) {
      const row = this.rows.get(t.pid);
      if (!row) res.set(t.pid, "gone");
      else if (row.start !== t.start) res.set(t.pid, "changed");
      else { this.rows.delete(t.pid); res.set(t.pid, "sent"); }
    }
    return res;
  }
}

export function admitBeginTurn(store: Store, i: {
  thread: string; starter: string | { name: string; generation: number }; digest: string; holder?: string;
  level?: FlexibleLevel; freshProof?: boolean; model?: string; billing?: Parameters<typeof admitFlexibleTurn>[1]["billing"]; requestKey?: string;
  begin?: boolean; clock?: FlexibleClock;
}): string {
  const holder = i.holder ?? "h1";
  const starter = typeof i.starter === "string" ? { name: i.starter, generation: store.accountOf(i.starter)!.generation } : i.starter;
  const made = admitFlexibleTurn(store, {
    thread: i.thread, starter, digest: i.digest, level: i.level ?? "full", freshProof: i.freshProof ?? false,
    provider: "claude", model: i.model ?? "claude-sonnet-4-5", billing: i.billing ?? "subscription",
    requestKey: i.requestKey ?? `m-${randomBytes(4).toString("hex")}`, holder, ...(i.clock ? { clock: i.clock } : {}),
  });
  if (!made.ok) throw new Error(`${made.reason}: ${made.message}`);
  if (i.begin !== false) {
    const begun = beginFlexibleTurn(store, { turn: made.turn, holder, ...(i.clock ? { clock: i.clock } : {}) });
    if (!begun.ok) throw new Error(begun.message);
  }
  return made.turn;
}

export function insertFakeLaunch(store: Store, i: {
  id?: string; thread: string; turn?: string | null; pid: number; start?: string;
  state?: string; holder?: string; level?: string; fence?: string; now: Date; updateThread?: boolean;
}): string {
  const id = i.id ?? randomBytes(16).toString("hex"), stamp = i.now.toISOString();
  store.handle.prepare(`INSERT INTO flexible_thread_launch (id, thread, turn, provider, level, fence_digest, holder, host, marker, leader_pid, leader_start, state, started_at) VALUES (?, ?, ?, 'claude', ?, ?, ?, 'here', ?, ?, ?, ?, ?)`)
    .run(id, i.thread, i.turn ?? null, i.level ?? "full", i.fence ?? "f".repeat(32), i.holder ?? "h1", "9".repeat(32), i.pid, i.start ?? "t1", i.state ?? "live", stamp);
  if (i.updateThread) store.handle.prepare("UPDATE flexible_thread SET live_pid = ?, live_since = ? WHERE id = ?").run(i.pid, stamp, i.thread);
  return id;
}

export async function listenLocal(server: Server, servers: Server[]): Promise<number> {
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
  const addr = server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}

export function holdCheckRun(store: Store, taskId: string, runId: number, now: Date, invalid = false): void {
  const ref = store.lookupRef(taskId)!, detail = `${store.getRun(runId)!.headRevision} · person · ${store.liveVerifyCommand(ref.repo!)!.digest}`;
  const id = store.recordAction({ at: now.toISOString(), actor: "alex", repo: ref.repo, taskId, runId, action: "checks requested", outcome: "full", source: "work", detail });
  const q = checkRequestDigest({ id, repo: ref.repo, taskId, runId, action: "checks requested", outcome: "full", detail })!;
  store.recordAction({ at: now.toISOString(), actor: "toolroll", repo: ref.repo, taskId, runId, action: CHECK_RECOVERY_HELD, outcome: String(id), source: "work", detail: invalid ? "{}" : representCheckHoldDetail({ v: 1, q, g: "e".repeat(32), r: ref.id })! });
}

export type FlexWorldShape = { dir: string; project: string; state: string; databaseFile: string; second: string; store: Store };
export type FlexWorld = {
  world: FlexWorldShape; store: Store; digest: string; token: string;
  gen: (who?: string) => number;
  insertThread: (id: string, by?: string, state?: string, baseSha?: string, folder?: string) => void;
  close: () => void;
};
export function plantTerms(store: Store, repo: string, by: string, now: Date, over: Partial<Omit<FlexibleTerms, "caps">> & { caps?: Partial<FlexibleTerms["caps"]> } = {}): { terms: FlexibleTerms; digest: string } {
  const { caps, ...rest } = over;
  const terms: FlexibleTerms = { version: 1, repo, signer: by, signerGeneration: store.accountOf(by)!.generation, starters: "approvers-with-access", passwordFreeUpTo: "full", max: "full", default: "full", network: "confined", caps: { liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null, ...caps }, ...rest };
  const json = flexibleTermsJson(terms), digest = flexibleDigestOf(terms), at = now.toISOString();
  store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'password-now', ?, ?)").run(repo, json, digest, json, digest, by, at, by, at);
  return { terms, digest };
}
export function plantSignIn(store: Store, state: string, person: string, token = ["sk", "ant", "oat01", randomBytes(24).toString("hex")].join("-"), now = new Date()): void {
  const generation = randomBytes(16).toString("hex"), stamp = now.toISOString(), acctGen = store.accountOf(person)!.generation;
  if (createSignInSecret(state, { person, generation, kind: "setup-token", value: token }) !== "ok") throw new Error("sign-in secret");
  store.handle.prepare("UPDATE flexible_sign_in SET state = 'retiring', retired_at = ? WHERE person = ? AND state <> 'retiring'").run(stamp, person);
  store.handle.prepare("INSERT INTO flexible_sign_in (person, account_generation, generation, kind, check_outcome, save_op, proof, staged_at, activated_at, state) VALUES (?, ?, ?, 'setup-token', 'accepted', NULL, 'password-now', ?, ?, 'active')").run(person, acctGen, generation, stamp, stamp);
}
export function openFlexWorld(opts: {
  now: Date; signIn?: boolean | string[]; approvers?: string[]; projects?: Record<string, string[] | "*">; terms?: Parameters<typeof plantTerms>[4] | false; hashNames?: Record<string, string>;
}): FlexWorld {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-flex-"))), project = makeGitRepo(dir, "shop"), state = join(dir, "toolroll");
  mkdirSync(state, { mode: 0o700 }); chmodSync(state, 0o700);
  const second = commitRepoFiles(project, { "README.md": "# Shop\n" }, "second"), databaseFile = join(state, "orders.db"), store = openStore(databaseFile);
  store.upsertProject(project, "shop", opts.now);
  const lead = (opts.approvers ?? ["alex"])[0]!;
  let token = "";
  for (const name of opts.approvers ?? ["alex"]) {
    const h = opts.hashNames?.[name];
    if (h) store.saveApprover(name, h.startsWith("$") ? h : hashPassword(h), opts.now);
    else { const res = addApprover(store, name, opts.now); if (!res.ok) throw new Error(res.reason); if (name === "alex") token = res.token; }
  }
  for (const [name, p] of Object.entries(opts.projects ?? {})) store.setAccountProjects(name, p === "*" ? [project] : p, lead, opts.now);
  setFlexibleSetting(store, true, lead, opts.now);
  const seeded = opts.terms === false ? null : plantTerms(store, project, lead, opts.now, opts.terms);
  for (const who of Array.isArray(opts.signIn) ? opts.signIn : opts.signIn ? ["alex"] : []) plantSignIn(store, state, who, undefined, opts.now);
  const world: FlexWorldShape = { dir, project, state, databaseFile, second, store };
  return {
    world, store, digest: seeded?.digest ?? "", token, gen: (who = "alex") => store.accountOf(who)!.generation,
    insertThread: (id, by = "alex", s = "ready", baseSha = second, folder = join(state, "threads", id)) => {
      mkdirSync(folder, { recursive: true });
      store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, project, baseSha, `refs/toolroll/threads/${id}/base`, folder, by, opts.now.toISOString(), s);
    },
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

export function buildPassingRun(store: Store, evRoot: string, repo: string, taskId: string, branch: string, worktree: string, baseSha: string, headSha: string, at: Date): { runId: number; pubId: number; refId: number } {
  const ref = store.lookupRef(taskId)!, scope = store.getScope(taskId)!, stamp = at.toISOString();
  const runId = Number(store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, branch, worktree, model, role, provider, started_at, finished_at, base_revision, head_revision, scope_digest, committed, outcome) VALUES (?, ?, 'w1', ?, ?, 'sonnet', 'builder', 'claude', ?, ?, ?, ?, ?, 1, 'built')`).run(ref.id, `lease-${taskId}`, branch, worktree, stamp, stamp, baseSha, headSha, scope.digest).lastInsertRowid);
  mkdirSync(evRoot, { recursive: true });
  storeEvidence(store, evRoot, runId, "check-log", "check.log", Buffer.from("PASS\n"), "machine check", at, { captureStatus: "ok", redacted: false });
  sealVerificationReceipt(store, evRoot, runId, headSha, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, at);
  recordRunCheckLevel(store, { id: runId, taskId, repo }, "full", "project", at);
  store.handle.prepare("INSERT INTO run_check (run, status, exit_code, suites_json, release, recorded_at) VALUES (?, 'passed', 0, '[]', 0, ?)").run(runId, stamp);
  const pubId = store.createPublicationIntent({ run: runId, taskRef: ref.id, githubRepo: "acme/payments-api", remote: "origin", base: "main", head: branch, headSha, bodyHash: "h1", draft: false }, at);
  store.handle.prepare("UPDATE publication SET state = 'opened', pr_number = 42, pr_url = 'https://github.com/acme/payments-api/pull/42' WHERE id = ?").run(pubId);
  store.handle.prepare("INSERT INTO pull_request_follow (publication, flow_card, revisions, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)").run(pubId, stamp, stamp);
  return { runId, pubId, refId: ref.id };
}

export function mockGithubExec(headSha: string, opts: { mergeResult?: { code: number; stderr?: string }; mergeCommit?: string | null; viewOid?: string; log?: string[] } = {}) {
  return async (_c: string, args: readonly string[]) => {
    opts.log?.push(`${args[0]} ${args[1]}`);
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: opts.mergeCommit ? "MERGED" : "OPEN", isDraft: false, headRefOid: opts.viewOid ?? headSha, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], mergeCommit: opts.mergeCommit ? { oid: opts.mergeCommit } : null, baseRefName: "main", url: "https://github.com/acme/payments-api/pull/42" }), stderr: "", notFound: false };
    }
    return { code: opts.mergeResult?.code ?? 0, stdout: "", stderr: opts.mergeResult?.stderr ?? "", notFound: false };
  };
}
