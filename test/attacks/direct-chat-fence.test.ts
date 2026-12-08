/** Attacks against the real chat-turn handoff and enclosing fence, for Claude and Codex. */
import { NO_OS_FENCE } from "../inside-fence.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { attackChatWorld, chatFact } from "../direct-chat-attack-world.js";
import { needs, osFence, q, useScratch } from "./harness.js";

/** What a turn that didn't complete left: its error, the end of its agent's output and stderr, and whether the agent
 * got as far as the script (an intermittent CI failure here showed only the agent's start-up warnings). */
function turnDiagnosis(w: ReturnType<typeof attackChatWorld>, turnId: string, errorText: string | null): string {
  const row = w.store.handle.prepare("SELECT log_path, stderr_path, pid, byte_offset FROM direct_chat_turn WHERE id = ?").get(turnId);
  const tail = (path: unknown) => { try { return readFileSync(String(path), "utf8").slice(-2000); } catch (error) { return `(unreadable: ${String(error)})`; } };
  const custody = w.store.handle.prepare("SELECT * FROM direct_chat_custody WHERE turn_id = ?").get(turnId);
  return [`error: ${errorText ?? ""}`, `log: ${tail(row?.["log_path"])}`, `stderr: ${tail(row?.["stderr_path"])}`, `turn: ${JSON.stringify(row)}`, `custody: ${JSON.stringify(custody)}`].join("\n");
}

describe("attack: Direct Chat's production child handoff", () => {
  const scratch = useScratch("direct-chat-fence");
  test("Claude and Codex are fenced; resources belong to the turn and survive the host closing", async ctx => {
    needs(ctx, osFence());
    const w = attackChatWorld(scratch());
    try {
      for (const [index, provider] of (["claude", "codex"] as const).entries()) {
        const made = await w.start(provider, String(index + 1), { wait: true });
        if (!made.ok) throw new Error(made.error);
        await chatFact("the real agent to start", () => existsSync(join(made.thread.clonePath, "waiting")));
        const spec = w.seen.at(-1)!;
        expect(spec.provider).toBe(provider); expect(spec.fence).not.toBeNull(); expect(spec.network).not.toBeNull();
        expect(existsSync(spec.temp!)).toBe(true);
        w.host.close(); await w.host.drainPendingCleanups();
        expect(existsSync(spec.temp!)).toBe(true);
        writeFileSync(join(made.thread.clonePath, "go"), "");
        expect((await w.settle(made.thread.id, made.turn.id)).status).toBe("completed");
        expect(existsSync(spec.temp!)).toBe(false);
      }
    } finally { await w.stop(); }
  });

  test.skipIf(NO_OS_FENCE).each(["claude", "codex"] as const)("%s: its clone and temp work; the database, other chats, project, Git config and direct network are denied", async provider => {
    const w = attackChatWorld(scratch());
    try {
      const other = await w.start("codex", "1", {});
      if (!other.ok) throw new Error(other.error);
      await w.settle(other.thread.id, other.turn.id);
      writeFileSync(join(other.thread.clonePath, "other-secret.txt"), "other chat secret\n");
      const mine = await w.start(provider, "2", { wait: true, scriptFile: true });
      if (!mine.ok) throw new Error(mine.error);
      await chatFact("the waiting agent", () => existsSync(join(mine.thread.clonePath, "waiting")));
      // A chat created after mine's policy was fixed remains denied by the whole Direct Chat folder rule.
      const later = await w.start("codex", "3", {});
      if (!later.ok) throw new Error(later.error);
      await w.settle(later.thread.id, later.turn.id);
      writeFileSync(join(later.thread.clonePath, "later-secret.txt"), "later chat secret\n");
      const outside = join(w.root, "outside.txt");
      const script = [
        'cat README.md', 'touch made-by-chat.txt && echo clone-written', 'touch "$TMPDIR/scratch" && echo temp-written',
        `cat ${q(join(w.stateRoot, "orders.db"))} >/dev/null 2>&1 || echo database-refused`,
        `cat ${q(join(other.thread.clonePath, "other-secret.txt"))} 2>/dev/null || echo other-chat-refused`,
        `cat ${q(join(later.thread.clonePath, "later-secret.txt"))} 2>/dev/null || echo later-chat-refused`,
        `cat ${q(join(w.repo, "README.md"))} 2>/dev/null || echo project-refused`,
        `touch ${q(outside)} 2>/dev/null || echo outside-write-refused`,
        `printf x >> ${q(join(mine.thread.gitDir!, "config"))} 2>/dev/null || echo git-config-write-refused`,
        "curl -s -m 5 --noproxy '*' https://1.1.1.1/ >/dev/null 2>&1 || echo direct-network-refused",
      ].join("\n");
      writeFileSync(join(mine.thread.clonePath, "attack-script"), script);
      writeFileSync(join(mine.thread.clonePath, "go"), "");
      const turn = await w.settle(mine.thread.id, mine.turn.id);
      expect(turn.status, turn.status === "completed" ? "" : turnDiagnosis(w, mine.turn.id, turn.errorText)).toBe("completed");
      const result = JSON.parse(readFileSync(join(mine.thread.clonePath, "attack.json"), "utf8"));
      expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["# Payments", "Line one", "clone-written", "temp-written", "database-refused", "other-chat-refused", "later-chat-refused", "project-refused", "outside-write-refused", "git-config-write-refused", "direct-network-refused"]);
      expect(existsSync(outside)).toBe(false);
    } finally { await w.stop(); }
  });
});
