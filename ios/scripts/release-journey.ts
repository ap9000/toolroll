import { execFileSync } from "node:child_process";
import { propose } from "../../src/scope.js";
import { carriedTaskId, releaseCheckPurposeFor } from "../../src/release-carry.js";
import type { Store } from "../../src/store.js";

/** A release that waits for its owner's yes, in the seeded Mac's own repository. The verified release before it lets the
 * card's list of changes come from Git alone. */
export function offerRelease(store: Store, repo: string, person: string, git: typeof execFileSync = execFileSync) {
  const version = "2.4.0", now = new Date();
  const read = (...args: string[]) => git("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const candidate = read("rev-parse", "HEAD"), tree = read("rev-parse", "HEAD^{tree}");
  const id = Number(store.handle.prepare(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha,
    approved_tree, tip_sha, tip_task, policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at)
    VALUES (?,1,'2.3.0',1,'b','main','t','d',?,?,?,'t','{}','p',1,'v','a','merged',?,?)`)
    .run(repo, candidate, tree, candidate, now.toISOString(), now.toISOString()).lastInsertRowid);
  store.handle.prepare(`INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, external_ref, reserved_at, finished_at)
    VALUES (?,?,'merge','t',?,1,'succeeded',?,?,?)`).run(`op-${id}`, id, candidate, candidate, now.toISOString(), now.toISOString());
  store.setVerifyCommand({ repo, command: "node --version", timeoutMs: 60_000, approvedBy: person }, now);
  const taskId = carriedTaskId(version, candidate);
  store.createTask({ id: taskId, title: `Release ${version}` }, now);
  store.placeTask(store.refFor("built-in", taskId).id, repo, {}, now);
  const check = releaseCheckPurposeFor(store, { repo, version, branch: "release-2.4.0", pr: 24, candidate });
  if (!check.ok) throw new Error(`release: ${check.why}`);
  propose(store, { taskId, goal: `Verify ${version}`, candidate, releaseCheck: check.purpose, now,
    acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }] });
  return taskId;
}
