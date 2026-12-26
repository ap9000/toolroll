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
  test("a long title is cut the same way", () => {
    const store = world();
    chat(store, "alex", "a ".repeat(3000) + "narwhal", []);
    const [hit] = searchDirectChats(store, { owner: "alex", words: ["narwhal"], reachable: all });
    expect(hit).toMatchObject({ matched: "title" });
    expect(hit!.snippet).toContain("narwhal");
    expect(hit!.snippet.length).toBeLessThanOrEqual(162);
  });

  test("a reply names files as the chat shows them, not by the chat's own folder", () => {
    const store = world();
    chat(store, "alex", "Pay", [["Where?", "The walrus check is in /tmp/clone/src/pay.ts now."]]);
    const [hit] = searchDirectChats(store, { owner: "alex", words: ["walrus"], reachable: all });
    expect(hit!.snippet).toBe("The walrus check is in src/pay.ts now.");
  });

  test("a new password or changed access keeps a person's chats findable", () => {
    const store = world();
    const mine = chat(store, "alex", "Mine", [["quokka", ""]]);
    for (let i = 0; i < 2; i += 1) store.saveApprover("alex", `hash-${i}`, NOW);
    expect(store.accountOf("alex")!.generation).toBe(2);
    expect(searchDirectChats(store, { owner: "alex", words: ["quokka"], reachable: all }).map(hit => hit.threadId)).toEqual([mine]);
  });

  test("treats %, _ and \\ in the words as plain characters, not LIKE wildcards", () => {
    const store = world();
    const pct = chat(store, "alex", "Disk", [["disk is 100% full", ""]]);
    chat(store, "alex", "Other", [["disk is 100x full", ""]]);
    expect(searchDirectChats(store, { owner: "alex", words: ["100%"], reachable: all }).map(hit => hit.threadId)).toEqual([pct]);
    const under = chat(store, "alex", "Snake", [["call snake_case now", ""]]);
    chat(store, "alex", "Plain", [["call snakexcase now", ""]]);
    expect(searchDirectChats(store, { owner: "alex", words: ["snake_case"], reachable: all }).map(hit => hit.threadId)).toEqual([under]);
    const slash = chat(store, "alex", "Path", [["open c:\\temp", ""]]);
    expect(searchDirectChats(store, { owner: "alex", words: ["c:\\temp"], reachable: all }).map(hit => hit.threadId)).toEqual([slash]);
  });

  test("matches words spread over different turns or fields only when one text holds them all", () => {
    const store = world();
    const split = chat(store, "alex", "Split", [["alpha only", "beta only"]]);
    const both = chat(store, "alex", "Both", [["alpha and beta", ""]]);
    expect(searchDirectChats(store, { owner: "alex", words: ["alpha", "beta"], reachable: all }).map(hit => hit.threadId)).toEqual([both]);
    expect(split).not.toBe(both);
  });

  test("still matches a non-ASCII word whatever its case", () => {
    const store = world();
    const id = chat(store, "alex", "Cafe", [["Visit the CAF\u00c9 today", ""]]);
    expect(searchDirectChats(store, { owner: "alex", words: ["caf\u00e9"], reachable: all }).map(hit => hit.threadId)).toEqual([id]);
  });

  test("shows at most three hits from one chat, so a noisy chat doesn't crowd out the others", () => {
    const store = world();
    const quiet = chat(store, "alex", "Quiet", [["otter one", ""]]);
    const noisy = chat(store, "alex", "Noisy", [["otter a", "otter b"], ["otter c", "otter d"], ["otter e", "otter f"]]);
    const hits = searchDirectChats(store, { owner: "alex", words: ["otter"], reachable: all });
    expect(hits.filter(hit => hit.threadId === noisy)).toHaveLength(3);
    expect(hits.some(hit => hit.threadId === quiet)).toBe(true);
    // Newest chat first: noisy was made last.
    expect(hits[0]!.threadId).toBe(noisy);
  });
});
