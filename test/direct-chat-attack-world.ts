/** Real wrapper handoff for the Direct Chat attack tests; only the CLI is a synthetic stand-in. */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultCustodyIO, lookupProcessSpawn } from "../src/agent-thread/custody.js";
import { makeGitRepo } from "../src/agent-thread/_test-kit.js";
import { DirectChatHost, type DirectChatHostSeams, type DirectChatProvider } from "../src/agent-thread/direct-host.js";
import type { ChatTurnSpec } from "../src/agent-thread/chat-turn.js";
import { openStore } from "../src/store.js";

export async function chatFact<T>(what: string, fact: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = fact(); if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 50)); // guard: bound the poll interval while waiting on the named fact
  }
}
const quote = (one: string) => `'${one.replaceAll("'", "'\\''")}'`;
export function attackChatWorld(root: string) {
  const repo = makeGitRepo(root), stateRoot = join(root, "state"), store = openStore(join(stateRoot, "orders.db"));
  const custody = defaultCustodyIO(), seen: ChatTurnSpec[] = [];
  const binaries = new Map<string, string>();
  const agent = join(root, "agent");
  mkdirSync(agent);
  const standIn = join(agent, "chat.mjs");
  copyFileSync(join(import.meta.dirname, "fixtures", "direct-chat-attack.mjs"), standIn);
  for (const provider of ["claude", "codex"]) {
    const binary = join(agent, provider);
    writeFileSync(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(standIn)} ${quote(provider)} "$@"\n`);
    chmodSync(binary, 0o755); binaries.set(provider, binary);
  }
  const home = process.env["HOME"]!;
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"synthetic-plan"}}');
  const spawnTurn: NonNullable<DirectChatHostSeams["spawnTurn"]> = input => {
    const specPath = input.args.at(-1)!;
    seen.push(JSON.parse(readFileSync(specPath, "utf8")) as ChatTurnSpec);
    mkdirSync(dirname(input.logPath), { recursive: true });
    const out = openSync(input.logPath, "a", 0o600), err = openSync(input.stderrPath, "a", 0o600);
    try {
      const child = spawn(input.binary, input.args, { cwd: input.cwd, env: input.env, detached: true, stdio: ["ignore", out, err] });
      if (child.pid === undefined) throw new Error("The turn wrapper did not start");
      child.unref(); return lookupProcessSpawn(custody, child.pid);
    } finally { closeSync(out); closeSync(err); }
  };
  const host = new DirectChatHost(store, { stateRoot, custody, locateBinary: p => binaries.get(p) ?? null, planLogin: null, spawnTurn });
  const start = (provider: DirectChatProvider, id: string, attack: Record<string, unknown>) => host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: id.repeat(32), repo, provider, prompt: `ATTACK:${JSON.stringify(attack)}` });
  const settle = (thread: string, turn: string) => chatFact("the wrapper and agent to settle", () => {
    host.reconcileRunningTurns();
    const detail = host.getThread("alex", thread);
    return detail && !detail.running ? detail.turns.find(t => t.id === turn) : null;
  });
  const stop = async () => {
    for (const thread of host.listThreads("alex")) { host.stopThread("alex", thread.id); await chatFact("the stopped turn", () => { host.reconcileRunningTurns(); return !host.getThread("alex", thread.id)?.running; }); }
    host.close(); await host.drainPendingCleanups(); store.close();
  };
  return { root, repo, stateRoot, store, host, start, settle, stop, seen };
}
