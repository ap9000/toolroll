import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintCoordinator } from "../src/coordinator.js";
import { MODERN, serveMcp } from "../src/mcp.js";
import { addApprover } from "../src/scope.js";
import { openStore, recordDirectChatTools, type Store } from "../src/store.js";

type Body = Record<string, unknown>;
export type Reply = { body?: Body; refused?: string; error?: { code: number; message: string } };
type ChatTurn = { prompt?: string; reply?: string; status?: string; error?: string };

/** A solo install with a coordinator credential for `/work/shop`, its Direct Chats, and the real local MCP server. */
export function threadWorld(options: { repos?: string[]; enrolled?: () => readonly string[] | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "so-threads-")), file = join(dir, "state.db"), store = openStore(file);
  const at = { now: new Date("2026-12-20T09:00:00.000Z") }, opened: Store[] = [store];
  if (!addApprover(store, "alex", at.now).ok) throw new Error("alex");
  const minted = mintCoordinator(store, { name: "helper", repos: options.repos ?? ["/work/shop"], by: "alex", now: new Date() });
  if (!minted.ok) throw new Error(minted.reason);
  const enrolled = options.enrolled ?? (() => ["/work/shop", "/work/private"]);
  let made = 0;
  const stamp = () => new Date(at.now.getTime() + made * 1000).toISOString();

  function addTurn(thread: string, turn: ChatTurn, seq: number): string {
    const id = (0xa000 + ++made).toString(16).padStart(32, "0");
    store.handle.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, assistant_text, error_text, created_at, finished_at)
      VALUES (?, ?, ?, ?, '/tmp/log', '/tmp/err', ?, ?, ?, ?, ?)`)
      .run(id, thread, seq, turn.prompt ?? "", turn.status ?? "completed", turn.reply ?? "", turn.error ?? null, stamp(), turn.status === "running" ? null : stamp());
    return id;
  }
  function addThread(title: string, turns: ChatTurn[] = [], over: { owner?: string; repo?: string; deleted?: boolean } = {}): { id: string; turns: string[] } {
    const id = (++made).toString(16).padStart(32, "0");
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, 'toolroll/chat', ?, 'claude', 'sonnet', ?, ?, ?)`)
      .run(id, over.owner ?? "alex", store.accountOf("alex")!.generation, title, over.repo ?? "/work/shop", join(dir, "direct-chat", "clones", "shop-1"), "a".repeat(40), stamp(), stamp(), over.deleted ? stamp() : null);
    return { id, turns: turns.map((turn, i) => addTurn(id, turn, i + 1)) };
  }
  /** The agent's finished turn asked for a secret; `outcome` is what the person did with the card. */
  function askSecret(thread: string, turn: string, card: Body): void {
    store.handle.prepare("INSERT INTO direct_chat_custody (turn_id, settled_at) VALUES (?, ?)").run(turn, stamp());
    recordDirectChatTools(store, { turnId: turn, threadId: thread, person: "alex", repo: "/work/shop", agent: "claude" },
      JSON.stringify({ tools: [], secret: { ignored: false, id: "c".repeat(32), at: at.now.toISOString(), ...card } }), at.now);
  }

  function connect(token = minted.ok ? minted.token : "") {
    const lines: string[] = [], waiting = new Map<number, (reply: Reply) => void>();
    let onLine: (line: string) => void = () => undefined, onEof: () => void = () => undefined, exits = 0, ids = 0;
    const started = serveMcp(store, token, {
      onLine: handler => { onLine = handler; }, onEof: handler => { onEof = handler; }, log: () => undefined, exit: () => { exits += 1; },
      write: line => {
        lines.push(line);
        const message = JSON.parse(line) as { id: number; error?: { code: number; message: string }; result?: { isError?: boolean; content?: { text: string }[] } };
        const text = message.result?.content?.[0]?.text ?? "";
        waiting.get(message.id)?.(message.error ? { error: message.error } : message.result?.isError ? { refused: text } : { body: JSON.parse(text) as Body });
      },
    }, () => at.now, null, undefined, enrolled);
    if (!started.ok) throw new Error(started.message);
    const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} };
    const send = (name: string, args: Body): { id: number; reply: Promise<Reply> } => {
      const id = ++ids, reply = new Promise<Reply>(done => waiting.set(id, done));
      onLine(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: meta, name, arguments: args } }));
      return { id, reply };
    };
    return {
      lines, send, exits: () => exits, hangUp: () => onEof(),
      call: (name: string, args: Body = {}) => send(name, args).reply,
      cancel: (id: number) => onLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })),
    };
  }
  return {
    store, file, at, enrolled, token: minted.token, cid: minted.cid, addThread, addTurn, askSecret, connect,
    /** Another process's connection: the console, whose writes reach the server only through the database file. */
    console: () => { const other = openStore(file); opened.push(other); return other; },
    close: () => { for (const one of opened) one.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
