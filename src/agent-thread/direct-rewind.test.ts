import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { openStore } from "../store.js";
import { FakeCustody, commitRepoFiles, GIT_TEST_ENV as GIT_ENV, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost } from "./direct-host.js";

const gitOut = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();

describe("Direct Chat rewind and fork", () => {
  const dirs: string[] = [];
  afterEach(() => cleanTempDirs(dirs));

  /** A chat with three settled turns; turn N writes `turn-N.txt` and edits notes.txt in the clone. */
  async function threeTurns() {
    const root = mkTempDir(dirs, "dc-rewind-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), custody = new FakeCustody();
    let pid = 500; const spawned: Array<{ args: string[] }> = []; let edits: (cwd: string, n: number) => void = () => {};
    let turns = 0;
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true, stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        spawned.push({ args: i.args }); turns += 1; edits(i.cwd, turns);
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}\n${JSON.stringify({ type: "result", subtype: "success", result: `Answer ${turns}` })}\n`, { mode: 0o600 });
        const p = fakePid(pid++); custody.add(p, p, "s"); custody.kill(p);
        return { pid: p, pgid: p, startIdentity: "s" };
      },
    });
    edits = (cwd, n) => { writeFileSync(join(cwd, `turn-${n}.txt`), `from turn ${n}\n`); writeFileSync(join(cwd, "notes.txt"), `notes after ${n}\n`); };
    const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo, provider: "claude", prompt: "First question" });
    if (!started.ok) throw new Error(started.error);
    host.reconcileRunningTurns();
    for (const [k, prompt] of [["2", "Second question"], ["3", "Third question"]] as const) {
      const r = await host.sendMessage({ owner: "alex", threadId: started.thread.id, requestId: k.repeat(32), prompt });
      if (!r.ok) throw new Error(r.error);
      host.reconcileRunningTurns();
    }
    const detail = host.getThread("alex", started.thread.id)!;
    expect(detail.turns.map(t => t.status)).toEqual(["completed", "completed", "completed"]);
    return { host, store, detail, spawned, threadId: started.thread.id };
  }

  test("a move restores exact commits, staged and new files, keeps history read-only here and starts once there", async () => {
    const { host, store, detail, spawned, threadId } = await threeTurns();
    try {
      const clone = detail.thread.clonePath;
      const commit = commitRepoFiles(clone, { "code.txt": "version one\n" });
      writeFileSync(join(clone, "code.txt"), "staged\n");
      gitOut(clone, "add", "code.txt");
      writeFileSync(join(clone, "code.txt"), "unstaged\n");
      writeFileSync(join(clone, ".env"), "PRIVATE=value\n");
      expect(() => host.previewMove("alex", threadId, "studio")).toThrow(/protected/);
      rmSync(join(clone, ".env"));
      const first = host.previewMove("alex", threadId, "studio");
      writeFileSync(join(clone, "untracked.txt"), "also move me\n");
      expect(() => host.sealMove("alex", threadId, "studio", first.digest, () => {})).toThrow(/changed/);
      const preview = host.previewMove("alex", threadId, "studio");
      expect(() => host.sealMove("alex", threadId, "studio", preview.digest, () => { throw Error("revoked"); })).toThrow("revoked");
      expect(host.getThreadRecord("alex", threadId)?.isLegacy).toBe(false);
      const data = host.sealMove("alex", threadId, "studio", preview.digest, () => {});
      host.inspectThreadDiff("alex", threadId);
      expect(host.previewMove("alex", threadId, "studio").data).toBe(data);
      expect(() => host.previewMove("alex", threadId, "elsewhere")).toThrow();
      expect((await host.sendMessage({ owner: "alex", threadId, requestId: "a".repeat(32), prompt: "Again" })).ok).toBe(false);
      const receive = () => host.receiveMove({ owner: "alex", accountGeneration: 1, repo: detail.thread.repo, device: "dev_phone",
        destination: "studio", data, stillAllowed: () => true });
      const result = await receive();
      if (!result.ok) throw Error(result.error);
      host.reconcileRunningTurns();
      const here = result.thread.clonePath;
      expect(gitOut(here, "rev-parse", "HEAD")).toBe(commit);
      expect(gitOut(here, "show", ":code.txt")).toBe("staged");
      expect(readFileSync(join(here, "code.txt"), "utf8")).toBe("unstaged\n");
      expect(readFileSync(join(here, "untracked.txt"), "utf8")).toBe("also move me\n");
      expect(host.getThread("alex", result.thread.id)?.turns.slice(0, 3).map(t => t.userPrompt)).toEqual(detail.turns.map(t => t.userPrompt));
      expect(spawned.at(-1)?.args.join(" ")).toContain("First question");
      expect(await receive()).toMatchObject({ ok: true, created: false, thread: { id: result.thread.id } });
      expect(spawned).toHaveLength(4);
    } finally { host.close(); store.close(); }
  });

  test("rewind conversation removes later turns and the next reply replays what remains", async () => {
    const { host, store, detail, spawned, threadId } = await threeTurns();
    try {
      expect(detail.thread.providerSessionId).toBe("sess-1");
      const res = host.rewindThread({ owner: "alex", threadId, turnId: detail.turns[0]!.id, mode: "conversation" });
      expect(res).toMatchObject({ ok: true, removedTurns: 2, restoredFiles: false });
      const after = host.getThread("alex", threadId)!;
      expect(after.turns.map(t => t.userPrompt)).toEqual(["First question"]);
      expect(after.thread.providerSessionId).toBeNull();
      // The removed turns' kept snapshots are pruned; the kept turn's stays.
      const refs = gitOut(detail.thread.clonePath, "for-each-ref", "--format=%(refname)", "refs/toolroll/turns/");
      expect(refs).toContain(`refs/toolroll/turns/${detail.turns[0]!.id}/after`);
      expect(refs).not.toContain(detail.turns[1]!.id); expect(refs).not.toContain(detail.turns[2]!.id);
      expect(existsSync(join(detail.thread.clonePath, "turn-3.txt"))).toBe(true);
      const next = await host.sendMessage({ owner: "alex", threadId, requestId: "4".repeat(32), prompt: "Again" });
      expect(next.ok).toBe(true);
      const args = spawned.at(-1)!.args.join("\n");
      expect(args).toContain("First question"); expect(args).not.toContain("Third question"); expect(args).not.toContain("sess-1");
      expect(host.getThread("alex", threadId)!.turns.map(t => t.seq)).toEqual([1, 2]);
    } finally { host.close(); store.close(); }
  });

  test("rewind files restores that turn's snapshot and keeps the conversation", async () => {
    const { host, store, detail, threadId } = await threeTurns();
    try {
      const clone = detail.thread.clonePath;
      writeFileSync(join(clone, "stray.txt"), "later\n");
      const res = host.rewindThread({ owner: "alex", threadId, turnId: detail.turns[1]!.id, mode: "files" });
      expect(res).toMatchObject({ ok: true, removedTurns: 0, restoredFiles: true });
      expect(existsSync(join(clone, "turn-2.txt"))).toBe(true); expect(existsSync(join(clone, "turn-3.txt"))).toBe(false); expect(existsSync(join(clone, "stray.txt"))).toBe(false);
      expect(readFileSync(join(clone, "notes.txt"), "utf8")).toBe("notes after 2\n");
      expect(gitOut(clone, "branch", "--show-current")).toBe(detail.thread.branch); expect(existsSync(join(clone, ".git"))).toBe(true);
      const after = host.getThread("alex", threadId)!;
      expect(after.turns).toHaveLength(3);
      // Files-only keeps the conversation, so the provider session stays: the next reply continues it.
      expect(after.thread.providerSessionId).toBe("sess-1");
      // Later turns are still in the conversation, so their snapshots stay.
      const refs = gitOut(clone, "for-each-ref", "--format=%(refname)", "refs/toolroll/turns/");
      for (const t of detail.turns) expect(refs).toContain(`refs/toolroll/turns/${t.id}/after`);
    } finally { host.close(); store.close(); }
  });

  test("rewind both restores files and conversation; refusals: running turn, foreign turn, missing snapshot, bad mode", async () => {
    const { host, store, detail, threadId } = await threeTurns();
    try {
      const both = host.rewindThread({ owner: "alex", threadId, turnId: detail.turns[0]!.id, mode: "both" });
      expect(both).toMatchObject({ ok: true, removedTurns: 2, restoredFiles: true });
      expect(existsSync(join(detail.thread.clonePath, "turn-1.txt"))).toBe(true); expect(existsSync(join(detail.thread.clonePath, "turn-2.txt"))).toBe(false);
      expect(host.getThread("alex", threadId)!.turns).toHaveLength(1);
      expect(host.rewindThread({ owner: "alex", threadId, turnId: "e".repeat(32), mode: "both" })).toMatchObject({ ok: false, status: 409 });
      expect(host.rewindThread({ owner: "alex", threadId, turnId: detail.turns[0]!.id, mode: "all" })).toMatchObject({ ok: false, status: 400 });
      expect(host.rewindThread({ owner: "bob", threadId, turnId: detail.turns[0]!.id, mode: "both" })).toMatchObject({ ok: false, status: 404 });
      // A turn with no kept snapshot (made before snapshots existed) refuses file rewinds, and changes nothing.
      const again = await host.sendMessage({ owner: "alex", threadId, requestId: "5".repeat(32), prompt: "Fourth" });
      if (!again.ok) throw new Error(again.error);
      host.reconcileRunningTurns();
      const t2 = await host.sendMessage({ owner: "alex", threadId, requestId: "6".repeat(32), prompt: "Fifth" });
      if (!t2.ok) throw new Error(t2.error);
      host.reconcileRunningTurns();
      const turns = host.getThread("alex", threadId)!.turns;
      gitOut(detail.thread.clonePath, "update-ref", "-d", `refs/toolroll/turns/${turns[1]!.id}/after`);
      expect(host.rewindThread({ owner: "alex", threadId, turnId: turns[1]!.id, mode: "files" })).toMatchObject({ ok: false, status: 409 });
      expect(host.rewindThread({ owner: "alex", threadId, turnId: turns[1]!.id, mode: "both" })).toMatchObject({ ok: false, status: 409 });
      expect(host.getThread("alex", threadId)!.turns).toHaveLength(3);
      expect(await host.forkThread({ owner: "alex", threadId, turnId: turns[1]!.id })).toMatchObject({ ok: false, status: 409 });
      // Running turn: refused.
      store.handle.prepare("UPDATE direct_chat_turn SET status = 'running' WHERE id = ?").run(turns[2]!.id);
      expect(host.rewindThread({ owner: "alex", threadId, turnId: turns[0]!.id, mode: "conversation" })).toMatchObject({ ok: false, status: 409 });
      expect(await host.forkThread({ owner: "alex", threadId, turnId: turns[0]!.id })).toMatchObject({ ok: false, status: 409 });
    } finally { host.close(); store.close(); }
  });

  test("fork from an earlier turn makes a new chat with the turns through it and that turn's files; the original is untouched", async () => {
    const { host, store, detail, spawned, threadId } = await threeTurns();
    try {
      const res = await host.forkThread({ owner: "alex", threadId, turnId: detail.turns[1]!.id });
      if (!res.ok) throw new Error(res.error);
      expect(res.thread.id).not.toBe(threadId);
      expect(res.thread).toMatchObject({ owner: "alex", repo: detail.thread.repo, provider: detail.thread.provider, modelId: detail.thread.modelId, providerSessionId: null });
      const fork = host.getThread("alex", res.thread.id)!;
      expect(fork.turns.map(t => t.userPrompt)).toEqual(["First question", "Second question"]);
      expect(fork.turns.map(t => t.assistantText)).toEqual(detail.turns.slice(0, 2).map(t => t.assistantText));
      // The fork keeps each copied turn's steps (its timeline comes from the turn's log) and its saved diff.
      expect(detail.turns[0]!.timeline).toBeDefined();
      expect(fork.turns.map(t => t.timeline)).toEqual(detail.turns.slice(0, 2).map(t => t.timeline));
      expect(fork.turns.every(t => existsSync(t.logPath))).toBe(true);
      expect(existsSync(join(res.thread.clonePath, "turn-2.txt"))).toBe(true); expect(existsSync(join(res.thread.clonePath, "turn-3.txt"))).toBe(false);
      expect(readFileSync(join(res.thread.clonePath, "notes.txt"), "utf8")).toBe("notes after 2\n");
      expect(gitOut(res.thread.clonePath, "branch", "--show-current")).toBe(res.thread.branch);
      const orig = host.getThread("alex", threadId)!;
      expect(orig.turns).toHaveLength(3); expect(orig.thread.providerSessionId).toBe("sess-1"); expect(existsSync(join(detail.thread.clonePath, "turn-3.txt"))).toBe(true);
      const next = await host.sendMessage({ owner: "alex", threadId: res.thread.id, requestId: "7".repeat(32), prompt: "Fork reply" });
      expect(next.ok).toBe(true);
      const args = spawned.at(-1)!.args.join("\n");
      expect(args).toContain("Second question"); expect(args).not.toContain("Third question"); expect(args).not.toContain("sess-1");
      // The fork carries its turns' snapshots: it can be rewound to its first turn.
      host.reconcileRunningTurns();
      expect(host.rewindThread({ owner: "alex", threadId: res.thread.id, turnId: fork.turns[0]!.id, mode: "both" })).toMatchObject({ ok: true, removedTurns: 2 });
      expect(existsSync(join(res.thread.clonePath, "turn-2.txt"))).toBe(false);
      rmSync(res.thread.clonePath, { recursive: true, force: true });
    } finally { host.close(); store.close(); }
  });
});
