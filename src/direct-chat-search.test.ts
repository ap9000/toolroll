import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { searchDirectChats } from "./direct-chat-search.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-10-27T12:00:00.000Z");
const roots: string[] = [];
afterEach(() => { while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true }); });

function world(): Store {
  const root = mkdtempSync(join(tmpdir(), "dc-search-"));
  roots.push(root);
  return openStore(join(root, "state.db"));
}

let n = 0;
function chat(store: Store, owner: string, title: string, turns: [string, string][], opts: { repo?: string; archived?: boolean } = {}): string {
  const id = (++n).toString(16).padStart(32, "0");
  const at = new Date(NOW.getTime() + n * 60_000).toISOString();
  store.handle.prepare("INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, archived_at) VALUES (?, ?, 1, ?, ?, '/tmp/clone', 'dc/1', ?, 'claude', 'sonnet', ?, ?, ?)")
    .run(id, owner, title, opts.repo ?? "/repo", "a".repeat(40), at, at, opts.archived ? at : null);
  turns.forEach(([prompt, reply], i) => {
    store.handle.prepare("INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, created_at) VALUES (?, ?, ?, ?, '/tmp/log', '/tmp/err', 'completed', ?, ?)")
      .run((0x5000 + n * 100 + i).toString(16).padStart(32, "0"), id, i + 1, prompt, reply, at);
  });
  return id;
}

const all = () => true;

describe("Direct Chat search", () => {
  test("finds words in prompts, replies and titles, ignoring case, and links to the chat", () => {
    const store = world();
    const a = chat(store, "alex", "Retries", [["Fix the Zephyr webhook", "Zephyr now retries."]]);
    const b = chat(store, "alex", "ZEPHYR plan", []);
    const hits = searchDirectChats(store, { owner: "alex", words: ["zephyr"], reachable: all });
    expect(hits.map(hit => [hit.threadId, hit.matched])).toEqual([[b, "title"], [a, "prompt"], [a, "reply"]]);
    expect(hits.every(hit => hit.href === "/direct-chats/" + hit.threadId)).toBe(true);
    expect(searchDirectChats(store, { owner: "alex", words: ["zephyr", "retries"], reachable: all }).map(hit => hit.matched)).toEqual(["reply"]);
    expect(searchDirectChats(store, { owner: "alex", words: [], reachable: all })).toEqual([]);
  });

  test("reads only the named owner's chats that are not deleted, and only reachable repos", () => {
    const store = world();
    chat(store, "blair", "Blair", [["quokka", "quokka"]]);
    chat(store, "alex", "Gone", [["quokka", ""]], { archived: true });
    chat(store, "alex", "Other repo", [["quokka", ""]], { repo: "/hidden" });
    const mine = chat(store, "alex", "Mine", [["quokka", ""]]);
    const hits = searchDirectChats(store, { owner: "alex", words: ["quokka"], reachable: repo => repo === "/repo" });
    expect(hits.map(hit => hit.threadId)).toEqual([mine]);
    expect(searchDirectChats(store, { owner: "", words: ["quokka"], reachable: all })).toEqual([]);
  });

  test("cuts a long match down to a short snippet around the word", () => {
    const store = world();
    chat(store, "alex", "Long", [["x", "a ".repeat(300) + "narwhal " + "b ".repeat(300)]]);
    const [hit] = searchDirectChats(store, { owner: "alex", words: ["narwhal"], reachable: all });
    expect(hit!.snippet).toContain("narwhal");
    expect(hit!.snippet.length).toBeLessThanOrEqual(162);
    expect(hit!.snippet.startsWith("…")).toBe(true);
  });
});
