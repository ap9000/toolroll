/**
 * A planner or builder start never makes another writer wait for git: what a run is given is read with the database
 * free, then checked against its state at the write. A stand-in `git` writes to the same database from its own
 * connection, with no wait, each time git runs; it can also change one thing the context rests on at that moment.
 * One repository and one set of saved rows serve every test: each gets its own copy of the database.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { storeEvidence } from "./evidence.js";
import { PreparedReads } from "./prepared-reads.js";
import { changeKnowledge, knowledgeContext, knowledgeView, readKnowledgeSnapshot } from "./project-knowledge.js";
import { changeLearning, learningContext, learningIdentity, learningSha, learningView } from "./project-learning.js";
import { recordDecision } from "./project-memory.js";
import { changeSkills, freezeSkills, importSkill, readSkillsSnapshot, skillsView } from "./project-skills.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { allowProgramsInSaves } from "../test/no-programs-in-saves.js";

const NOW = new Date("2026-12-28T12:00:00Z");
const realGit = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git");
const path = process.env["PATH"], dist = resolve(import.meta.dirname, "../dist");
let root: string, repo: string, evidence: string, db: string, store: Store, password: string, head: string, later: string, serial = 0;
/** Runs waiting to start, and one whose context is already saved, in every test's database. */
let planner: number, builder: number, started: number, reviewer: number, reviewed: number;
const git = (...args: string[]) => execFileSync(realGit, ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function start(role: "builder" | "planner" = "builder"): number {
  const id = `task-${serial++}`; store.createTask({ id, title: "Improve mobile design" }, NOW);
  const ref = store.refFor("built-in", id).id; store.placeTask(ref, repo);
  propose(store, { taskId: id, goal: "Improve mobile design", touches: ["mobile.md", "f.ts"], acceptance: [], now: NOW }); approve(store, id, "alex", NOW, store.getScope(id)!.digest, password);
  const route = store.routeAuthorityFor(ref, role, { provider: "claude", model: "sonnet" }); if (!route?.ok) throw new Error("route");
  const run = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "runner", role, branch: `b/${id}`, worktree: repo, provider: "claude", model: "sonnet", now: NOW, route: route.stamp });
  store.stampRun(run, { baseRevision: head, scopeDigest: store.getScope(id)!.digest });
  return run;
}
/** A finished build with its saved diff, and the review of it. */
function reviewedBuild(): { source: number; artifact: number; reviewer: number } {
  const source = start(), patch = "diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n+export const n = 1;\n";
  const artifact = storeEvidence(store, evidence, source, "terminal-diff", "diff.patch", Buffer.from(patch), "fixture", NOW, { captureStatus: "ok" });
  store.recordOutcomeFacts(source, { headRevision: head }); store.finishRun(source, { outcome: "built", committed: true, now: NOW });
  const asked = store.requestReview(source, "alex", NOW); if (!asked.ok) throw new Error(asked.reason);
  const admitted = store.admitReview(asked.id, { runner: "runner", token: "runner-token", provider: "claude", model: "sonnet" }, NOW); if (!admitted.ok) throw new Error(admitted.reason);
  return { source, artifact, reviewer: admitted.reviewerRunId };
}
function knowledge(action: "instructions" | "save", draft: Parameters<typeof changeKnowledge>[1]["draft"], revision = knowledgeView(store, repo, "alex").revision): void {
  changeKnowledge(store, { repo, actor: "alex", identity: learningIdentity(repo), revision, action, draft }, NOW);
}
function lessons(action: "enable" | "adopt" | "pause"): void {
  const now = learningView(store, evidence, repo, "alex"), one = now.lessons[0]!;
  changeLearning(store, evidence, { repo, actor: "alex", identity: now.identity, revision: now.revision, action, lesson: one.id, version: one.version, sha: one.sha }, NOW);
}
function skill(sha: string, action: "enable" | "disable"): void {
  const now = skillsView(store, repo, "alex");
  changeSkills(store, { repo, actor: "alex", identity: now.identity, revision: now.revision, sha, action }, NOW);
}
const copyTo = (name: string): void => { store.handle.exec("PRAGMA wal_checkpoint(TRUNCATE)"); copyFileSync(db, join(root, name)); };
function use(name: string): void {
  for (const end of ["-wal", "-shm"]) rmSync(db + end, { force: true });
  copyFileSync(join(root, name), db); store = openStore(db);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-context-lock-")));
  repo = join(root, "repo"); evidence = join(root, "evidence"); db = join(root, "test.db");
  for (const dir of [repo, evidence, join(root, "bin")]) mkdirSync(dir);
  writeFileSync(join(root, "probe.mjs"), `import { appendFileSync, existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(db)}, { timeout: 0 }), change = ${JSON.stringify(join(root, "change.mjs"))}, once = ${JSON.stringify(join(root, "once"))} + process.pid + ".mjs";
let answer = "written";
try {
  db.exec("BEGIN IMMEDIATE");
  db.exec("UPDATE runner SET host = 'seen'");
  db.exec("COMMIT");
  // A project's folder is the first thing git is asked for: the change waits for a later question, if there is one.
  if (existsSync(change) && !process.argv.includes("--git-common-dir")) { renameSync(change, once); await (await import(once)).default(db); answer = "changed"; }
} catch (error) { answer = String(error.message); }
appendFileSync(${JSON.stringify(join(root, "log"))}, answer + "\\n");
`);
  // Every read also lists the config first; looking once per read is enough.
  writeFileSync(join(root, "bin", "git"), `#!/bin/sh\ncase " $* " in *" config "*|*" version "*) ;; *) '${process.execPath}' '${join(root, "probe.mjs")}' "$@" ;; esac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(root, "bin", "git"), 0o755);
  git("init", "-q"); writeFileSync(join(repo, "mobile.md"), "# Mobile design\nUse short labels.\n"); writeFileSync(join(repo, "f.ts"), "export const n = 1;\n");
  git("add", "."); git("commit", "-qm", "seed"); head = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "mobile.md"), "# Mobile design\nUse longer labels.\n"); git("commit", "-qam", "later"); later = git("rev-parse", "HEAD"); git("reset", "-q", "--hard", head);
  store = openStore(db);
  const user = addApprover(store, "alex", NOW); if (!user.ok) throw new Error("fixture"); password = user.token;
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", NOW);
  register(store, { name: "runner", host: "test", capacity: 100, repos: [repo], now: NOW, newToken: () => "runner-token" });
  store.upsertProject(repo, "repo", NOW);
  knowledge("instructions", { instructions: "Keep copy concise." }); knowledge("save", { title: "Mobile design", path: "mobile.md" });
  recordDecision(store, { repo, actor: "alex", draft: { claim: "Mobile design uses tabs.", why: "Shorter." } }, NOW);
  skill(importSkill(store, repo, "alex", [{ path: "SKILL.md", base64: Buffer.from("---\nname: copy-review\ndescription: Review copy.\n---\nShort words.\n").toString("base64") }], "Uploaded local folder", NOW).sha, "enable");
  const waiting = reviewedBuild(); reviewed = waiting.source; reviewer = waiting.reviewer;
  started = start(); knowledgeContext(store, started);
  // One suggested lesson on f.ts, from a reviewed run: first not yet recovered, then in use.
  const from = reviewedBuild(), sha256 = store.getArtifact(from.artifact)!.sha256;
  learningContext(store, evidence, from.reviewer, "review", NOW); store.stampProviderStart(from.reviewer, NOW);
  store.ingestReview({ reviewerRunId: from.reviewer, runId: from.source, evidenceRoot: evidence, artifactId: from.artifact, author: "reviewer:claude", comments: [], judgements: [],
    learning: [{ kind: "project", observation: "f keeps its boundary.", action: "Check f.", paths: ["f.ts"], phases: ["plan", "build"], evidence: [{ artifactId: from.artifact, sha256, excerpt: "+export const n = 1;" }] }],
    bindings: { diffSha: sha256, scopeDigest: null, headSha: head, proof: null, checkLog: null, screenshots: [] } }, NOW);
  planner = start("planner"); builder = start();
  copyTo("reviewed.db"); lessons("enable"); copyTo("suggested.db"); lessons("adopt"); copyTo("ready.db"); store.close();
});
beforeEach(() => use("ready.db"));
afterEach(() => {
  process.env["PATH"] = path; store.close();
  for (const name of ["log", "change.mjs"]) rmSync(join(root, name), { force: true });
  // A replaced project folder goes back: its identity is this same folder's.
  if (existsSync(join(root, "old.git"))) { rmSync(join(repo, ".git"), { recursive: true, force: true }); renameSync(join(root, "old.git"), join(repo, ".git")); }
  git("reset", "-q", "--hard", head);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run `body` with the stand-in git; `change` runs once, while git is running. Every git run must have found the database free. */
function whileGitRuns<T>(body: () => T, change?: string): T {
  rmSync(join(root, "log"), { force: true });
  if (change !== undefined) writeFileSync(join(root, "change.mjs"), change);
  process.env["PATH"] = `${join(root, "bin")}${delimiter}${path ?? ""}`;
  try { return body(); }
  finally {
    process.env["PATH"] = path;
    const seen = new Set(readFileSync(join(root, "log"), "utf8").trim().split("\n"));
    if (change === undefined) expect(seen).toEqual(new Set(["written"]));
    else { expect(seen).toContain("changed"); expect([...seen].filter(one => one !== "written" && one !== "changed")).toEqual([]); }
  }
}
/** Run `body` with the stand-in git, which it must never start. */
function withoutGit<T>(body: () => T): T {
  rmSync(join(root, "log"), { force: true });
  process.env["PATH"] = `${join(root, "bin")}${delimiter}${path ?? ""}`;
  try { return body(); } finally { process.env["PATH"] = path; expect(existsSync(join(root, "log"))).toBe(false); }
}
/** Run `change` once, after everything was read and before the write transaction opens. */
function justBeforeTheWrite(change: () => void): void {
  const transact = store.transact.bind(store);
  store.transact = body => { store.transact = transact; change(); return transact(body); };
}
const sql = (statement: string, ...values: (string | number)[]): string => `export default db => { db.prepare(${JSON.stringify(statement)}).run(...${JSON.stringify(values)}); };`;
const endRun = (run: number) => sql("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?", NOW.toISOString(), run);
const leave = () => sql("UPDATE approver SET revoked_at = ?", NOW.toISOString());
const rows = (table: string, run: number) => store.handle.prepare(`SELECT * FROM ${table} WHERE run = ?`).all(run);
/** The same start in another process, on its own connection, with the real git: its answer goes to `other`. */
const startElsewhere = (module: string, fn: string, run: number) => `import { writeFileSync } from "node:fs";
  import { openStore } from ${JSON.stringify(join(dist, "store.js"))}; import { ${fn} } from ${JSON.stringify(join(dist, module))};
  export default () => { process.env.PATH = ${JSON.stringify(path)}; const store = openStore(${JSON.stringify(db)}); writeFileSync(${JSON.stringify(join(root, "other"))}, JSON.stringify(${fn}(store, ${run}))); store.close(); };`;
const elsewhere = (): unknown => JSON.parse(readFileSync(join(root, "other"), "utf8"));

test("another connection can write every time git runs for a start, and a resume gets the same bytes", () => {
  const run = planner, phase = "plan";
  const skills = withoutGit(() => freezeSkills(store, run));
  expect(skills).toMatchObject({ revision: 1, packages: [{ name: "copy-review" }] });
  const context = whileGitRuns(() => knowledgeContext(store, run));
  expect(context).toContain("Keep copy concise."); expect(context).toContain("Use short labels.");
  const advice = whileGitRuns(() => learningContext(store, evidence, run, phase, NOW));
  expect(advice).toContain("Check f.");
  expect(withoutGit(() => freezeSkills(store, run))).toEqual(skills);
  expect(withoutGit(() => knowledgeContext(store, run))).toBe(context);
  expect(withoutGit(() => learningContext(store, evidence, run, phase, NOW))).toBe(advice);
});

describe("project knowledge", () => {
  const newer = () => { const payload = JSON.stringify({ version: 1, instructions: "Use the new rule.", references: [] }); return [payload, learningSha(payload)] as const; };
  const saveNewer = () => `export default db => {
    db.prepare("INSERT INTO knowledge_change(repo,identity,revision,actor,at,payload,sha) VALUES (?,?,3,'alex',?,?,?)").run(...${JSON.stringify([repo, learningIdentity(repo), NOW.toISOString(), ...newer()])});
    db.prepare("UPDATE project_knowledge SET revision = 3, payload = ?, sha = ?").run(...${JSON.stringify(newer())}); };`;

  test("nothing is saved when the runner loses the project while git runs", () => {
    expect(() => whileGitRuns(() => knowledgeContext(store, builder), sql("UPDATE runner SET repos = '[]'"))).toThrow("cannot access");
    expect(rows("knowledge_snapshot", builder)).toEqual([]);
  });

  test("knowledge saved while git runs is what the run gets", () => {
    const context = whileGitRuns(() => knowledgeContext(store, builder), saveNewer());
    expect(context).toContain("Use the new rule."); expect(context).not.toContain("Keep copy concise.");
    expect(readKnowledgeSnapshot(store, builder)).toMatchObject({ revision: 3, references: [] });
  });

  test("a decision retired, a map turned off and a base moved while git runs are what the run gets", () => {
    git("reset", "-q", "--hard", later);
    const context = whileGitRuns(() => knowledgeContext(store, builder), `export default db => { db.exec("UPDATE project_decision SET status = 'retired'"); db.exec("UPDATE project SET code_map = 0"); db.exec("UPDATE run SET base_revision = '${later}' WHERE id = ${builder}"); };`);
    expect(context).not.toContain("Mobile design uses tabs.");
    expect(readKnowledgeSnapshot(store, builder)).toMatchObject({ references: [], omitted: [{ reason: "Source changed; refresh this reference" }], repository: { checkout: { baseRevision: later } } });
    expect(rows("code_map_snapshot", builder)).toMatchObject([{ state: "off" }]);
  });

  test("a project folder replaced just before the write: nothing read from the old one is saved", () => {
    expect(JSON.stringify(readKnowledgeSnapshot(store, started)!.repository)).toContain("Use short labels.");
    justBeforeTheWrite(() => { renameSync(join(repo, ".git"), join(root, "old.git")); git("init", "-q"); });
    expect(knowledgeContext(store, builder)).not.toContain("Use short labels.");
    expect(readKnowledgeSnapshot(store, builder)).toMatchObject({ revision: 0, instructions: "", omitted: [{ title: "Saved project knowledge" }], repository: { checkout: null } });
  });

  test("a review gets its builder's exact context, even one saved just before the review's own is written", () => {
    justBeforeTheWrite(() => {
      const other = new DatabaseSync(db);
      try { other.prepare("INSERT INTO knowledge_snapshot SELECT ?, repo, identity, payload, sha FROM knowledge_snapshot WHERE run = ?").run(reviewed, started); } finally { other.close(); }
    });
    expect(knowledgeContext(store, reviewer)).toContain("Keep copy concise.");
    expect(readKnowledgeSnapshot(store, reviewer)).toEqual({ ...readKnowledgeSnapshot(store, reviewed), capturedAt: expect.any(String), inheritedFrom: reviewed });
  });

  test("two starts of one run at once save one context and get the same bytes", () => {
    const context = whileGitRuns(() => knowledgeContext(store, builder), startElsewhere("project-knowledge.js", "knowledgeContext", builder));
    expect(context).toBe(elsewhere());
    expect(rows("knowledge_snapshot", builder)).toHaveLength(1);
    expect(rows("code_map_snapshot", builder)).toHaveLength(1);
    const used = rows("memory_use", builder);
    expect(used).toHaveLength(2);
    expect(new Set(used.map(row => row["kind"]))).toEqual(new Set(["decision", "reference"]));
  });

  test("a person's change reads its document with the database free, and loses to one saved meanwhile", () => {
    const save = () => knowledge("save", { title: "Second", path: "mobile.md" }, 2);
    expect(() => whileGitRuns(save, saveNewer())).toThrow("changed in another window");
    expect(knowledgeView(store, repo, "alex")).toMatchObject({ revision: 3, knowledge: { references: [] } });
  });
  test("a person's change is refused when their access ends while git runs", () => {
    expect(() => whileGitRuns(() => knowledge("save", { title: "Second", path: "mobile.md" }, 2), leave())).toThrow("outside your access");
    expect(store.handle.prepare("SELECT revision FROM project_knowledge").get()).toEqual({ revision: 2 });
  });
});

describe("skills", () => {
  test("none are saved when the run ends just before the write", () => {
    justBeforeTheWrite(() => { store.handle.prepare("UPDATE run SET outcome = 'failed', finished_at = ? WHERE id = ?").run(NOW.toISOString(), builder); });
    expect(() => freezeSkills(store, builder)).toThrow("unavailable for this run");
    expect(rows("skill_snapshot", builder)).toEqual([]);
  });
  test("two starts of one run at once save one choice and get the same skills", () => {
    let first: unknown;
    justBeforeTheWrite(() => { const other = openStore(db); try { first = freezeSkills(other, builder); } finally { other.close(); } });
    expect(freezeSkills(store, builder)).toEqual(first);
    expect(rows("skill_snapshot", builder)).toHaveLength(1);
  });
  test("a skill turned off just before the write is not given", () => {
    justBeforeTheWrite(() => {
      const other = openStore(db), mine = store; store = other;
      try { skill(Object.values(skillsView(other, repo, "alex").selection)[0]!.sha, "disable"); } finally { store = mine; other.close(); }
    });
    expect(freezeSkills(store, builder)).toMatchObject({ revision: 2, packages: [] });
  });
  test("a project folder replaced just before the write gets none of the old project's skills", () => {
    justBeforeTheWrite(() => { renameSync(join(repo, ".git"), join(root, "old.git")); git("init", "-q"); });
    expect(freezeSkills(store, builder)).toMatchObject({ revision: 0, identity: "unconfigured", packages: [] });
    expect(readSkillsSnapshot(store, builder)).toMatchObject({ packages: [] });
  });
});

describe("lessons", () => {
  test("another connection can write while a finished review's lesson is recovered at a start", () => {
    store.close(); use("reviewed.db");
    whileGitRuns(() => learningContext(store, evidence, builder, "build", NOW));
    expect(store.handle.prepare("SELECT status FROM project_lesson").all()).toEqual([{ status: "proposed" }]);
  });
  test("a project folder replaced by its own copy just before a recovered lesson is written: the old folder's lesson is not saved", () => {
    store.close(); use("reviewed.db");
    justBeforeTheWrite(() => { renameSync(join(repo, ".git"), join(root, "old.git")); cpSync(join(root, "old.git"), join(repo, ".git"), { recursive: true }); });
    expect(learningContext(store, evidence, builder, "build", NOW)).toBe("");
    expect(existsSync(join(root, "old.git"))).toBe(true);
    expect(store.handle.prepare("SELECT status FROM project_lesson").all()).toEqual([]);
    expect(store.handle.prepare("SELECT reason FROM learning_event WHERE dedupe LIKE 'capture:%'").all()).toEqual([{ reason: "Learning project identity changed." }]);
  });
  test.each([
    ["the lesson is turned off", () => sql("UPDATE project_lesson SET status = 'disabled', version = version + 1"), 1],
    ["its adopter leaves", leave, 1],
    ["the run ends", endRun, 0],
  ])("none when, while git runs, %s", (_name, change, saved) => {
    expect(whileGitRuns(() => learningContext(store, evidence, builder, "build", NOW), change(builder))).toBe("");
    expect(rows("learning_snapshot", builder)).toHaveLength(saved);
  });
  test("lessons another start saved while git ran are the ones given", () => {
    const payload = `\nadvice\n${JSON.stringify({ lessons: [{ id: 7 }] })}\n`;
    expect(whileGitRuns(() => learningContext(store, evidence, builder, "build", NOW), sql("INSERT INTO learning_snapshot VALUES (?,?,?,?,?,?)", builder, repo, learningIdentity(repo), payload, learningSha(payload), NOW.toISOString()))).toBe(payload);
    expect(rows("learning_snapshot", builder)).toHaveLength(1);
  });
  test.each([["lessons change", () => sql("UPDATE learning_policy SET revision = revision + 1"), "Learning changed"], ["their access ends", leave, "Project access"]])("a person's change is refused when, while git runs, %s", (_name, change, problem) => {
    store.close(); use("suggested.db");
    const one = learningView(store, evidence, repo, "alex"), lesson = one.lessons[0]!;
    expect(() => whileGitRuns(() => changeLearning(store, evidence, { repo, actor: "alex", identity: one.identity, revision: one.revision, action: "adopt", lesson: lesson.id, version: lesson.version, sha: lesson.sha }, NOW), change())).toThrow(problem);
    expect(store.handle.prepare("SELECT status FROM project_lesson").all()).toEqual([{ status: "proposed" }]);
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

describe("inside a caller's own transaction", () => {
  test("the body runs once, writing, and reads as it goes: nothing is replayed, refused or tried again", () => {
    let asked = 0; const passes: boolean[] = [];
    const reads = new PreparedReads();
    const answer = store.transact(() => {
      store.handle.exec("UPDATE runner SET host = 'caller'");
      return reads.write(store, writing => {
        passes.push(writing); reads.unchanged(["folder"], String(asked));
        return reads.read(["never the same", asked++], () => "read now");
      });
    });
    expect([answer, passes, asked]).toEqual(["read now", [true], 1]);
    expect(store.handle.prepare("SELECT host FROM runner").get()).toEqual({ host: "caller" });
  });
  test("a person's change joins it: seen inside, and gone when the caller rolls back", () => {
    allowProgramsInSaves("the caller already holds the database when this change is made, so there is no time before the save", () => {
      expect(() => store.transact(() => {
        knowledge("save", { title: "Second", path: "mobile.md" });
        expect(knowledgeView(store, repo, "alex").revision).toBe(3);
        throw new Error("the caller stops");
      })).toThrow("the caller stops");
    });
    expect(knowledgeView(store, repo, "alex").revision).toBe(2);
  });
});
