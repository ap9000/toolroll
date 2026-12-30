import { crashLanding } from "../../test/landing-crash.js";
import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { landingOf } from "../local-landing.js";
import { createCompanionActions } from "./actions.js";
import { run as execRun } from "../exec.js";
import { getPasskeyChallenge } from "./store.js";
import { phoneFinishOf } from "./finish.js";
import { REPO, createSimulatedPasskey, buildAssertionPayload, dir, evidenceRoot, store, now, principal, actions, runtime, enrollKey, userHandle, accepted, mainHead } from "../../test/gate2-world.js";
import { useOwnEngine } from "../../test/own-engine.js";

// A landing that stopped partway is read, finished, put back or dismissed from the phone, each on its own terms.
describe("Recover a landing from the phone", () => {
  useOwnEngine();

  test.each(["land", "undo"])("a crashed ref-only %s stays reviewable on the phone while Git is busy and after another checkout moved it", async kind => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const task = "t-crashed-ref";
    await accepted(task, key);
    const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
    git("checkout", "-qb", "elsewhere");
    const review = async (into?: string) => actions.approvalChallenge(principal, { task, verb: "land", into }) as Promise<{
      challenge: string; binding: { planKey: string }; terms: { kind: string; recovery: Record<string, string> }
    }>;
    const confirm = async (ch: Awaited<ReturnType<typeof review>>, into?: string) => actions.taskLand(principal, {
      task, into, key: ch.binding.planKey, challenge: ch.challenge, idempotencyKey: randomUUID(), assertion: buildAssertionPayload(key, ch.challenge, userHandle()),
    });
    if (kind === "undo") await confirm(await review("main"), "main");
    await crashLanding(dir, task, now, "after ref", kind === "undo");
    const offer = () => phoneFinishOf(store, store.taskFamilyOf(task, null, true)!, "alex",
      { now, access: { principal: "operator", repos: [REPO] }, evidenceRoot, git: () => null });
    const lock = join(REPO, ".git", "HEAD.lock");
    writeFileSync(lock, "ref: refs/heads/elsewhere\n");
    await expect(review()).rejects.toThrow(/Git is busy/);
    expect(offer()).toEqual({ step: "recover", canAct: true });
    expect(readFileSync(lock, "utf8")).toBe("ref: refs/heads/elsewhere\n");
    rmSync(lock);
    git("commit", "-q", "--allow-empty", "-m", "Separate work");
    const other = git("rev-parse", "HEAD");
    const committed = mainHead();
    git("update-ref", "refs/heads/main", other, committed);
    const ch = await review();
    expect(offer()).toEqual({ step: "recover", canAct: true });
    expect(ch.terms).toMatchObject({ kind: "dismiss", recovery: { dismiss: ch.binding.planKey } });
    expect(Object.keys(ch.terms.recovery)).toEqual(["dismiss"]);
    if (kind === "undo") {
      git("update-ref", "refs/heads/main", committed, other);
      const exact = await review();
      expect(exact.terms.kind).toBe("complete");
      await expect(confirm(exact)).resolves.toMatchObject({ ok: true, mode: "undo" });
      expect(getPasskeyChallenge(store.handle, exact.challenge)?.consumedAt).not.toBeNull();
      expect(landingOf(store, task)?.undone).toBe(true);
      expect(mainHead()).toBe(committed);
    } else {
      await expect(confirm(ch)).resolves.toMatchObject({ ok: true, landed: false, mode: "dismiss" });
      expect(getPasskeyChallenge(store.handle, ch.challenge)?.consumedAt).not.toBeNull();
      expect(mainHead()).toBe(other);
    }
    expect(offer()?.step).not.toBe("recover");
  });

  test.each(["complete", "rollback", "dismiss"] as const)("the paired phone can %s only the interrupted landing it reviewed", async choice => {
    const key = createSimulatedPasskey();
    await enrollKey(key);
    const task = "t-interrupted";
    await accepted(task, key);
    const old = mainHead(), lock = join(REPO, ".git", "HEAD.lock");
    let locked = false;
    const interrupted = createCompanionActions({ runtime, workspaceLabel: () => "Studio Mac", git: async (file, args, opts) => {
      if (args.includes("read-tree")) locked = existsSync(lock);
      if (args.includes("read-tree") || args.some(arg => arg.startsWith("toolroll: rollback land"))) {
        throw Error("interrupted");
      }
      return execRun(file, args, opts);
    } });
    const review = async (plan?: string) => await actions.approvalChallenge(principal, { task, verb: "land", key: plan }) as {
      challenge: string; binding: { planKey: string }; terms: { kind: string; commit: string; onto: string; recovery: Record<typeof choice, string> }
    };
    const submit = (ch: Awaited<ReturnType<typeof review>>, plan = ch.binding.planKey, server = actions) =>
      server.taskLand(principal, { task, key: plan, challenge: ch.challenge, idempotencyKey: randomUUID(),
        assertion: buildAssertionPayload(key, ch.challenge, userHandle()) });
    const first = await review();
    await expect(submit(first, first.binding.planKey, interrupted)).rejects.toThrow();
    expect(locked).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(mainHead()).toBe(first.terms.commit);
    writeFileSync(lock, "toolroll-land 2147483647\n");
    expect(phoneFinishOf(store, store.taskFamilyOf(task, null, true)!, "alex",
      { now, access: { principal: "operator", repos: [REPO] }, evidenceRoot, git: () => null })).toEqual({ step: "recover", canAct: true });
    const again = await review();
    expect(existsSync(lock)).toBe(false);
    expect(again.terms).toMatchObject({ kind: "complete", commit: first.terms.commit, onto: old });
    const selected = await review(again.terms.recovery[choice]);
    expect(selected.terms.kind).toBe(choice);
    await expect(submit(selected, again.terms.recovery[choice === "dismiss" ? "complete" : "dismiss"])).rejects.toThrow();
    expect(getPasskeyChallenge(store.handle, selected.challenge)?.consumedAt).toBeNull();
    await expect(submit(selected)).resolves.toMatchObject({ ok: true, landed: choice === "complete", mode: choice });
    expect(getPasskeyChallenge(store.handle, selected.challenge)?.consumedAt).not.toBeNull();
    expect(mainHead()).toBe(choice === "rollback" ? old : first.terms.commit);
    expect(readFileSync(join(REPO, "src/auth.ts"), "utf8")).toBe(choice === "complete" ? "new\n" : "old\n");
    await expect(review(selected.binding.planKey)).rejects.toThrow();
    execFileSync("git", ["-C", REPO, "checkout", "-q", "-b", "after-recovery"]);
  });
});
