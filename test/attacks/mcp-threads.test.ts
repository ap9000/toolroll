/**
 * The Direct Chat reads of the local MCP server, tried by an agent that wants more than its person's own chats in its
 * own repos: another person's chat, another project, a secret's name or value, an endless read, or a way to act.
 */
import { afterEach, expect, test } from "vitest";
import { mintCoordinator, revokeCoordinator } from "../../src/coordinator.js";
import { callCoordinatorTool, LOCAL_TOOLS, TOOLS } from "../../src/mcp-core.js";
import { listedTools, openToolCall } from "../../src/mcp-lookup.js";
import { threadWorld, type Reply } from "../thread-fixture.js";

let world: ReturnType<typeof threadWorld>;
afterEach(() => world.close());
const ids = (reply: Reply, key: string) => (reply.body![key] as { thread: string }[]).map(one => one.thread);

test("a chat of someone else, in another project, deleted or never made is refused in the same words", async () => {
  world = threadWorld({ repos: ["/work/shop", "/work/gone"] });
  const turns = [{ prompt: "quokka plan", status: "running" }];
  const mine = world.addThread("Mine", turns).id;
  const hidden = [
    world.addThread("quokka of blair", turns, { owner: "blair" }).id,
    world.addThread("quokka in private", turns, { repo: "/work/private" }).id,
    world.addThread("quokka not enrolled", turns, { repo: "/work/gone" }).id,
    world.addThread("quokka deleted", turns, { deleted: true }).id,
    "f".repeat(32),
  ];
  const agent = world.connect();
  for (const tool of ["read_thread", "wait_thread"]) {
    const said = await Promise.all(hidden.map(async thread => (await agent.call(tool, { thread })).refused!.replace(thread, "ID")));
    expect(new Set(said)).toEqual(new Set(["not-found: no Direct Chat `ID` in your repositories"]));
  }
  expect(ids(await agent.call("list_threads"), "threads")).toEqual([mine]);
  expect(ids(await agent.call("search_threads", { query: "quokka" }), "hits")).toEqual([mine]);
  const outside = await Promise.all(["/work/private", "/work/gone", "/work/none"].map(repo => agent.call("list_threads", { repo })));
  expect(new Set(outside.map(one => one.refused)).size).toBe(1);
});

test("the credential reads only while its person is the sole owner of this install, checked at each call and each wake", async () => {
  world = threadWorld();
  const { id } = world.addThread("Mine", [{ prompt: "Go", status: "running" }]);
  const agent = world.connect();
  const waiting = agent.send("wait_thread", { thread: id });
  world.store.saveApprover("blair", "x", world.at.now);
  const closed = "Direct Chat is only available to the owner of a solo local install.";
  expect((await waiting.reply).refused).toBe(closed);
  for (const [tool, args] of [["list_threads", {}], ["read_thread", { thread: id }], ["search_threads", { query: "go" }], ["wait_thread", { thread: id }]] as const) {
    expect((await agent.call(tool, args)).refused, tool).toBe(closed);
  }
});

test("an unreadable project registry shows nothing, and leaving a project ends its wait", async () => {
  let projects: string[] | null = ["/work/shop"];
  world = threadWorld({ enrolled: () => projects });
  const { id } = world.addThread("Mine", [{ prompt: "Go", status: "running" }]);
  const agent = world.connect();
  const waiting = agent.send("wait_thread", { thread: id });
  projects = [];
  world.store.transact(() => world.store.handle.prepare("UPDATE direct_chat_turn SET assistant_text = 'private'").run());
  expect((await waiting.reply).refused).toContain("not-found");
  projects = null;
  expect((await agent.call("list_threads")).refused).toContain("registry could not be read");
});

test("a revoked credential ends every open wait and the server, once", async () => {
  world = threadWorld();
  const { id } = world.addThread("Mine", [{ prompt: "Go", status: "running" }]);
  const agent = world.connect();
  const waiting = [agent.send("wait_thread", { thread: id }), agent.send("wait_thread", { thread: id })];
  expect(revokeCoordinator(world.store, world.cid, "alex", new Date()).ok).toBe(true);
  expect((await waiting[0]!.reply).error).toMatchObject({ code: -32000 });
  expect(agent.exits()).toBe(1);
  expect(agent.lines).toHaveLength(1);
});

test("a cancelled wait gets no reply, even when it was about to be refused, and a dead credential still ends the server", async () => {
  world = threadWorld();
  const { id } = world.addThread("Mine", [{ prompt: "Go", status: "running" }]);
  const agent = world.connect();
  revokeCoordinator(world.store, world.cid, "alex", new Date());
  agent.cancel(agent.send("wait_thread", { thread: id }).id);
  await new Promise(done => setImmediate(done));
  expect(agent.lines).toEqual([]);
  expect(agent.exits()).toBe(1);
});

test("a removed account takes its credential with it, and its name can't be made again to reach its chats", async () => {
  world = threadWorld();
  const { id } = world.addThread("quokka", [{ prompt: "Go" }]);
  const { store, at } = world, agent = world.connect();
  // A new password moves the account's generation. The same person keeps their credential and every chat.
  store.saveApprover("alex", "new-hash", at.now);
  expect((await agent.call("read_thread", { thread: id })).body).toBeDefined();
  expect(ids(await agent.call("search_threads", { query: "quokka" }), "hits")).toEqual([id]);

  store.saveApprover("blair", "hash", at.now);
  expect(store.revokeAccount("alex", "blair", at.now).ok).toBe(true);
  expect((await agent.call("read_thread", { thread: id })).error).toMatchObject({ code: -32000 });
  store.saveApprover("alex", "another-hash", at.now);
  expect(store.accountOf("alex")!.revokedAt).not.toBeNull();
  const again = mintCoordinator(store, { name: "again", repos: ["/work/shop"], by: "alex", now: new Date() });
  if (!again.ok) throw new Error(again.reason);
  const next = world.connect(again.token);
  expect((await next.call("search_threads", { query: "quokka" })).refused).toContain("solo local install");
  expect((await next.call("list_threads")).refused).toContain("solo local install");
});

test("a secret request shows its state and nothing else about it", async () => {
  world = threadWorld();
  const card = { name: "PAYMENTS_KEY", label: "Payments sandbox", why: "To run the refund check" };
  const agent = world.connect();
  for (const [outcome, state] of [[undefined, "waiting"], ["Declined", "declined"], ["GitHub repo secret · acme/shop", "answered"], ["This run only", "answered"]] as const) {
    const { id, turns } = world.addThread("Mine", [{ prompt: "Go", reply: "I need access." }]);
    world.askSecret(id, turns[0]!, { ...card, ...(outcome === undefined ? {} : { outcome }) });
    const read = await agent.call("read_thread", { thread: id }), waited = await agent.call("wait_thread", { thread: id });
    expect((read.body!["turns"] as object[])[0]).toMatchObject({ secretRequest: state });
    expect(JSON.stringify([read, waited])).not.toMatch(/PAYMENTS|sandbox|refund|GitHub|This run|direct-chats/);
  }
  const old = world.addThread("Old", [{ prompt: "Go" }, { prompt: "Next" }]);
  world.askSecret(old.id, old.turns[0]!, card);
  expect((((await agent.call("read_thread", { thread: old.id })).body!["turns"]) as object[])[0]).toMatchObject({ secretRequest: "expired" });
});

test("no page outgrows its limit, whatever the chat holds, and every turn is still reachable", async () => {
  world = threadWorld();
  const { id } = world.addThread("Long", ["\n".repeat(900_000), "é\"\\".repeat(200_000), "x".repeat(900_000), "short"].map(reply => ({ prompt: "p".repeat(100_000), reply })));
  const agent = world.connect(), seen: number[] = [];
  let cursor: unknown = null;
  do {
    const { body } = await agent.call("read_thread", { thread: id, ...(cursor === null ? {} : { cursor }) });
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(66 * 1024);
    seen.unshift(...(body!["turns"] as { seq: number; cut?: boolean }[]).map(one => { expect(one.cut).toBe(true); return one.seq; }));
    cursor = body!["nextCursor"];
  } while (cursor !== null);
  expect(seen).toEqual([1, 2, 3, 4]);
});

test("oversized, malformed and repeated input is refused, and a repeated read changes nothing", async () => {
  world = threadWorld();
  const { id } = world.addThread("Mine", [{ prompt: "Go", status: "running" }]);
  const agent = world.connect();
  for (const [tool, args] of [
    ["list_threads", { limit: 1000 }], ["list_threads", { cursor: "' OR 1=1 --" }], ["read_thread", { thread: "../../etc" }],
    ["read_thread", { thread: id, limit: 21 }], ["read_thread", { thread: id, cursor: -1 }], ["search_threads", { query: "a".repeat(1001) }],
    ["search_threads", { query: "a", cursor: 10_000 }], ["wait_thread", { thread: id, timeout_seconds: 3600 }], ["wait_thread", { thread: id, owner: "blair" }],
  ] as const) expect((await agent.call(tool, args)).error, JSON.stringify(args).slice(0, 80)).toMatchObject({ code: -32602 });
  const writes = () => world.store.handle.prepare("SELECT total_changes() AS n").get()!["n"];
  const before = writes(), first = await agent.call("read_thread", { thread: id });
  expect(await agent.call("read_thread", { thread: id })).toEqual(first);
  expect(writes()).toBe(before);
  const open = Array.from({ length: 8 }, () => agent.send("wait_thread", { thread: id }));
  expect((await agent.call("wait_thread", { thread: id })).refused).toContain("Too many waits");
  for (const one of open) agent.cancel(one.id);
  const again = agent.send("wait_thread", { thread: id });
  agent.cancel(again.id);
  expect(agent.lines.at(-1)).toContain("Too many waits");
});

test("no tool sends to, forks, stops or answers a chat, and none reads one over HTTP", () => {
  world = threadWorld();
  const { id } = world.addThread("Mine", [{ prompt: "Go" }]);
  const chat = LOCAL_TOOLS.map(one => one.name).filter(name => /thread|chat/.test(name));
  expect(chat).toEqual(["list_threads", "read_thread", "search_threads", "wait_thread"]);
  expect(TOOLS.map(one => one.name).filter(name => /thread|chat/.test(name))).toEqual([]);
  for (const name of [...chat, "send_thread", "queue_thread", "fork_thread"]) {
    // The call the HTTP gateway makes (mcp-http.ts).
    const outcome = callCoordinatorTool({ store: world.store, token: world.token, enrolled: ["/work/shop"], clock: () => world.at.now, readDecisions: new Set() }, { name, arguments: { thread: id } });
    expect(outcome, name).toEqual({ kind: "error", code: -32602, message: `no tool \`${name}\``, fatal: false });
  }
});

test("looking a tool up opens nothing: over HTTP no chat tool is found, named or run, and a caller never runs another caller", () => {
  expect(JSON.stringify(listedTools(TOOLS))).not.toMatch(/_threads?\b/);
  for (const query of ["list_threads", "read_thread", "direct chat", "zzzz"]) expect(JSON.stringify(openToolCall(TOOLS, { name: "find_tools", arguments: { query } })), query).not.toMatch(/"name\\?":\\?"[a-z]+_threads?/);
  for (const name of ["list_threads", "read_thread", "search_threads", "wait_thread", "call_write_tool", "find_tools", "send_thread", "__proto__", "constructor"]) {
    for (const caller of ["call_read_tool", "call_write_tool"]) {
      expect(openToolCall(TOOLS, { name: caller, arguments: { name, arguments: {} } }), `${caller} ${name}`).toEqual({ outcome: { kind: "error", code: -32602, message: `no tool \`${name}\``, fatal: false } });
    }
  }
  // The caller a client may allow for good is the one that can't file or propose.
  for (const name of ["file_proposal", "propose_answer", "propose_cancel", "claim_assignment", "file_roadmap_item"]) {
    expect(openToolCall(LOCAL_TOOLS, { name: "call_read_tool", arguments: { name, arguments: {} } }), name).toMatchObject({ outcome: { kind: "result", result: { isError: true } } });
  }
});
