/**
 * Start commit resolution for new checkouts (fresh-start.ts) against real git:
 * remote ahead uses the trusted remote SHA directly without touching local main
 * or the primary checkout; local ahead, diverged, unreadable, redirected and
 * tampered-config cases fall back to local main with a clear reason.
 */
import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./exec.js";
import { REMOTE_MAIN_REF, startCommitFor, waitForStart } from "./fresh-start.js";
import { NO_RECORDED_REMOTE, REMOTE_MOVED, RemoteMains, forgetRecordedMains } from "./remote-main.js";
import { openStore, type Store } from "./store.js";
import type { Runner } from "./worktree.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const sh = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const TRUSTED = "https://trusted.example/shop.git";

let dir: string;
let store: Store;
beforeEach(() => {
  forgetRecordedMains();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-fresh-start-")));
  store = openStore(join(dir, "orders.db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const origin = join(dir, "origin.git");
  const repo = join(dir, "shop");
  const publisher = join(dir, "publisher");
  const scratch = join(dir, "evidence");
  sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "v1\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-qm", "v1"]);
  sh(repo, ["push", "-q", origin, "main"]);
  sh(dir, ["clone", "-q", origin, publisher]);
  store.upsertProject(repo, "shop", new Date(), { remoteUrl: TRUSTED });

  const runner: Runner = (file, args, options) =>
    run(
      file,
      args.includes(TRUSTED)
        ? args.map(arg => (arg === TRUSTED ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg))
        : args,
      options,
    );
  const remotes = (customRunner: Runner = runner) => new RemoteMains(store, customRunner, scratch, "");
  const pushToOrigin = (file: string, content: string, message: string): string => {
    writeFileSync(join(publisher, file), content);
    sh(publisher, ["add", file]);
    sh(publisher, ["commit", "-qm", message]);
    sh(publisher, ["push", "-q", "origin", "main"]);
    return sh(publisher, ["rev-parse", "HEAD"]);
  };
  const commitLocally = (file: string, content: string, message: string): string => {
    writeFileSync(join(repo, file), content);
    sh(repo, ["add", file]);
    sh(repo, ["commit", "-qm", message]);
    return sh(repo, ["rev-parse", "main"]);
  };
  const snapshot = () => ({
    main: sh(repo, ["rev-parse", "refs/heads/main"]),
    head: sh(repo, ["rev-parse", "HEAD"]),
    symref: sh(repo, ["symbolic-ref", "--short", "HEAD"]),
    status: sh(repo, ["status", "--porcelain"]),
    a: readFileSync(join(repo, "a.txt"), "utf8"),
  });
  return { origin, repo, publisher, scratch, runner, remotes, pushToOrigin, commitLocally, snapshot };
}

test("remote ahead returns the trusted remote SHA and never touches local main or a dirty primary checkout", async () => {
  const { repo, runner, remotes, pushToOrigin, snapshot } = fixture();
  const remoteSha = pushToOrigin("release.txt", "0.9.145\n", "release 0.9.145");
  // Leave the primary checkout dirty with both a tracked modification and an untracked file.
  writeFileSync(join(repo, "a.txt"), "dirty edit\n");
  writeFileSync(join(repo, "wip.txt"), "untracked\n");
  const before = snapshot();

  const rm = remotes();
  try {
    const start = await startCommitFor(rm, runner, repo, "main");
    expect(start).toEqual({ commit: remoteSha, from: "remote", why: null });
  } finally {
    await rm.close();
  }

  expect(snapshot()).toEqual(before);
  expect(sh(repo, ["rev-parse", "--verify", `${remoteSha}^{commit}`])).toBe(remoteSha);
  // No ref is written in the shared project repository.
  expect(sh(repo, ["for-each-ref", REMOTE_MAIN_REF])).toBe("");
});

test("remote equal to local main returns the trusted SHA with no skip reason", async () => {
  const { repo, runner, remotes, snapshot } = fixture();
  const before = snapshot();

  const rm = remotes();
  try {
    const start = await startCommitFor(rm, runner, repo, "main");
    expect(start).toEqual({ commit: before.main, from: "remote", why: null });
  } finally {
    await rm.close();
  }

  expect(snapshot()).toEqual(before);
});

test("local main ahead of remote stays on local main with a reason and leaves the checkout untouched", async () => {
  const { repo, runner, remotes, commitLocally, snapshot } = fixture();
  commitLocally("local.txt", "unpushed\n", "local work");
  const before = snapshot();

  const rm = remotes();
  try {
    const start = await startCommitFor(rm, runner, repo, "main");
    expect(start).toEqual({
      commit: "main",
      from: "local",
      why: "local main has commits the remote doesn't",
    });
  } finally {
    await rm.close();
  }

  expect(snapshot()).toEqual(before);
});

test("diverged local and remote main stays on local main with a reason and leaves the checkout untouched", async () => {
  const { repo, runner, remotes, pushToOrigin, commitLocally, snapshot } = fixture();
  pushToOrigin("remote.txt", "remote\n", "remote commit");
  commitLocally("local.txt", "local\n", "local commit");
  const before = snapshot();

  const rm = remotes();
  try {
    const start = await startCommitFor(rm, runner, repo, "main");
    expect(start).toEqual({
      commit: "main",
      from: "local",
      why: "local main and remote main have diverged",
    });
  } finally {
    await rm.close();
  }

  expect(snapshot()).toEqual(before);
});

test("unreadable remote, redirected remote and no recorded remote fall back to local main with their reasons", async () => {
  const { repo, runner, remotes, snapshot } = fixture();
  const before = snapshot();

  const offlineRunner: Runner = (file, args, options) =>
    args.includes("ls-remote")
      ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: could not connect", timedOut: false, notFound: false })
      : runner(file, args, options);
  const offline = remotes(offlineRunner);
  try {
    expect(await startCommitFor(offline, offlineRunner, repo, "main")).toEqual({
      commit: "main",
      from: "local",
      why: "Toolroll couldn't read the project's remote main",
    });
  } finally {
    await offline.close();
  }

  const movedRunner: Runner = (file, args, options) =>
    args.includes("ls-remote")
      ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: The requested URL returned error: 301", timedOut: false, notFound: false })
      : runner(file, args, options);
  const moved = remotes(movedRunner);
  try {
    expect(await startCommitFor(moved, movedRunner, repo, "main")).toEqual({
      commit: "main",
      from: "local",
      why: REMOTE_MOVED,
    });
  } finally {
    await moved.close();
  }

  store.upsertProject(repo, "shop", new Date(), { remoteUrl: null });
  const unrecorded = remotes();
  try {
    expect(await startCommitFor(unrecorded, runner, repo, "main")).toEqual({
      commit: "main",
      from: "local",
      why: NO_RECORDED_REMOTE,
    });
  } finally {
    await unrecorded.close();
  }

  expect(snapshot()).toEqual(before);
});

test("trust boundary: a tampered or symbolic refs/toolroll/remote-main is ignored, and tampered repo config fails closed to local fallback", async () => {
  const { repo, runner, remotes, pushToOrigin, commitLocally, snapshot } = fixture();
  const remoteSha = pushToOrigin("release.txt", "0.9.145\n", "release 0.9.145");
  // Simulate a build planting a decoy commit at refs/toolroll/remote-main inside the shared .git.
  sh(repo, ["checkout", "-qb", "decoy"]);
  writeFileSync(join(repo, "decoy.txt"), "decoy\n");
  sh(repo, ["add", "decoy.txt"]);
  sh(repo, ["commit", "-qm", "decoy"]);
  const decoySha = sh(repo, ["rev-parse", "HEAD"]);
  sh(repo, ["checkout", "-q", "main"]);
  sh(repo, ["branch", "-D", "decoy"]);
  sh(repo, ["update-ref", REMOTE_MAIN_REF, decoySha]);
  const before = snapshot();

  const rm = remotes();
  try {
    const start = await startCommitFor(rm, runner, repo, "main");
    expect(start).toEqual({ commit: remoteSha, from: "remote", why: null });
  } finally {
    await rm.close();
  }
  expect(snapshot()).toEqual(before);
  expect(sh(repo, ["rev-parse", REMOTE_MAIN_REF])).toBe(decoySha);

  // Finding #120 regression: a previous build makes refs/toolroll/remote-main a symbolic ref to refs/heads/main
  // while the primary checkout is dirty and remote main advances further (requiring an actual object fetch).
  // Fetching with a source-only refspec must never follow the symref or move main.
  const remoteSha2 = pushToOrigin("release2.txt", "0.9.146\n", "release 0.9.146");
  sh(repo, ["symbolic-ref", REMOTE_MAIN_REF, "refs/heads/main"]);
  writeFileSync(join(repo, "a.txt"), "dirty edit\n");
  writeFileSync(join(repo, "wip.txt"), "untracked\n");
  const beforeSymrefBehind = snapshot();
  const rmSymBehind = remotes();
  try {
    const start = await startCommitFor(rmSymBehind, runner, repo, "main");
    expect(start).toEqual({ commit: remoteSha2, from: "remote", why: null });
  } finally {
    await rmSymBehind.close();
  }
  expect(snapshot()).toEqual(beforeSymrefBehind);
  expect(sh(repo, ["symbolic-ref", REMOTE_MAIN_REF])).toBe("refs/heads/main");

  // Same symref attack when local main has diverged (still dirty) and remote advances again: main, working tree
  // and symref stay untouched, and startCommitFor falls back to the caller's fallback branch with the local-main reason.
  pushToOrigin("release3.txt", "0.9.147\n", "release 0.9.147");
  commitLocally("local-only.txt", "diverged\n", "local commit");
  const beforeSymrefDiverged = snapshot();
  const rmSymDiverged = remotes();
  try {
    const start = await startCommitFor(rmSymDiverged, runner, repo, "main", { fallback: "feature/wip" });
    expect(start).toEqual({
      commit: "feature/wip",
      from: "local",
      why: "local main and remote main have diverged",
    });
  } finally {
    await rmSymDiverged.close();
  }
  expect(snapshot()).toEqual(beforeSymrefDiverged);
  expect(sh(repo, ["symbolic-ref", REMOTE_MAIN_REF])).toBe("refs/heads/main");

  // Tamper the project's git config with an include: teardownGit must refuse and startCommitFor must fail closed.
  appendFileSync(join(repo, ".git", "config"), `[include]\n\tpath = ${join(dir, "extra.cfg")}\n`);
  const rm2 = remotes();
  try {
    const start = await startCommitFor(rm2, runner, repo, "main");
    expect(start).toEqual({
      commit: "main",
      from: "local",
      why: "the remote's commit couldn't be brought in",
    });
  } finally {
    await rm2.close();
  }
});

test("work waits for a slow first read, at most three minutes, then starts from the local copy", async () => {
  const f = fixture();
  const never = new Promise<never>(() => {});
  const slow = await startCommitFor({ read: () => never } as unknown as RemoteMains, f.runner, f.repo, "main", { waitMs: 1 });
  expect(slow).toMatchObject({ from: "local", commit: "main", slow: true });

  store.createTask({ id: "late", title: "late" }, new Date());
  const ref = store.refFor("built-in", "late").id, at = (seconds: number) => new Date(Date.parse("2026-12-16T21:00:00Z") + seconds * 1000);
  expect(waitForStart(store, ref, slow, at(0))).toBe(true);
  expect(store.activeHolds(ref, at(1))).toMatchObject([{ reason: "Getting the project's latest code.", until: at(30).toISOString() }]);
  // The code arrived: it starts, and nothing is left holding it.
  expect(waitForStart(store, ref, { commit: "a".repeat(40), from: "remote", why: null }, at(31))).toBe(false);
  expect(store.activeHolds(ref, at(32))).toEqual([]);

  const waits = Array.from({ length: 7 }, (_, n) => waitForStart(store, ref, slow, at(100 + n * 31)));
  expect(waits).toEqual([true, true, true, true, true, true, false]);
  expect(store.activeHolds(ref, at(100 + 6 * 31))).toEqual([]);
  // Any other trouble (offline, moved) starts from the local copy at once, as before.
  expect(waitForStart(store, ref, { commit: "main", from: "local", why: "offline" }, at(900))).toBe(false);
  // Ticks a minute apart still stop at three minutes from the first wait, never later.
  const sparse = Array.from({ length: 4 }, (_, n) => waitForStart(store, ref, slow, at(1000 + n * 61)));
  expect(sparse).toEqual([true, true, true, false]);
  expect(store.activeHolds(ref, at(1000 + 3 * 61 + 1))).toEqual([]);
  // A wait that starts near the end stops at three minutes from the first, not 30 seconds later.
  expect(waitForStart(store, ref, slow, at(2000))).toBe(true);
  expect(waitForStart(store, ref, slow, at(2170))).toBe(true);
  expect(store.activeHolds(ref, at(2171)).map(one => one.until)).toContain(at(2180).toISOString());
});
