/**
 * A planner or builder start never makes another writer wait for git: what a run is given is read with the database
 * free, then checked against its state at the write. A stand-in `git` writes to the same database from its own
 * connection, with no wait, each time git runs; it can also change one thing the context rests on at that moment.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { storeEvidence } from "./evidence.js";
import { PreparedReads } from "./prepared-reads.js";
import { changeKnowledge, knowledgeContext, knowledgeView, readKnowledgeSnapshot } from "./project-knowledge.js";
import { changeLearning, learningContext, learningIdentity, learningSha, learningView } from "./project-learning.js";
import { recordDecision } from "./project-memory.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-28T12:00:00Z");
const realGit = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git");
let root: string, repo: string, evidence: string, db: string, store: Store, password: string, head: string, path: string | undefined, serial: number;
const git = (...args: string[]) => execFileSync(realGit, ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-context-lock-")));
  repo = join(root, "repo"); evidence = join(root, "evidence"); db = join(root, "test.db"); serial = 0; path = process.env["PATH"];
  for (const dir of [repo, evidence, join(root, "bin")]) mkdirSync(dir);
  writeFileSync(join(root, "probe.mjs"), `import { appendFileSync, existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(db)}, { timeout: 0 }), change = ${JSON.stringify(join(root, "change.mjs"))};
let answer = "written";
try {
  db.exec("BEGIN IMMEDIATE");
  db.exec("UPDATE runner SET host = 'seen'");
  db.exec("COMMIT");
  // The change comes once the repository was found: its identity is the first thing git is asked.
  if (existsSync(change) && !process.argv.includes("--git-common-dir")) { renameSync(change, change + ".done.mjs"); await (await import(change + ".done.mjs")).default(db); answer = "changed"; }
} catch (error) { answer = String(error.message); }
appendFileSync(${JSON.stringify(join(root, "log"))}, answer + "\\n");
`);
  // Every read also lists the config first; looking once per read is enough.
  writeFileSync(join(root, "bin", "git"), `#!/bin/sh\ncase " $* " in *" config "*|*" version "*) ;; *) '${process.execPath}' '${join(root, "probe.mjs")}' "$@" ;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(root, "bin", "git"), 0o755);
  git("init", "-q"); writeFileSync(join(repo, "mobile.md"), "# Mobile design\nUse short labels.\n"); writeFileSync(join(repo, "f.ts"), "export const n = 1;\n");
  git("add", "."); git("commit", "-qm", "seed"); head = git("rev-parse", "HEAD");
  store = openStore(db);
  const user = addApprover(store, "alex", NOW); if (!user.ok) throw new Error("fixture"); password = user.token;
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", NOW);
  register(store, { name: "runner", host: "test", capacity: 100, repos: [repo], now: NOW, newToken: () => "runner-token" });
});
afterEach(() => { process.env["PATH"] = path; store.close(); rmSync(root, { recursive: true, force: true }); });

function start(role: "builder" | "planner" = "builder"): number {
  const id = `task-${serial++}`; store.createTask({ id, title: "Improve mobile design" }, NOW);
  const ref = store.refFor("built-in", id).id; store.placeTask(ref, repo);
  propose(store, { taskId: id, goal: "Improve mobile design", touches: ["mobile.md", "f.ts"], acceptance: [], now: NOW }); approve(store, id, "alex", NOW, store.getScope(id)!.digest, password);
  const route = store.routeAuthorityFor(ref, role, { provider: "claude", model: "sonnet" }); if (!route?.ok) throw new Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "runner", role, branch: `b/${id}`, worktree: repo, provider: "claude", model: "sonnet", now: NOW, route: route.stamp });
  store.stampRun(run, { baseRevision: head, scopeDigest: store.getScope(id)!.digest });
  return run;
}
function review(source: number): number {
  const asked = store.requestReview(source, "alex", NOW); if (!asked.ok) throw new Error(asked.reason);
  const admitted = store.admitReview(asked.id, { runner: "runner", token: "runner-token", provider: "claude", model: "sonnet" }, NOW); if (!admitted.ok) throw new Error(admitted.reason);
  return admitted.reviewerRunId;
}
function knowledge(action: "instructions" | "save", draft: Parameters<typeof changeKnowledge>[1]["draft"]): void {
  const now = knowledgeView(store, repo, "alex");
  changeKnowledge(store, { repo, actor: "alex", identity: now.identity, revision: now.revision, action, draft }, NOW);
}
/** A finished build with its saved diff. */
function built(): { source: number; artifact: number } {
  const source = start(), patch = "diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n+export const n = 1;\n";
  const artifact = storeEvidence(store, evidence, source, "terminal-diff", "diff.patch", Buffer.from(patch), "fixture", NOW, { captureStatus: "ok" });
  store.recordOutcomeFacts(source, { headRevision: head }); store.finishRun(source, { outcome: "built", committed: true, now: NOW });
  return { source, artifact };
}
/** One suggested lesson on f.ts, from a reviewed run. */
function lesson(): void {
  const { source, artifact } = built(), reviewer = review(source); learningContext(store, evidence, reviewer, "review", NOW); store.stampProviderStart(reviewer, NOW);
  const sha256 = store.getArtifact(artifact)!.sha256;
  store.ingestReview({ reviewerRunId: reviewer, runId: source, evidenceRoot: evidence, artifactId: artifact, author: "reviewer:claude", comments: [], judgements: [],
    learning: [{ kind: "project", observation: "f keeps its boundary.", action: "Check f.", paths: ["f.ts"], phases: ["plan", "build"], evidence: [{ artifactId: artifact, sha256, excerpt: "+export const n = 1;" }] }],
    bindings: { diffSha: sha256, scopeDigest: null, headSha: head, proof: null, checkLog: null, screenshots: [] } }, NOW);
}
function useLesson(): void {
  const change = (action: "enable" | "adopt") => {
    const now = learningView(store, evidence, repo, "alex"), one = now.lessons[0]!;
    changeLearning(store, evidence, { repo, actor: "alex", identity: now.identity, revision: now.revision, action, lesson: one.id, version: one.version, sha: one.sha }, NOW);
  };
  change("enable"); change("adopt");
}
/** Run `body` with the stand-in git; `change` runs once, while git is running. Every git run must have found the database free. */
function whileGitRuns<T>(body: () => T, change?: string): T {
  if (change !== undefined) writeFileSync(join(root, "change.mjs"), change);
  process.env["PATH"] = `${join(root, "bin")}${delimiter}${path ?? ""}`;
  try { return body(); }
  finally {
    process.env["PATH"] = path;
    const seen = new Set(readFileSync(join(root, "log"), "utf8").trim().split("\n"));
    expect(seen).toEqual(new Set(change === undefined ? ["written"] : ["written", "changed"]));
  }
}
/** Run `change` once, after everything was read and before the write transaction opens. */
function justBeforeTheWrite(change: () => void): void {
  const transact = store.transact.bind(store);
  store.transact = body => { store.transact = transact; change(); return transact(body); };
}
const sql = (statement: string, ...values: (string | number)[]): string => `export default db => { db.prepare(${JSON.stringify(statement)}).run(...${JSON.stringify(values)}); };`;
const rows = (table: string, run: number) => store.handle.prepare(`SELECT * FROM ${table} WHERE run = ?`).all(run);

describe("what a run is given", () => {
  beforeEach(() => {
    knowledge("instructions", { instructions: "Keep copy concise." });
    knowledge("save", { title: "Mobile design", path: "mobile.md" });
  });

  test.each(["planner", "builder"] as const)("another connection can write every time git runs for a %s, and a resume gets the same bytes", role => {
    lesson(); useLesson();
    const run = start(role);
    const context = whileGitRuns(() => knowledgeContext(store, run));
    expect(context).toContain("Keep copy concise."); expect(context).toContain("Use short labels.");
    const lessons = whileGitRuns(() => learningContext(store, evidence, run, role === "planner" ? "plan" : "build", NOW));
    expect(lessons).toContain("Check f.");
    expect(whileGitRuns(() => knowledgeContext(store, run))).toBe(context);
    expect(whileGitRuns(() => learningContext(store, evidence, run, role === "planner" ? "plan" : "build", NOW))).toBe(lessons);
  });

  test("another connection can write while a finished review's lesson is recovered at a start", () => {
    lesson();
    const run = start();
    whileGitRuns(() => learningContext(store, evidence, run, "build", NOW));
    expect(store.handle.prepare("SELECT status FROM project_lesson").all()).toEqual([{ status: "proposed" }]);
  });

  const newer = () => { const payload = JSON.stringify({ version: 1, instructions: "Use the new rule.", references: [] }); return [payload, learningSha(payload)] as const; };
  test.each([
    ["the run ends", (run: number) => sql("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?", NOW.toISOString(), run), "unavailable for this run"],
    ["the runner loses the project", () => sql("UPDATE runner SET repos = '[]'"), "cannot access"],
  ])("nothing is saved when, while git runs, %s", (_name, change, problem) => {
    const run = start();
    expect(() => whileGitRuns(() => knowledgeContext(store, run), change(run))).toThrow(problem);
    expect(rows("knowledge_snapshot", run)).toEqual([]);
  });

  test("knowledge saved while git runs is what the run gets", () => {
    const run = start(), [payload, sha] = newer(), identity = learningIdentity(repo);
    const context = whileGitRuns(() => knowledgeContext(store, run), `export default db => {
      db.prepare("INSERT INTO knowledge_change(repo,identity,revision,actor,at,payload,sha) VALUES (?,?,3,'alex',?,?,?)").run(...${JSON.stringify([repo, identity, NOW.toISOString(), payload, sha])});
      db.prepare("UPDATE project_knowledge SET revision = 3, payload = ?, sha = ?").run(...${JSON.stringify([payload, sha])}); };`);
    expect(context).toContain("Use the new rule."); expect(context).not.toContain("Keep copy concise.");
    expect(readKnowledgeSnapshot(store, run)).toMatchObject({ revision: 3, references: [] });
  });

  test("a decision retired, a map turned off and a base moved while git runs are what the run gets", () => {
    recordDecision(store, { repo, actor: "alex", draft: { claim: "Mobile design uses tabs.", why: "Shorter." } }, NOW);
    store.upsertProject(repo, "repo", NOW);
    writeFileSync(join(repo, "mobile.md"), "# Mobile design\nUse longer labels.\n"); git("add", "."); git("commit", "-qm", "later"); const later = git("rev-parse", "HEAD");
    const before = start(), run = start();
    expect(knowledgeContext(store, before)).toContain("Mobile design uses tabs.");
    const context = whileGitRuns(() => knowledgeContext(store, run), `export default db => { db.exec("UPDATE project_decision SET status = 'retired'"); db.exec("UPDATE project SET code_map = 0"); db.exec("UPDATE run SET base_revision = '${later}' WHERE id = ${run}"); };`);
    expect(context).not.toContain("Mobile design uses tabs.");
    expect(readKnowledgeSnapshot(store, run)).toMatchObject({ references: [], omitted: [{ reason: "Source changed; refresh this reference" }], repository: { checkout: { baseRevision: later } } });
    expect(rows("code_map_snapshot", run)).toMatchObject([{ state: "off" }]);
  });

  test("a project folder replaced just before the write: nothing read from the old one is saved", () => {
    const run = start(), like = start(); knowledgeContext(store, like);
    expect(JSON.stringify(readKnowledgeSnapshot(store, like)!.repository)).toContain("Use short labels.");
    justBeforeTheWrite(() => { renameSync(join(repo, ".git"), join(root, "old.git")); git("init", "-q"); });
    expect(knowledgeContext(store, run)).not.toContain("Use short labels.");
    expect(readKnowledgeSnapshot(store, run)).toMatchObject({ revision: 0, instructions: "", omitted: [{ title: "Saved project knowledge" }], repository: { checkout: null } });
  });

  test("a review gets its builder's exact context, even one saved just before the review's own is written", () => {
    const like = start(); knowledgeContext(store, like);
    const { source } = built(), reviewer = review(source);
    justBeforeTheWrite(() => {
      const other = new DatabaseSync(db);
      try { other.prepare("INSERT INTO knowledge_snapshot SELECT ?, repo, identity, payload, sha FROM knowledge_snapshot WHERE run = ?").run(source, like); } finally { other.close(); }
    });
    expect(knowledgeContext(store, reviewer)).toContain("Keep copy concise.");
    expect(readKnowledgeSnapshot(store, reviewer)).toEqual({ ...readKnowledgeSnapshot(store, source), capturedAt: expect.any(String), inheritedFrom: source });
  });

  test("two starts of one run at once save one context and get the same bytes", () => {
    const run = start(), dist = resolve(import.meta.dirname, "../dist");
    const context = whileGitRuns(() => knowledgeContext(store, run), `import { writeFileSync } from "node:fs";
      import { openStore } from ${JSON.stringify(join(dist, "store.js"))}; import { knowledgeContext } from ${JSON.stringify(join(dist, "project-knowledge.js"))};
      export default () => { process.env.PATH = ${JSON.stringify(path)}; const store = openStore(${JSON.stringify(db)}); writeFileSync(${JSON.stringify(join(root, "other"))}, knowledgeContext(store, ${run})); store.close(); };`);
    expect(context).toBe(readFileSync(join(root, "other"), "utf8"));
    expect(rows("knowledge_snapshot", run)).toHaveLength(1);
    expect(rows("code_map_snapshot", run)).toHaveLength(1);
    expect(rows("memory_use", run)).toHaveLength(1);
  });
});

describe("the lessons a run is given", () => {
  beforeEach(() => { lesson(); useLesson(); });
  test.each([
    ["the lesson is turned off", () => sql("UPDATE project_lesson SET status = 'disabled', version = version + 1"), 1],
    ["its adopter leaves", () => sql("UPDATE approver SET revoked_at = ?", NOW.toISOString()), 1],
    ["the run ends", (run: number) => sql("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?", NOW.toISOString(), run), 0],
  ])("none when, while git runs, %s", (_name, change, saved) => {
    const run = start();
    expect(whileGitRuns(() => learningContext(store, evidence, run, "build", NOW), change(run))).toBe("");
    expect(rows("learning_snapshot", run)).toHaveLength(saved);
  });
  test("lessons another start saved while git ran are the ones given", () => {
    const run = start(), identity = learningIdentity(repo), payload = `\nadvice\n${JSON.stringify({ lessons: [{ id: 7 }] })}\n`;
    expect(whileGitRuns(() => learningContext(store, evidence, run, "build", NOW), sql("INSERT INTO learning_snapshot VALUES (?,?,?,?,?,?)", run, repo, identity, payload, learningSha(payload), NOW.toISOString()))).toBe(payload);
    expect(rows("learning_snapshot", run)).toHaveLength(1);
  });
});

test("inputs that never settle save nothing and stop after a few tries, even when the body swallows the refusal", () => {
  let asked = 0;
  const reads = new PreparedReads();
  expect(() => reads.write(store, writing => {
    try { reads.read(["never the same", asked++], () => "answer"); } catch { /* read as none */ }
    if (writing) store.handle.exec("UPDATE runner SET host = 'wrong'");
  })).toThrow("kept changing");
  expect(asked).toBe(6);
  expect(store.handle.prepare("SELECT host FROM runner").get()).toEqual({ host: "test" });
});
