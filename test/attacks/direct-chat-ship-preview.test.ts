/**
 * A Direct Chat Ship commits what its preview showed, and nothing else. The preview's digest once hashed a new
 * folder's collapsed status entry (and a `?` when hashing the folder failed), so a file changed inside a new folder
 * after the preview left the digest as it was and was then shipped. Now each new file is listed and hashed on its own,
 * a change anywhere refuses the Ship, and the snapshot stages exactly the previewed paths.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { attackChatWorld } from "../direct-chat-attack-world.js";
import { NO_OS_FENCE } from "../inside-fence.js";
import { executeDirectChatShip, previewDirectChatShip } from "../../src/agent-thread/ship.js";
import { declareNewInstallSolo } from "../../src/install-mode.js";
import { addApprover } from "../../src/scope.js";
import type { Store } from "../../src/store.js";

const GIT_ENV = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const T0 = new Date("2026-10-27T12:00:00.000Z");
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function chatWith(): Promise<{ store: Store; stateRoot: string; threadId: string; clone: string; repo: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dc-ship-")));
  dirs.push(root);
  const w = attackChatWorld(root);
  stores.push(w.store);
  if (!addApprover(w.store, "alex", T0).ok) throw Error("approver");
  declareNewInstallSolo(w.store, "alex", T0);
  for (const phase of ["build", "plan", "review"] as const) w.store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  const made = await w.start("claude", "3", {});
  if (!made.ok) throw Error(made.error);
  expect((await w.settle(made.thread.id, made.turn.id)).status).toBe("completed");
  w.host.close(); await w.host.drainPendingCleanups();
  return { store: w.store, stateRoot: w.stateRoot, threadId: made.thread.id, clone: made.thread.clonePath, repo: w.repo };
}

const headOf = (clone: string) => execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { env: GIT_ENV, encoding: "utf8" }).trim();

test.skipIf(NO_OS_FENCE)("a file changed inside a new folder after the preview: the Ship is refused as changed and nothing is committed", async () => {
  const chat = await chatWith();
  mkdirSync(join(chat.clone, "lib", "deep"), { recursive: true });
  writeFileSync(join(chat.clone, "lib", "deep", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(chat.clone, "lib", "b.ts"), "export const b = 1;\n");
  const preview = previewDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId });
  if (!preview.ok) throw Error(preview.error);
  // Each new file on its own, never the folder.
  expect(preview.preview.changedFiles).toEqual(["lib/b.ts", "lib/deep/a.ts"]);
  const before = headOf(chat.clone);
  writeFileSync(join(chat.clone, "lib", "deep", "a.ts"), "export const a = 2; // not what was previewed\n");
  const shipped = executeDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId, mode: "keep-branch", termsDigest: preview.preview.termsDigest });
  expect(shipped).toMatchObject({ ok: false, status: 409, code: "terms_changed" });
  expect(headOf(chat.clone)).toBe(before);
  // A new file inside the folder changes it too.
  const again = previewDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId });
  if (!again.ok) throw Error(again.error);
  writeFileSync(join(chat.clone, "lib", "deep", "c.ts"), "export const c = 1;\n");
  expect(executeDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId, mode: "keep-branch", termsDigest: again.preview.termsDigest }))
    .toMatchObject({ ok: false, code: "terms_changed" });
  expect(headOf(chat.clone)).toBe(before);
});

test.skipIf(NO_OS_FENCE)("a new file made executable after the preview: the Ship is refused as changed and nothing is committed", async () => {
  const chat = await chatWith();
  mkdirSync(join(chat.clone, "scripts"), { recursive: true });
  writeFileSync(join(chat.clone, "scripts", "run.sh"), "echo hi\n", { mode: 0o644 });
  const preview = previewDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId });
  if (!preview.ok) throw Error(preview.error);
  const before = headOf(chat.clone);
  chmodSync(join(chat.clone, "scripts", "run.sh"), 0o755);
  expect(executeDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId, mode: "keep-branch", termsDigest: preview.preview.termsDigest }))
    .toMatchObject({ ok: false, status: 409, code: "terms_changed" });
  expect(headOf(chat.clone)).toBe(before);
});

test.skipIf(NO_OS_FENCE)("the control: an unchanged preview ships exactly the previewed files", async () => {
  const chat = await chatWith();
  mkdirSync(join(chat.clone, "lib"), { recursive: true });
  writeFileSync(join(chat.clone, "lib", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(chat.clone, "README.md"), "# App\nMore\n");
  const preview = previewDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId });
  if (!preview.ok) throw Error(preview.error);
  const shipped = executeDirectChatShip(chat.store, { stateRoot: chat.stateRoot, owner: "alex", threadId: chat.threadId, mode: "keep-branch", termsDigest: preview.preview.termsDigest });
  if (!shipped.ok) throw Error(shipped.error);
  const files = execFileSync("git", ["-C", chat.clone, "diff", "--name-only", `${shipped.ship.baseSha}`, shipped.ship.candidateSha], { env: GIT_ENV, encoding: "utf8" }).trim().split("\n").sort();
  expect(files).toEqual(["README.md", "lib/a.ts"]);
  expect(execFileSync("git", ["-C", chat.clone, "show", `${shipped.ship.candidateSha}:lib/a.ts`], { env: GIT_ENV, encoding: "utf8" })).toBe("export const a = 1;\n");
});
