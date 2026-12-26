/** Exercise the coordinator and the two real deployment decisions. The only external
 * work supplied by the caller is the deploy check. Nothing can invoke a deployer,
 * change a link, push a tag or publish a package. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onlineCopy } from "../src/backup.js";
import { readVerifiedCommit, verifiedBlobs } from "../src/commit-extract.js";
import { purposeCheckMode } from "../src/contracts/release-terms.js";
import * as installedNightly from "../src/nightly-github.js";
import { runOperate } from "../src/operate.js";
import { gateTaskId, RELEASE_TAG_CHECKS, REQUIRED_PR_CHECKS, REQUIRED_PR_CHECKS_WORKFLOW, runRelease, type HomebrewState, type ReleaseAdapters } from "../src/release.js";
import { releaseAdapters } from "../src/release-adapters.js";
import { releaseBranchFor } from "../src/release-main.js";
import { addApprover } from "../src/scope.js";
import { unfencedStamp } from "../src/check-stamp.js";
import { openStore, recordCheckStamp } from "../src/store.js";
import { checkMain, scriptGate } from "./deploy-check-fixture.js";
import { approveReleaseWithPasskey, FIXTURE_PASSWORD, FIXTURE_REMOTE, RELEASE_NOW } from "./release-fixture.js";

export async function rehearseMain(repo: string, sha: string, check: Parameters<typeof checkMain>[2]) {
  const gitDir = join(repo, ".git");
  const commit = readVerifiedCommit(gitDir, sha);
  if (!commit.ok) throw new Error(commit.message);
  const tree = commit.value.tree;
  const files = verifiedBlobs(gitDir, tree, ["package.json", "CHANGELOG.md"]);
  if (!files.ok) throw new Error(files.message);
  const { version, name } = JSON.parse(files.value.get("package.json")!.bytes.toString()) as { version: string; name: string };
  const taskId = gateTaskId(version, sha), branch = releaseBranchFor(version);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "release-rehearsal-")));
  const databaseFile = join(dir, "orders.db");
  const store = openStore(databaseFile);
  try {
    const project = { repo, store, databaseFile, approved: sha, taskId };
    const actor = "operator";
    let instant = RELEASE_NOW.getTime() - 1000;
    const now = () => new Date(instant);
    const added = addApprover(store, actor, now(), undefined, () => FIXTURE_PASSWORD);
    if (!added.ok) throw new Error("Could not create the rehearsal account");
    store.upsertProject(repo, "rehearsal", now(), { remoteUrl: FIXTURE_REMOTE });
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now());
    store.setProjectCheckAccess(repo, "unsandboxed", actor, now(), { may: "widen" });
    store.setVerifyCommand({ repo, command: "node scripts/release-check.mjs --full", timeoutMs: 14 * 60_000, approvedBy: actor }, now());

    // Every installation has a release on its record, and its candidate is judged by what changed since. Without one the
    // deploy check also owes the upgrade path: old releases from npm, which its own workflow runs (upgrade-path.yml).
    const at = now().toISOString();
    const last = Number(store.handle.prepare(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task,
      policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at) VALUES (?,1,'0.0.0',1,'release-0.0.0','main','last-release','d',?,?,?,'last-release','{}','p',1,'v','a','merged',?,?)`)
      .run(repo, sha, tree, sha, at, at).lastInsertRowid);
    store.handle.prepare("INSERT INTO release_operation (id, authority, kind, task_id, candidate, epoch, state, external_ref, reserved_at, finished_at) VALUES ('last-release', ?, 'merge', 'last-release', ?, 1, 'succeeded', ?, ?, ?)")
      .run(last, sha, sha, at, at);

    const old = join(dir, "old", "dist"), next = join(dir, "new", "dist");
    let services = old, links = old, tag: string | null = null, published = false;
    let brew: HomebrewState = { kind: "missing" };
    const events: string[] = [];
    let filedDigest: string | undefined;
    let result: ReturnType<typeof checkMain> | undefined;
    const local = releaseAdapters({ checkout: repo, database: databaseFile, now, cli: ["fixture"], run: async (file, args) => {
      if (file === "fixture") {
        const [command, ...rest] = args;
        assert(command === "task" || command === "people");
        // In-process only. The generated rehearsal login never reaches a command line.
        if (command === "task" && rest[0] === "complete") rest.push("--as", actor, "--token", added.token);
        const lines: string[] = [];
        const code = await runOperate(command, rest, line => lines.push(line), { databaseFile, now: now() });
        return { code, stdout: lines.join("\n"), stderr: "" };
      }
      // releaseAdapters.deploy has just checked deploymentGate and extracted the
      // approved commit. Run the script's decision, never the script's effects.
      assert.equal(file, process.execPath);
      assert(args[0]?.endsWith("/scripts/deploy-browser.mjs"));
      assert(result);
      const run = Number(args[args.indexOf("--run") + 1]);
      const head = args[args.indexOf("--head") + 1]!;
      assert.equal(run, result.runId);
      assert.equal(head, sha);
      await installedNightly.refreshNightlyForDeploy(store, { runId: run, now, gh: async () => { throw new Error("Unexpected GitHub read"); } });
      const candidate = scriptGate(project, run, head, now(), { releaseFlow: args.includes("--operation"), nightlyRefreshed: true, installedNightly });
      assert.equal(candidate.taskId, taskId);
      assert.equal(candidate.runId, run);
      services = next;
      events.push("deploy");
      return { code: 0, stdout: JSON.stringify({ runtime: next }), stderr: "" };
    }, fetch: async () => { throw new Error("Unexpected network request"); } });

    const unexpected = async (): Promise<never> => { throw new Error("Unexpected release operation"); };
    const tap = "fixture/tap";
    const adapters: ReleaseAdapters = {
      now, say: message => console.log("Rehearsal |", message), release: local.release!,
      // The coordinator has filed the gate and is waiting for approval. Keep the
      // first proof older than approval so deployment needs the refreshed proof.
      async sleep() {
        assert(filedDigest && !result, "Unexpected wait in release rehearsal");
        instant = RELEASE_NOW.getTime();
        const yes = approveReleaseWithPasskey(store, taskId, actor, RELEASE_NOW, filedDigest);
        if (!yes.ok) throw new Error(yes.reason);
        const copy = join(dir, "copy", "orders.db");
        mkdirSync(join(dir, "copy"), { mode: 0o700 });
        await onlineCopy(databaseFile, copy);
        result = checkMain(project, copy, attempt => {
          // The outer command runs directly. The deploy check fences its own build and console.
          recordCheckStamp(store, attempt.runId, unfencedStamp(), now());
          return check(attempt);
        });
        assert.equal(result.coverage, "deploy");
        assert(result.receipt.ok);
        events.push("check");
        instant += 1000;
      },
      repo: {
        github: async () => "fixture/project", sync: async () => {}, remoteHead: unexpected, deleteBranch: unexpected,
        tree: async id => { assert.equal(id, sha); return tree; },
        fileAt: async (id, path) => { assert.equal(id, sha); return files.value.get(path)?.bytes.toString() ?? null; },
      },
      toolroll: {
        installed: async () => ({ services: [services], clis: ["toolroll", "standing-orders"].map(name => ({ name, runtime: links })) }),
        runtimeCommit: async runtime => runtime === next ? sha : "0".repeat(40),
        gate: id => local.toolroll.gate(id), busy: () => local.toolroll.busy(), deploy: input => local.toolroll.deploy(input),
        deploymentIdle: async () => true, recoverDeploy: unexpected,
        cliLinks: async () => ["toolroll", "standing-orders"].map(name => ({ name, path: join(dir, name), before: join(old, "bin.js") })),
        switchLinks: async () => { links = next; },
        async fileGate(input) {
          const filed = await local.toolroll.fileGate(input);
          assert.equal(purposeCheckMode(store.getScope(taskId)?.releaseCheck), "deploy");
          filedDigest = filed.scopeDigest;
          return filed;
        },
        async complete(id, digest) {
          const done = await local.toolroll.complete(id, digest);
          if (done.ok) events.push("complete");
          return done;
        },
      },
      github: {
        authenticated: async () => true, pullRequest: unexpected, merge: unexpected,
        mainHead: async () => sha, contains: async () => true, upToDateRequired: unexpected,
        main: {
          pull: async () => ({ kind: "merged", pr: 1, sha }),
          prove: async () => ({ ok: true, sha, tree, pr: 1, head: sha, branch }),
          firstParent: async () => ({ ok: true, after: [] }),
        },
        checks: async (slug, head, options) => {
          const names = slug === tap ? ["formula"] : options?.tag ? RELEASE_TAG_CHECKS : REQUIRED_PR_CHECKS;
          return names.map((name, i) => ({ name, head, status: "completed", conclusion: "success", app: "github-actions", suite: 1, id: i + 1,
            workflowPath: options?.tag ? ".github/workflows/publish.yml" : (REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[name] ?? ".github/workflows/ci.yml" }));
        },
        tag: async () => tag, release: async () => tag === sha,
        createTag: async (_, ref, id) => { assert.equal(ref, "v" + version); assert.equal(id, sha); tag = id; events.push("tag"); },
      },
      registry: { published: async (pkg, v) => {
        assert.equal(pkg, name); assert.equal(v, version);
        if (tag === sha && !published) { published = true; events.push("npm"); }
        return published;
      } },
      homebrew: {
        repo: tap, checked: async () => true, statuses: async () => [], state: async () => brew,
        propose: async () => { brew = { kind: "proposed", pr: 2, head: sha }; return brew; },
        verified: async () => ({ ok: true }),
        merge: async () => { brew = { kind: "current" }; events.push("homebrew"); },
      },
    };
    const outcome = await runRelease({ checkout: repo, stateDir: dir, branch, version }, adapters);
    if (!outcome.ok) throw new Error(outcome.message);
    assert.deepEqual(events, ["check", "complete", "deploy", "tag", "npm", "homebrew"]);
    return events;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
