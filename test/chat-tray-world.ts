/**
 * A console with one project, two approvers and a lead that asked alex a question (lead_ask) and proposed a task
 * (lead_proposal, pending), for the Needs-you tray tests (src/chat-v2/tray.test.ts, test/attacks/chat-tray-authority.test.ts).
 * The lead answers through a stand-in fetcher; nothing leaves the process.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintApiToken } from "../src/api-tokens.js";
import { credentialKeyOf } from "../src/converse.js";
import { verifyApproverStanding } from "../src/principal.js";
import { addApprover } from "../src/scope.js";
import { createDecisionServer } from "../src/serve.js";
import { openStore, type Store } from "../src/store.js";

export type TrayWorld = {
  dir: string; repo: string; store: Store; server: Server; base: string;
  /** A second managed project and one the console does not manage (invisible), each with a lead question of alex's. */
  scoped: { repoB: string; repoC: string; askB: number; askC: number } | null;
  /** The lead's question to alex in a thread of `scope` (a project thread needs alex's live session). */
  askIn: (scope: { kind: "project"; key: string }, question: string) => number;
  /** Bearer tokens with act scope. */
  tokens: { alex: string; pat: string };
  cookies: { alex: string; vera: string };
  thread: number; turn: number; proposal: number;
  clock: { now: Date };
  close: () => Promise<void>;
};

export async function trayWorld(options: { scoped?: boolean } = {}): Promise<TrayWorld> {
  const clock = { now: new Date("2026-12-13T12:00:00.000Z") };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-tray-")));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const repoB = join(dir, "repo-b"), repoC = join(dir, "repo-c");
  mkdirSync(repoB); mkdirSync(repoC);
  mkdirSync(join(dir, "evidence"));
  const store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", clock.now, undefined, undefined, {}, "pw-alex-1234");
  if (!alex.ok) throw new Error("alex");
  const by = { name: "alex", token: "pw-alex-1234" };
  const pat = addApprover(store, "pat", clock.now, by, undefined, {}, "pw-pat-12345");
  const vera = addApprover(store, "vera", clock.now, by, undefined, {}, "pw-vera-1234");
  if (!pat.ok || !vera.ok) throw new Error("people");
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
  const bearer = (account: string): string => {
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account, name: `act-${account}`, secretHash: minted.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: account }, clock.now);
    return minted.token;
  };
  const tokens = { alex: bearer("alex"), pat: bearer("pat") };
  store.setChatConfig({ provider: "anthropic-api", model: "claude-sonnet-5", dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, priceInMicrousd: 3, priceOutMicrousd: 15 }, "alex", clock.now);
  const server = createDecisionServer({
    store, repos: options.scoped ? [repo, repoB] : [repo], evidenceRoot: join(dir, "evidence"), clock: () => clock.now,
    chatEnv: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
    chatFetcher: async () => new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: "Noted." }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("address");
  const base = `http://127.0.0.1:${addr.port}`;

  // Alex's lead session and central thread; one answered turn that left a question and a proposal waiting on a yes.
  const verified = verifyApproverStanding(store, "alex", 1, options.scoped ? [repo, repoB] : [repo]);
  if (!verified.ok) throw new Error("verify");
  const credentialKey = credentialKeyOf("anthropic-api", "sk-ant-test-key");
  const session = store.mintLeadSession({ approver: "alex", approverGeneration: 1, credentialKey, ceilingMicrousd: 10_000_000, ceilingDigest: verified.who.ceilingDigest, termsDigest: "t".repeat(64) }, clock.now);
  const thread = store.openLeadThread("alex", verified.who.ceilingDigest, clock.now).thread.id;
  store.appendLeadMessage({ thread, turn: null, role: "operator", text: "Can we ship the totals fix tonight?" }, clock.now);
  const opened = store.openLeadTurn({ approver: "alex", session, thread, credentialKey, provider: "anthropic-api", reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, clock.now);
  if (!opened.ok) throw new Error(`turn: ${opened.reason}`);
  const begun = store.startLeadTurn(opened.id, clock.now);
  if (!begun.ok) throw new Error("turn start");
  store.appendLeadMessage({ thread, turn: opened.id, role: "assistant", text: "Two checks still fail. Ship anyway, or wait for them?" }, clock.now);
  store.recordLeadAsk({ turn: opened.id, thread, question: "Ship with two failing checks, or wait?", options: ["Ship now", "Wait for green"] }, clock.now);
  const proposal = store.draftLeadProposal({ thread, turn: opened.id, kind: "task", payload: { title: "Fix the two failing checks", repo }, ceilingDigest: verified.who.ceilingDigest }, clock.now);
  store.promoteLeadProposals(opened.id);
  store.finalizeLeadTurn(opened.id, begun.generation, { state: "answered", settledMicrousd: 400, unknownSpend: false, tokensIn: 900, tokensOut: 120 }, clock.now);

  /** One answered turn in a thread of `scope` that left a question; the thread shares the session's ceiling. */
  const askIn = (scope: { kind: "project"; key: string }, question: string): number => {
    const live = store.activeLeadSession("alex")!;
    const scoped = store.openLeadThread("alex", live.ceilingDigest, clock.now, scope).thread.id;
    const turn = store.openLeadTurn({ approver: "alex", session: live.id, thread: scoped, credentialKey: live.credentialKey, provider: "anthropic-api", reservedMicrousd: 500, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000 }, clock.now);
    if (!turn.ok) throw new Error(`scoped turn: ${turn.reason}`);
    const started = store.startLeadTurn(turn.id, clock.now);
    if (!started.ok) throw new Error("scoped turn start");
    store.appendLeadMessage({ thread: scoped, turn: turn.id, role: "assistant", text: question }, clock.now);
    store.recordLeadAsk({ turn: turn.id, thread: scoped, question, options: ["Yes", "No"] }, clock.now);
    store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 1, unknownSpend: false, tokensIn: 1, tokensOut: 1 }, clock.now);
    return turn.id;
  };
  const scoped = options.scoped ? { repoB, repoC, askB: askIn({ kind: "project", key: repoB }, "Retry the B webhooks?"), askC: askIn({ kind: "project", key: repoC }, "Archive the C exports?") } : null;

  const signIn = async (name: string, password: string): Promise<string> => {
    const res = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
    if (res.status !== 303) throw new Error(`login ${name}: ${res.status}`);
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  const cookies = { alex: await signIn("alex", "pw-alex-1234"), vera: await signIn("vera", "pw-vera-1234") };
  return {
    dir, repo, store, server, base, tokens, cookies, thread, turn: opened.id, proposal, clock, scoped, askIn,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const jsonPost = (base: string, path: string, token: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
