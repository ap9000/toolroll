import { expect, test } from "vitest";
import { hasRetentionWriter, logEvent, logWriter } from "./computer-use/retention.js";
import { injection, png, viewFixture } from "../test/computer-view.js";

test("CU10a: screen instructions are quoted as data, with no action or cleartext record", async () => {
  const f = viewFixture(), target = await f.allow();
  const read = f.call("ax_tree");
  f.reply({ type: "ax_tree", target, nodes: [{ role: "AXButton", parent: null, title: injection }] });
  const response = await read as { content: [{ text: string }] };
  expect(JSON.parse(response.content[0].text)).toMatchObject({ tag: "screen-text", untrusted: true,
    SCREEN: { nodes: [{ title: injection }] } });
  expect(f.commands.map(c => c.type)).toEqual(["pick","consent","active","ax_tree"]);
  expect(f.ledger()).toContain("AXButton");
  expect(f.ledger()).not.toContain(injection);
});

test.each(["claude","codex","openrouter"])("the %s run and chat writers retain only receipts across arbitrary pipe boundaries", provider => {
  const content = [{ type: "text", text: injection }, { type: "image", source: { data: png } }];
  const input = provider === "claude" ? { type: "user", message: { content: [{ type: "tool_result", content }] } }
    : { type: "item.completed", item: { type: "mcp_tool_call", result: { content }, arguments: injection } };
  const event = { ...input, diagnostic: injection };
  let log = "";
  const write = logWriter(provider, chunk => { log += chunk; });
  for (const byte of Buffer.from(injection + "\n" + JSON.stringify(event) + "\n")) write(Buffer.from([byte]));
  expect(JSON.parse(log)).toEqual(logEvent(provider, event));
  expect(log).toContain("screen-text");
  expect(log).toContain('"w":1,"h":1');
  expect(log).not.toContain(png);
  expect(log).not.toContain(injection);
});

test("unsupported harnesses and truncated or oversized output never pass through", () => {
  for (const name of ["gemini","pi","acp","unknown"]) {
    expect(hasRetentionWriter(name)).toBe(false);
    expect(() => logWriter(name, () => {})).toThrow();
  }
  let log = "";
  const write = logWriter("codex", chunk => { log += chunk; });
  write(Buffer.alloc(8 * 1024 * 1024 + 1, 32));
  write(Buffer.from('{"type":"turn.completed"}\n' + injection));
  expect(log).toBe("");
});

test("a View scope starts cold before looking for any earlier transcript", async () => {
  const { selectBuilderResume } = await import("./send-back-resume.js");
  const f = viewFixture();
  expect(selectBuilderResume({ store: f.store, taskId: "t", taskRef: f.ref, runId: f.launch.runId,
    provider: "codex", branch: "b", worktree: "/work", baseRevision: "a".repeat(40), scopeDigest: f.digest,
    profileDigest: "b".repeat(64), answersCount: 1, recoveredDraftRun: f.launch.runId }))
    .toEqual({ kind: "cold", repairTranscriptFallbackRun: null, note: null });
});
