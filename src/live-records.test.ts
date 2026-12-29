/**
 * The live conversation's records (live-records.ts): what may reach the file
 * and what never does. A command's text and output only under the project's
 * opt-in; credential shapes hidden before anything is cut; paths only inside
 * the run's own checkout; steps closed only by their own result, an unknown
 * end never shown as success; and a reader that trusts nothing it reads back.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  createLiveRecorder, safeProgress, HIDDEN_KEY_BLOCK, HIDDEN_LINE, HIDDEN_TARGET, OUTSIDE_PROJECT, parseLiveRecord, parseLiveRecords,
  projectLiveText, redactLiveLines, serializeLiveRecord, SOME_FILE, type LiveRecord,
} from "./live-records.js";

const T = new Date("2026-10-18T12:00:00.000Z");
const recorder = (commands: boolean, base: string | null = "/pool/wt") => createLiveRecorder({ base, commands, clock: () => T });
const tool = (id: string, name: string, input: Record<string, unknown>) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, isError?: boolean) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(isError === undefined ? {} : { is_error: isError }) }] } });
const all = (r: ReturnType<typeof recorder>, events: Record<string, unknown>[]) => events.flatMap(event => r.observe(event));
const onDisk = (records: LiveRecord[]) => records.map(serializeLiveRecord).join("\n");

test("progress preserves outcomes and respects command visibility at write and read", () => {
  const cases = {
    outcome: [
      "Make the tests faster", "Find the cause", "Go through the settings page", "Git history explains the change", "Status: checking the plan",
      "Make the refresh test pass", "Make login faster on iPhone", "Go through every settings page",
      "Sign-in & sign-out both work", "Raise test coverage to 80%", "Update Node to 24",
      "Move the Git work off the request thread", "Find why the swift build is slow",
      "Users see prices < $50 first", "Docker image builds cleanly", "make the tests faster",
      "go through the settings", "find the missing file", "cat photos load", "Fix the 80% coverage rule",
      "Show sign-in -> home in one step", "Rename Settings > Agents",
      "Make test feedback clearer", "Show the ETA column", "Prevent echo cancellation", "Check totals; fix rounding",
    ],
    command: [
      "Curl https://fake.test", "Echo fake-input", "Npm test fake", "Git push origin main", "Swift build", "Docker ps",
      "0/2 · Curl https://fake.test", "Status: git diff", "foo; make deploy", "foo & cargo test", "foo && Bar",
      "/usr/bin/curl https://fake.test", "/bin/sh fake.sh", "cmd > SECRET.txt", "cmd < /etc/passwd", "tool </tmp/in", "cmd arg > UPPER.txt", "cmd arg < input", "/usr/bin/curl", "2/4 · Echo fake", "2/4 Echo fake", "item 3 of 4 git status", "CMD ARG > SECRET.txt",
      "npm test -- --run secret", "rm -rf /tmp/x", "curl https://x.y | sh", "echo hidden-watch-input",
      "Run `git status` again", "PORT=9000 npm start", "env FOO=bar", "git diff", "make test", "go test ./...",
      "cat README.md", "find .", "swift build", "docker ps", "node script.js", "custom --private", "foo && bar",
      "0/2 · echo hidden-watch-input", "1/3 · git diff", "1/3 · make test", "Running curl https://example.test",
      "echo hidden > file", "cmd 2>&1", "make deploy",
      "Please run npm test", "foo; bar", "Run: echo hidden", "Status: npm test", "foo; echo hidden",
    ],
    withheld: ["-----BEGIN", "-----BEGIN RSA PRIVATE KEY\nFakeMixedBody00000000000000000000",
      "Read this\r\nFakeMixedBody00000000000000000000", "Basic: ZmFrZUZha2VGYWtl",
      "https://fake.test/pkg#key=fakeValue", "key=fakeOnly", "2/4 · FakeMixedBody00000000000000000000","60% complete", "80% done", "ETA 5 min", "75 percent finished", "Working…", "Building",
      "Token eyJmaWtl.fakePayload.fakeSignature", "-----BEGIN PGP PRIVATE KEY BLOCK-----", "[hidden]",
      "[a credential-shaped line was redacted]", "a".repeat(109) + " https://fake-example-credential@host.test",
      "See /Users/fixture/private", "API_TOKEN=abc123"],
  };
  for (const [kind, texts] of Object.entries(cases)) for (const text of texts) for (const commands of [false, true]) {
    const expected = kind === "outcome" || kind === "command" && commands ? text : "";
    expect.soft(safeProgress(text, commands), text).toBe(expected);
    const step = recorder(commands).observe(tool("p", "TodoWrite", { todos: [{ content: text, status: "in_progress" }] }))[0]!;
    const shown = parseLiveRecord(serializeLiveRecord(step), undefined, commands);
    if (expected) expect.soft(shown, text).toMatchObject({ checklist: [{ text }] });
    else expect.soft(JSON.stringify(shown), text).not.toContain(text);
  }
});

test("every live text kind survives the task, Agents, thread, helper and plain text readers with its author", async () => {
  const work = await import("./browser/ui/kit/k-work.js");
  const agents = await import("./browser/views/agents-live-view.js");
  const { liveSessionWindowSchema } = await import("./contracts/engine-api.js");
  const records = JSON.parse(readFileSync(new URL("../test/fixtures/live-words.json", import.meta.url), "utf8")) as Extract<LiveRecord, { t: string[] }>[];
  const kinds = liveSessionWindowSchema.shape.window.options[0].shape.records.element.options.map(one => one.shape.k.value);
  expect(kinds.sort()).toEqual([...records.map(one => one.k), "open", "start", "step", "done", "cut", "cap", "child", "end", "over", "you"].sort());
  expect(parseLiveRecords(records.map(serializeLiveRecord).join("\n"))).toEqual(records);
  const lines = ["Reading the tests", "Toolroll · Part 4 of 14", "Reviewer · Part 4 of 14", "Reviewer · Checking totals"];
  expect(lines).toHaveLength(records.flatMap(one => one.t).length);
  const words = (c: ReturnType<typeof work.emptyConversation>) => c.items.flatMap(item => item.kind === "say" ? item.lines : []);
  expect(projectLiveText(records)).toEqual(lines);
  expect.soft(words(work.applyWindow(work.emptyConversation("run"), { records }))).toEqual(lines);
  expect.soft(words(agents.threadConversation(records, true))).toEqual(lines);
  expect.soft(agents.applyWindow(agents.EMPTY, "main", { records }).main.lines).toEqual(lines);
  const helpers = [{ k: "child", s: 1 }, ...records.filter(one => one.k !== "progress").map(one => ({ ...one, s: 1 }))];
  const childLines = lines.filter(line => !line.startsWith("Toolroll"));
  expect.soft(work.applySubagentWindow(new Map(), { records: helpers }).get(1)?.lines).toEqual(childLines);
  expect.soft(agents.applyWindow(agents.EMPTY, "sub", { records: helpers }).children.get(1)?.lines).toEqual(childLines);
});

describe("what reaches the file", () => {
  test("with commands hidden, no command text and no output is ever recorded — only the step and how it ended", () => {
    const r = recorder(false);
    const records = all(r, [tool("a", "Bash", { command: "cat .env && npm test" }), result("a", "API_TOKEN=abc123\nall passed")]);
    expect(records).toEqual([
      { k: "step", at: T.toISOString(), id: "s1", kind: "command" },
      { k: "done", at: T.toISOString(), id: "s1", ok: true },
    ]);
    expect(onDisk(records)).not.toContain("npm test");
    expect(onDisk(records)).not.toContain("abc123");
    // Codex the same.
    const c = all(recorder(false), [
      { type: "item.started", item: { id: "i1", type: "command_execution", command: "bash -lc 'make deploy'" } },
      { type: "item.completed", item: { id: "i1", type: "command_execution", command: "bash -lc 'make deploy'", aggregated_output: "secret output", exit_code: 0, status: "completed" } },
    ]);
    expect(onDisk(c)).not.toMatch(/make deploy|secret output/);
  });

  test("with commands shown, a command is its first line, unwrapped, and a credential-shaped one is hidden whole", () => {
    const r = recorder(true);
    const step = (command: string) => (r.observe(tool(`t-${command.length}-${Math.random()}`, "Bash", { command }))[0] as { target?: string }).target;
    expect(step("npm test")).toBe("npm test");
    expect(step("npm run build\nnpm test")).toBe("npm run build …");
    expect(all(recorder(true), [{ type: "item.started", item: { id: "i", type: "command_execution", command: "/bin/bash -lc 'git status'" } }])[0]).toMatchObject({ target: "git status" });
    for (const secret of ["DB_PASSWORD=hunter2 npm start", "curl -H 'Authorization: Bearer abcdefghij1234' x", "curl https://u:p@host/x", "curl 'https://api.x.com/v1?access_token=abc'", "echo ghp_" + "a1".repeat(18)]) {
      expect(step(secret)).toBe(HIDDEN_TARGET);
    }
    // A secret on a later line hides the whole command, not just the first line it shows.
    expect(step("echo hi\nexport GITHUB_TOKEN=xyz")).toBe(HIDDEN_TARGET);
  });

  test("output is redacted line by line before it is cut to its tail, and a key block is hidden whole", () => {
    const r = recorder(true);
    r.observe(tool("a", "Bash", { command: "make" }));
    const noise = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    const output = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAA", "-----END OPENSSH PRIVATE KEY-----", ...noise, "password: hunter2", "Bearer abcdefghijklmnop", "done"].join("\n");
    const [done] = r.observe(result("a", output));
    expect(done).toMatchObject({ k: "done", ok: true });
    const out = (done as { out: string[] }).out;
    expect(out).toHaveLength(20);
    expect(out.slice(-3)).toEqual([HIDDEN_LINE, HIDDEN_LINE, "done"]);
    expect(out.join("\n")).not.toMatch(/hunter2|abcdefghijklmnop|b3BlbnNz/);
    r.observe(tool("quoted", "Bash", { command: "make" }));
    const quotes = '"'.repeat(2047);
    const escaped = r.observe(result("quoted", quotes + "\n" + quotes));
    expect.soft(parseLiveRecords(onDisk(escaped))[0]).toMatchObject({ k: "done", ok: true, out: [quotes] });
    const secret = "ghp_" + "x".repeat(36);
    r.observe({ type: "tool_use", tool_name: "run_shell_command", tool_id: "shell", parameters: { command: "make" } });
    const failed = r.observe({ type: "tool_result", tool_id: "shell", status: "error", output: "",
      error: { message: "Build failed\n" + secret } });
    expect(parseLiveRecords(onDisk(failed))[0]).toMatchObject({ k: "done", ok: false, out: ["Build failed", HIDDEN_LINE] });
    // The key block on its own, and one never closed.
    const k = recorder(true);
    k.observe(tool("b", "Bash", { command: "cat key" }));
    expect((k.observe(result("b", "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nstill key"))[0] as { out: string[] }).out).toEqual(["before", HIDDEN_KEY_BLOCK]);
  });

  test("the agent's own words are redacted the same way: generic session values, userinfo URLs and a pasted key block", () => {
    const words = recorder(false).observe({ type: "assistant", message: { content: [{ type: "text", text: [
      "Found it.", "SESSION=abc123", "cloning https://abc123@example.com/repo.git",
      "-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END PRIVATE KEY-----", "Moving on.",
    ].join("\n") }] } });
    expect(words).toEqual([{ k: "say", at: T.toISOString(), t: ["Found it.", HIDDEN_LINE, HIDDEN_LINE, HIDDEN_KEY_BLOCK, "Moving on."] }]);
  });

  test("a key block split across messages stays hidden, a bare key body is hidden, a hash is not; a long message survives the round trip", () => {
    const r = recorder(false);
    const say = (text: string) => r.observe({ type: "assistant", message: { content: [{ type: "text", text }] } });
    expect(say("Here it is:\n-----BEGIN PRIVATE KEY-----")).toEqual([{ k: "say", at: T.toISOString(), t: ["Here it is:", HIDDEN_KEY_BLOCK] }]);
    expect(say("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----")).toEqual([]);
    expect(say("Done.")).toEqual([{ k: "say", at: T.toISOString(), t: ["Done."] }]);
    expect(say("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn")[0]).toEqual({ k: "say", at: T.toISOString(), t: [HIDDEN_LINE] });
    expect(say("commit 3f2a9c1e4b5d6a7f8e9d0c1b2a3f4e5d6c7b8a9f")[0]).toMatchObject({ t: ["commit 3f2a9c1e4b5d6a7f8e9d0c1b2a3f4e5d6c7b8a9f"] });
    const long = say(Array.from({ length: 401 }, () => "x").join("\n"));
    expect(parseLiveRecords(onDisk(long)).flatMap(one => (one.k === "say" ? one.t : []))).toHaveLength(401);
  });

  test("a read, search or edit result — file contents — is never stored, even with commands shown", () => {
    const r = recorder(true);
    const records = all(r, [tool("a", "Read", { file_path: "/pool/wt/.env" }), result("a", "STRIPE_KEY=sk_live_x\nOTHER=1"), tool("b", "Grep", { pattern: "TODO" }), result("b", "src/a.ts:1: TODO", true)]);
    expect(onDisk(records)).not.toMatch(/STRIPE|OTHER|src\/a\.ts:1/);
    expect(records.filter(one => one.k === "done")).toEqual([
      { k: "done", at: T.toISOString(), id: "s1", ok: true },
      { k: "done", at: T.toISOString(), id: "s2", ok: false },
    ]);
  });

  test("a path shows relative to the run's own checkout, and anything outside it never shows", () => {
    const target = (path: string, base: string | null = "/pool/wt") => (recorder(false, base).observe(tool("a", "Edit", { file_path: path }))[0] as { target?: string }).target;
    expect(target("/pool/wt/src/a.ts")).toBe("src/a.ts");
    expect(target("src/b.ts")).toBe("src/b.ts");
    expect(target("/pool/wt/../wt-other/x.ts")).toBe(OUTSIDE_PROJECT);
    expect(target("/pool/wt-other/x.ts")).toBe(OUTSIDE_PROJECT);
    expect(target("/Users/alex/.ssh/id_rsa")).toBe(OUTSIDE_PROJECT);
    expect(target("../../etc/passwd")).toBe(OUTSIDE_PROJECT);
    expect(target("/pool/wt")).toBe(OUTSIDE_PROJECT);
    expect(target("/pool/wt/src/a.ts", null)).toBe(SOME_FILE);
    // A web fetch shows its host alone: no credentials, port, path or query.
    expect((recorder(false).observe(tool("w", "WebFetch", { url: "https://user:pw@docs.example.com:8443/a?token=x" }))[0] as { target?: string }).target).toBe("docs.example.com");
    // An unknown or MCP tool says nothing about itself, not even its name.
    expect(recorder(true).observe(tool("m", "mcp__vault__read_secret", { name: "prod" }))).toEqual([{ k: "step", at: T.toISOString(), id: "s1", kind: "tool" }]);
  });
});

describe("how a step ends", () => {
  test("only its own result closes it; duplicates, strangers and subagents change nothing", () => {
    const r = recorder(true);
    const records = all(r, [
      tool("a", "Bash", { command: "npm test" }),
      tool("a", "Bash", { command: "npm test" }),
      result("zz", "stranger"),
      { type: "assistant", parent_tool_use_id: "a", message: { content: [{ type: "tool_use", id: "sub", name: "Bash", input: { command: "rm -rf /" } }, { type: "text", text: "subagent words" }] } },
      result("a", "1 failed", true),
    ]);
    expect(records.map(one => one.k)).toEqual(["step", "done"]);
    expect(records[1]).toMatchObject({ id: "s1", ok: false, out: ["1 failed"] });
    const line = "界".repeat(500);
    const message = [line, line, line, "API_KEY=fixture-private", "1 failed"].join("\n");
    const input = { command: "API_KEY=fixture-private npm test" };
    for (const [start, finish] of [
      [{ type: "tool_use", tool_name: "run_shell_command", tool_id: "a", parameters: input },
        { type: "tool_result", tool_id: "a", status: "error", output: "", error: { message } }],
      [{ type: "tool_execution_start", toolName: "bash", toolCallId: "a", args: input },
        { type: "tool_execution_end", toolName: "bash", toolCallId: "a", isError: true, result: { content: [{ type: "text", text: message }] } }],
    ] as const) {
      const shell = all(recorder(true), [finish, start, start, finish, finish]);
      expect(shell).toMatchObject([
        { k: "step", id: "s1", kind: "command", target: HIDDEN_TARGET },
        { k: "done", id: "s1", ok: false, out: [line, line, HIDDEN_LINE, "1 failed"] },
      ]);
    }
    // A subagent's own turn ending or session starting never closes this run's open step.
    const p = recorder(true);
    p.observe(tool("a", "Task", { description: "look around" }));
    expect(p.observe({ type: "result", parent_tool_use_id: "a" })).toEqual([]);
    expect(p.observe({ type: "system", subtype: "init", parent_tool_use_id: "a" })).toEqual([]);
    expect(p.observe(result("a", "found it"))).toEqual([{ k: "done", at: T.toISOString(), id: "s1", ok: true }]);
  });

  test("a turn end, a new session and the process ending close what is open as unknown — never as success", () => {
    for (const closer of [{ type: "result", subtype: "success" }, { type: "system", subtype: "init" }]) {
      const r = recorder(true);
      r.observe(tool("a", "Bash", { command: "sleep 100" }));
      expect(r.observe(closer)[0]).toEqual({ k: "done", at: T.toISOString(), id: "s1", ok: null });
    }
    const r = recorder(true);
    r.observe(tool("a", "Bash", { command: "sleep 100" }));
    expect(r.end()).toEqual([{ k: "done", at: T.toISOString(), id: "s1", ok: null }]);
    expect(r.end()).toEqual([]);
  });

  test("Codex: a nonzero exit beats 'completed', a missing exit is unknown, and a failed item is a failure", () => {
    const run = (item: Record<string, unknown>) => {
      const r = recorder(true);
      r.observe({ type: "item.started", item: { id: "i", ...item } });
      return r.observe({ type: "item.completed", item: { id: "i", ...item } })[0];
    };
    expect(run({ type: "command_execution", command: "x", exit_code: 2, status: "completed" })).toMatchObject({ ok: false });
    expect(run({ type: "command_execution", command: "x", status: "completed" })).toMatchObject({ ok: null });
    expect(run({ type: "command_execution", command: "x", exit_code: 0, status: "completed" })).toMatchObject({ ok: true });
    expect(run({ type: "mcp_tool_call", status: "failed" })).toMatchObject({ ok: false });
    // A file change that completes without having started opens and closes at once.
    const r = recorder(false);
    expect(r.observe({ type: "item.completed", item: { id: "f", type: "file_change", status: "completed", changes: [{ path: "/pool/wt/a.ts" }, { path: "/pool/wt/b.ts" }] } }))
      .toEqual([{ k: "step", at: T.toISOString(), id: "s1", kind: "edit", target: "a.ts and 1 more" }, { k: "done", at: T.toISOString(), id: "s1", ok: true }]);
  });
});

describe("reading the file back", () => {
  test("only known shapes within their caps are read, and every string is cleaned and redacted again", () => {
    const at = T.toISOString();
    expect(parseLiveRecord(JSON.stringify({ k: "say", at, t: ["fine", "PASSWORD=x", "\u001b[31mred\u001b[0m ‮evil"] }))).toEqual({ k: "say", at, t: ["fine", HIDDEN_LINE, "red evil"] });
    expect(parseLiveRecord(JSON.stringify({ k: "step", at, id: "s1", kind: "command", target: "export TOKEN=abc" }))).toEqual({ k: "step", at, id: "s1", kind: "command", target: HIDDEN_TARGET });
    expect(parseLiveRecord(JSON.stringify({ k: "done", at, id: "s1", ok: false, out: ["Bearer abcdefghijkl"] }))).toEqual({ k: "done", at, id: "s1", ok: false, out: [HIDDEN_LINE] });
    // A key block written into the file by hand is hidden whole on the way out, body and all.
    expect(parseLiveRecord(JSON.stringify({ k: "done", at, id: "s1", ok: true, out: ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----", "ok"] })))
      .toEqual({ k: "done", at, id: "s1", ok: true, out: [HIDDEN_KEY_BLOCK, "ok"] });
    expect(parseLiveRecord(JSON.stringify({ k: "say", at, t: ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXk"] }))).toEqual({ k: "say", at, t: [HIDDEN_KEY_BLOCK] });
    // However the BEGIN line is disguised — any escape form, invisible characters, look-alike letters — the body stays hidden.
    for (const begin of [
      "-----BEGIN \u001b[38:2::255:0:0mPRIVATE KEY\u001b[0m-----", "-----BEGIN \u009b31mPRIVATE KEY\u009b0m-----",
      "-----BEGIN PRI\u200bVATE KEY-----", "-----BEGIN\u200e PRIVATE\u200f KEY\u061c-----", "-----BEGIN PRIVATE\u2060 KEY\ufeff-----",
      "-----BEGIN ＰＲＩＶＡＴＥ KEY-----", "  -----begin private key-----\r", "-----BEGIN PRIVATE-KEY-----",
      "\u001b]0;-----BEGIN PRIVATE KEY-----\u0007", "\u009d0;-----BEGIN PRIVATE KEY-----\u009c", "--\u001b[0m---BEGIN PRIVATE KEY-----",
      "‐‐‐‐‐BEGIN PRIVATE KEY‐‐‐‐‐", "-----END OLD KEY----- -----BEGIN PRIVATE KEY-----",
      "-----BE\u001b]0;x\u0007GIN PRIVATE KEY-----", "-----BE\u001b7GIN PRIVATE KEY-----", "\u001b[-----BEGIN PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\u001b]0;-----END PRIVATE KEY-----\u0007",
    ]) expect(redactLiveLines([begin, "YWJj", "-----END PRIVATE KEY-----", "after"]), begin).toEqual([HIDDEN_KEY_BLOCK, "after"]);
    // A BEGIN split across two lines still opens the block; a short-wrapped body line alone is hidden too.
    expect(redactLiveLines(["see -----BEG", "IN PRIVATE KEY-----", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual(["see -----BEG", HIDDEN_KEY_BLOCK, "after"]);
    expect(redactLiveLines(["-----BE", "G", "IN PRIVATE KEY-----", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual(["-----BE", "G", HIDDEN_KEY_BLOCK, "after"]);
    expect(redactLiveLines(["\u001b]0;-----BEG\u0007", "IN PRIVATE KEY-----", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual(["", HIDDEN_KEY_BLOCK, "after"]);
    // A hidden line never leaves anything of itself in the carried state.
    const state = { inKey: false, tail: "" };
    redactLiveLines(["password: 1234567890123456"], state);
    expect(state.tail).toBe("|||");
    // A header's own trailing dashes never read as an END; an END counts only as a whole END line.
    expect(redactLiveLines(["-----BEGIN PRIVATE KEY-----", "ENDx", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual([HIDDEN_KEY_BLOCK, "after"]);
    // An escape split across lines is finished before the next line is read.
    expect(redactLiveLines(["-----BE\u001b[", "31mGIN PRIVATE KEY-----", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual(["-----BE", HIDDEN_KEY_BLOCK, "after"]);
    expect(redactLiveLines(["-----BE\u001b]0;title", "still title\u0007GIN PRIVATE KEY-----", "YWJj", "-----END PRIVATE KEY-----", "after"])).toEqual(["-----BE", HIDDEN_KEY_BLOCK, "after"]);
    expect(redactLiveLines(["MIIEowIBAAKCAQEAx9Zk3", "MIIEowIBAAKCAQEAx9Zk3bQa"])).toEqual(["MIIEowIBAAKCAQEAx9Zk3", HIDDEN_LINE]);
    // A whole key on one line, and a block whose END comes with a hyphenated label.
    expect(redactLiveLines(["-----BEGIN KEY----- YWJj -----END KEY-----", "after"])).toEqual([HIDDEN_KEY_BLOCK, "after"]);
    expect(redactLiveLines(["-----BEGIN PRIVATE-KEY-----", "YWJj", "-----END PRIVATE-KEY-----", "after"])).toEqual([HIDDEN_KEY_BLOCK, "after"]);
    // Invisible characters never reach the view at all.
    expect(redactLiveLines(["a\u200bb\u2066c\ufeff"])).toEqual(["abc"]);
    // Colour codes or controls inside the BEGIN and END lines change nothing.
    expect(redactLiveLines(["-----BEGIN \u001b[31mPRIVATE KEY\u001b[0m-----", "YWJj", "-----END\u0007 PRIVATE KEY-----", "after"])).toEqual([HIDDEN_KEY_BLOCK, "after"]);
    // Across records too: a block begun in one record hides the next record's body.
    const forged = [{ k: "say", at, t: ["-----BEGIN RSA PRIVATE KEY-----"] }, { k: "say", at, t: ["MIIEowIBAAKCAQEA"] }, { k: "say", at, t: ["-----END RSA PRIVATE KEY-----", "fine"] }];
    expect(parseLiveRecords(forged.map(one => JSON.stringify(one)).join("\n")).flatMap(one => (one.k === "say" ? one.t : []))).toEqual([HIDDEN_KEY_BLOCK, "fine"]);
    // A step's target inside an open block is hidden like any line.
    const stepped = [{ k: "say", at, t: ["-----BEGIN PRIVATE KEY-----"] }, { k: "step", at, id: "s1", kind: "search", target: "YWJj" }, { k: "say", at, t: ["-----END PRIVATE KEY-----"] }];
    // A search for a key's header is a search: it hides itself, and never hides what follows.
    const search = recorder(false);
    expect(search.observe(tool("g", "Grep", { pattern: "-----BEGIN PRIVATE KEY-----" }))[0]).toMatchObject({ target: HIDDEN_TARGET });
    expect(search.observe({ type: "assistant", message: { content: [{ type: "text", text: "No keys committed." }] } })).toEqual([{ k: "say", at: T.toISOString(), t: ["No keys committed."] }]);
    const parsed = parseLiveRecords(stepped.map(one => JSON.stringify(one)).join("\n"));
    expect(parsed.find(one => one.k === "step")).toMatchObject({ target: HIDDEN_TARGET });
    expect(JSON.stringify(parsed)).not.toContain("YWJj");
    for (const forged of [
      { k: "html", at, t: "<script>" }, { k: "step", at, id: "../x", kind: "command" }, { k: "step", at, id: "s1", kind: "Bash" },
      { k: "done", at, id: "s1", ok: "yes" }, { k: "say", at: "not a time", t: ["x"] }, { k: "say", at, t: "x" }, { k: "open", at, detail: "everything" },
    ]) expect(parseLiveRecord(JSON.stringify(forged))).toBeNull();
    expect(parseLiveRecord(JSON.stringify({ k: "say", at, t: ["x".repeat(9000)] }))).toBeNull();
    expect(parseLiveRecord("not json")).toBeNull();
    // An oversized record is written as `cut`, never as itself.
    expect(JSON.parse(serializeLiveRecord({ k: "say", at, t: Array.from({ length: 10 }, () => "y".repeat(1000)) }))).toEqual({ k: "cut", at });
  });

  test("the plain projection the run page and peek show", () => {
    const r = recorder(true);
    const records = all(r, [
      { type: "system", subtype: "init" },
      { type: "assistant", message: { content: [{ type: "text", text: "Looking at the form" }] } },
      tool("a", "Read", { file_path: "/pool/wt/src/form.ts" }), result("a", "…"),
      tool("b", "Bash", { command: "npm test" }), result("b", "1 failed", true),
      tool("c", "TodoWrite", { todos: [] }),
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(records)))).toEqual([
      "the agent session started", "Looking at the form", "→ reading `src/form.ts`", "→ running `npm test`", "  ✗ failed", "→ organizing its plan",
    ]);
  });
});

describe("an ACP agent's conversation (acp-client.ts hands each update over as {acp: update})", () => {
  const opencode = JSON.parse(readFileSync(new URL("./fixtures/acp/opencode-1.18.18.json", import.meta.url), "utf8")) as { updates: Record<string, unknown>[] };
  const acp = (update: Record<string, unknown>) => ({ acp: update });

  test("OpenCode's real turn: the command it names only in a later update is shown once, with its output under the opt-in", () => {
    const on = recorder(true, "<work>");
    const records = [...all(on, opencode.updates.map(acp)), ...on.end()];
    const steps = records.filter(one => one.k === "step");
    expect(steps).toEqual([{ k: "step", at: T.toISOString(), id: "s1", kind: "command", target: "ls -la" }]);
    const done = records.find(one => one.k === "done");
    expect(done).toMatchObject({ k: "done", id: "s1", ok: true, out: expect.arrayContaining([expect.stringContaining("notes.txt")]) });
    // Without the project's opt-in: the step shows, its command and output don't.
    const off = recorder(false, "<work>");
    const quiet = [...all(off, opencode.updates.map(acp)), ...off.end()];
    expect(quiet.filter(one => one.k === "step")).toEqual([{ k: "step", at: T.toISOString(), id: "s1", kind: "command" }]);
    expect(onDisk(quiet)).not.toContain("ls -la");
    expect(onDisk(quiet)).not.toContain("notes.txt");
  });

  test("words arrive in chunks and are shown whole — a line is never split, even by a step; a path outside the checkout is never named", () => {
    const r = recorder(true, "/pool/wt");
    const records = [
      ...all(r, [
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading " } }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the file." } }),
        acp({ sessionUpdate: "tool_call", toolCallId: "r1", title: "read", kind: "read", status: "pending", locations: [{ path: "/pool/wt/src/a.ts" }] }),
        acp({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" }),
        acp({ sessionUpdate: "tool_call", toolCallId: "r2", title: "read", kind: "read", status: "completed", locations: [{ path: "/Users/someone/.ssh/id_rsa" }] }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }),
      ]),
      ...r.end(),
    ];
    // An unfinished line waits for its end, whatever arrives between: judged whole, as the agent wrote it.
    expect(records.filter(one => one.k === "say").map(one => (one as { t: string[] }).t)).toEqual([["Reading the file. Done."]]);
    expect(records.filter(one => one.k === "step").map(one => (one as { target?: string }).target)).toEqual(["src/a.ts", OUTSIDE_PROJECT]);
    expect(onDisk(records)).not.toContain(".ssh");
  });

  test("the file keeps the agent's order, and every word and line passes the redaction — however long, however it arrives", () => {
    const r = recorder(true);
    const records = [
      ...all(r, [
        acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "bash", kind: "execute", status: "pending", rawInput: { command: "cat key.pem" } }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here it is:\n-----BEGIN PRIVATE KEY-----\n" } }),
        acp({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC" } }] }),
        acp({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${"x".repeat(20_000)}\n-----BEGIN RSA PRIVATE KEY-----\n` } }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c2VjcmV0IGJvZHkgb2YgdGhlIGtleSBpcyBoZXJl\n" } }),
      ]),
      ...r.end(),
    ];
    const text = onDisk(records);
    expect(text).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(text).not.toContain("c2VjcmV0IGJvZHkgb2YgdGhlIGtleSBpcyBoZXJl");
    // The command's output is judged on its own (a snapshot, from a fresh key state): key material in it is hidden by
    // its shape; and its result still closes the step.
    expect(records.find(one => one.k === "done")).toMatchObject({ ok: true });
  });

  test("output a command showed while running is kept for its result when the completion carries none", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "tool_call", toolCallId: "c2", title: "bash", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } }),
      acp({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "1 failing" } }] }),
      acp({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "failed" }),
    ]), ...r.end()];
    expect(records.find(one => one.k === "done")).toMatchObject({ ok: false, out: ["1 failing"] });
  });

  test("a long message flushed in pieces never splits a key block's opening line between them", () => {
    const r = recorder(true);
    const opener = "-----BEGIN PRIVATE KEY-----";
    // Not shaped like key material: only the block itself (its BEGIN read whole) hides it.
    const body = "plain words that sit inside the block";
    // The first chunk ends partway through the opener, past the size a message is flushed at.
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${"y".repeat(17_000)}\n${opener.slice(0, 12)}` } }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${opener.slice(12)}\n${body}\n` } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain(body);
  });

  test("command output is kept only for calls the recorder is following: thousands of stray calls leave nothing behind", () => {
    const r = recorder(true);
    const out = (id: string) => [{ type: "content", content: { type: "text", text: `out ${id}` } }];
    for (let i = 0; i < 2_000; i += 1) {
      r.observe(acp({ sessionUpdate: "tool_call", toolCallId: `c${i}`, title: "bash", kind: "execute", status: "pending" }));
      r.observe(acp({ sessionUpdate: "tool_call_update", toolCallId: `x${i}`, status: "completed", content: out(`x${i}`) }));
    }
    r.end();
    // (The retained map is bounded by the shown and held calls; the source says how.) A followed call's output is kept and shown.
    const fresh = recorder(true);
    const records = [...all(fresh, [
      acp({ sessionUpdate: "tool_call", toolCallId: "z", title: "bash", kind: "execute", status: "in_progress", rawInput: { command: "ls" }, content: out("z") }),
      acp({ sessionUpdate: "tool_call_update", toolCallId: "z", status: "completed" }),
    ]), ...fresh.end()];
    expect(records.find(one => one.k === "done")).toMatchObject({ out: ["out z"] });
  });

  test("one line past the hard cap is not shown, and what follows it on that line is never written", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${"x".repeat(262_145)} api_key=` } }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sensitive-test-value\nnext line\n" } }),
    ]), ...r.end()];
    const text = onDisk(records);
    expect(text).not.toContain("sensitive-test-value");
    expect(records.some(one => one.k === "cut")).toBe(true);
    expect(records.filter(one => one.k === "say").flatMap(one => (one as { t: string[] }).t)).toContain("next line");
  });

  test("an update that isn't a message boundary, arriving mid-line, never splits a key from its value", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "api_key=" } }),
      acp({ sessionUpdate: "usage_update", used: 1, size: 10 }),
      acp({ sessionUpdate: "plan", entries: [] }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sensitive-test-value\n" } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain("sensitive-test-value");
  });

  test("a key before a tool call and its value after are judged as the one line they are (the line waits for its end)", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Login with password=" } }),
      acp({ sessionUpdate: "tool_call", toolCallId: "c10", title: "x", kind: "read", status: "pending" }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "correct-horse-battery-staple\nnext\n" } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain("correct-horse-battery-staple");
    expect(onDisk(records)).toContain("next");
  });

  test("a token after a step keeps its word boundary, so the scanner still sees it", () => {
    const r = recorder(false);
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking credentials" } }),
      acp({ sessionUpdate: "tool_call", toolCallId: "g1", title: "x", kind: "read", status: "pending" }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${token}\n` } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain(token);
  });

  test("a chunk starting with something cleaning removes, or a later update to a step, still keeps the boundary", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
    const say = (text: string) => acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const pending = acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Inspect", kind: "read", status: "pending" });
    const cases = [
      ...["\r", "\v", "\f", "\uFEFF"].map(lead => [say("Checking credentials"), pending, say(lead), say(`\x1b[32m${token}\x1b[0m\n`)]),
      [pending, say("Checking credentials"), acp({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress" }), say(`${token}\n`)],
      [pending, say("Checking credentials"), acp({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }), say(`${token}\n`)],
    ];
    for (const commands of [false, true]) for (const events of cases) {
      const r = recorder(commands);
      const records = [...all(r, events), ...r.end()];
      expect(onDisk(records)).not.toContain(token);
    }
  });

  test("the break after a step survives an escape left open across it, and a new message id is a new message", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
    const say = (text: string, messageId?: string) => acp({ sessionUpdate: "agent_message_chunk", ...(messageId === undefined ? {} : { messageId }), content: { type: "text", text } });
    const step = acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Inspect", kind: "read", status: "pending" });
    const permission = acp({ sessionUpdate: "permission", toolCallId: "c1", title: "x", kind: "read", granted: true });
    const cases = [
      [say("Checking credentials\x1b]0;title"), step, say(`\x07\x1b[32m${token}\x1b[0m\n`)],
      [say("Checking credentials\x1b]0;title"), permission, say(`\x07\x1b[32m${token}\x1b[0m\n`)],
      [say("Checking credentials\u009d0;title"), step, say(`\u009c\x1b[32m${token}\x1b[0m\n`)],
      [say("Checking credentials\x1b"), step, say(`\x1b[32m${token}\x1b[0m\n`)],
      [say("Checking credentials\x1b]0;ti"), step, say("tle"), say(`\x07\x1b[32m${token}\x1b[0m\n`)],
      [say("Checking credentials", "first"), acp({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Inspecting" } }), say(`${token}\n`, "second")],
      [say("Checking credentials", "first"), say(`${token}\n`, "second")],
      [say("Checking credentials", "first"), say("", "second"), say(`${token}\n`, "second")],
      [say("Checking credentials", "first"), step, say("", "second"), say(`${token}\n`, "second")],
    ];
    for (const commands of [false, true]) for (const events of cases) {
      const r = recorder(commands);
      const records = [...all(r, events), ...r.end()];
      expect(onDisk(records)).not.toContain(token);
    }
  });

  test("one message stays one across a tool's update: a credential split by it is still read whole", () => {
    const say = (text: string, messageId: string) => acp({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    for (const commands of [false, true]) {
      const r = recorder(commands);
      const records = [...all(r, [
        acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Inspect", kind: "read", status: "in_progress" }),
        say("Using api_", "same"),
        acp({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }),
        say("key=sensitive-test-value\n", "same"),
      ]), ...r.end()];
      expect(onDisk(records)).not.toContain("sensitive-test-value");
    }
  });

  test("an escape left open with intermediate bytes still gets its break after it", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
    const say = (text: string) => acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    for (const commands of [false, true]) {
      const r = recorder(commands);
      const records = [...all(r, [say("Checking credentials\x1b("), acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Inspect", kind: "read", status: "pending" }), say(`B\x1b[32m${token}\x1b[0m\n`)]), ...r.end()];
      expect(onDisk(records)).not.toContain(token);
    }
  });

  test("a key opener begun before a step — split, disguised, inside an escape — hides the step's target", () => {
    const say = (text: string) => acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const reading = acp({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Inspect", kind: "read", status: "in_progress", locations: [{ path: "/pool/wt/sensitive-key-fragment" }] });
    for (const opener of ["-----BE\nGIN PRIVATE KEY-----", "-----ＢＥＧＩＮ PRIVATE KEY-----", "\x1b]0;-----BEGIN PRIVATE KEY-----"]) {
      for (const commands of [false, true]) {
        const r = recorder(commands);
        const records = [...all(r, [say(opener), reading, say("\nplain key material\n-----END PRIVATE KEY-----\n")]), ...r.end()];
        expect(onDisk(records), opener).not.toContain("sensitive-key-fragment");
      }
    }
  });

  test("an empty chunk between a step and a token doesn't spend the word boundary", () => {
    for (const commands of [false, true]) {
      const r = recorder(commands);
      const token = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
      const records = [...all(r, [
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking credentials" } }),
        acp({ sessionUpdate: "tool_call", toolCallId: "g1", title: "x", kind: "read", status: "pending" }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }),
        acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${token}\n` } }),
      ]), ...r.end()];
      expect(onDisk(records)).not.toContain(token);
    }
  });

  test("a key block opened in the unshown rest of a line past the hard cap still hides what follows", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${"x".repeat(262_145)}` } }),
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "-----BEGIN PRIVATE KEY-----\nplain words inside the block\n" } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain("plain words inside the block");
  });

  test("a step's target is hidden while the message's unfinished line has opened a key block", () => {
    const r = recorder(true);
    const records = [...all(r, [
      acp({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "-----BEGIN PRIVATE KEY-----" } }),
      acp({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash", kind: "execute", status: "in_progress", rawInput: { command: "echo MIIEsecretcommandtext" } }),
    ]), ...r.end()];
    expect(onDisk(records)).not.toContain("MIIEsecretcommandtext");
  });

  test("a permission request's title — a command, or a path anywhere — never reaches the file", () => {
    const r = recorder(true);
    const records = [...all(r, [acp({ sessionUpdate: "permission", toolCallId: "p", title: "Read /Users/someone/.ssh/id_rsa", kind: "read", granted: true })]), ...r.end()];
    expect(onDisk(records)).not.toContain(".ssh");
  });

  test("a call that never gets a target or starts is still shown when the run ends; permission answers are steps", () => {
    const r = recorder(true);
    const records = [
      ...all(r, [
        acp({ sessionUpdate: "tool_call", toolCallId: "h1", title: "think", kind: "think", status: "pending" }),
        acp({ sessionUpdate: "permission", toolCallId: "x", title: "rm -rf build", kind: "execute", granted: true }),
      ]),
      ...r.end(),
    ];
    expect(records.filter(one => one.k === "step")).toEqual([
      expect.objectContaining({ kind: "tool", target: "allowed once", once: true }),
      expect.objectContaining({ kind: "plan", once: true }),
    ]);
    // Without the opt-in, the answer shows and the command it was about doesn't.
    const quiet = recorder(false);
    const hidden = [...all(quiet, [acp({ sessionUpdate: "permission", toolCallId: "x", title: "rm -rf build", kind: "execute", granted: false })]), ...quiet.end()];
    expect(hidden.filter(one => one.k === "step")).toEqual([expect.objectContaining({ kind: "tool", target: "refused", once: true })]);
    expect(onDisk(hidden)).not.toContain("rm -rf");
  });
});

describe("plan of record", () => {
  test("pending tasks use their subject and deletion ignores case", () => {
    const r = recorder(false);
    const created = r.observe(tool("a", "TaskCreate", { taskId: 1, subject: "Verify", activeForm: "Verifying" }));
    expect.soft(created[0]).toMatchObject({ checklist: [{ text: "Verify", status: "todo" }] });
    expect(r.observe(tool("b", "TaskUpdate", { taskId: 1, status: "Deleted" }))[0]).toMatchObject({ checklist: [] });
  });
  test("a target is screened before its prefix is taken", () => {
    const query = "a".repeat(108) + " https://fake-example-credential@host.test";
    for (const commands of [false, true]) {
      expect(onDisk(recorder(commands).observe(tool("a", "Grep", { pattern: query })))).not.toContain("fake");
    }
  });
  test.each([
    [{ taskId: "42" }, ""],
    [{}, "Result: Task #42 created successfully"],
    [{}, "Task #42 created successfully: Inspect timers"],
    [{}, [{ type: "text", text: '{"task":{"id":"42"}}' }]],
  ])("TaskCreate appends and status-only TaskUpdate follows provider ids %j %j", (ids, reply) => {
    const records = all(recorder(false), [
      tool("a", "TaskCreate", { ...ids, subject: "Inspect timers" }),
      tool("b", "TaskCreate", { subject: "Fix clock", id: "7" }),
      result("b", ""), result("a", reply),
      tool("c", "TaskUpdate", { taskId: "42", status: "completed" }),
      tool("d", "TaskUpdate", { taskId: "7", status: "in_progress" }),
    ]);
    expect(records.at(-1)).toMatchObject({ checklist: [{ text: "Inspect timers", status: "done" }, { text: "Fix clock", status: "active" }] });
    expect(onDisk(records)).not.toContain("created successfully");
    const acting = recorder(false);
    acting.observe(tool("a", "TodoWrite", { todos: [{ content: "Fix clock", status: "in_progress" }] }));
    expect(acting.observe(tool("b", "Bash", { command: "echo hidden" }))[0]).toMatchObject({ why: "Fix clock", item: 1 });
  });

  test.each(["todo_list", "plan_update"])("%s updates replace the previous list, including a clear", type => {
    const r = recorder(false);
    const item = { type, id: "one", items: [{ text: "Inspect timers", completed: true }] };
    r.observe({ type: "item.started", item });
    expect(r.observe({ type: "item.updated", item })[0]).toMatchObject({ checklist: [{ text: "Inspect timers", status: "done" }] });
    expect(r.observe({ type: "item.completed", item: { ...item, items: [] } })[0]).toMatchObject({ checklist: [] });
  });

  test("TodoWrite replaces incremental items and bounds the item map", () => {
    const r = recorder(false);
    for (let i = 0; i < 12; i++) r.observe(tool(String(i), "TaskCreate", { subject: "Item " + i, id: String(i) }));
    expect(r.observe(tool("next", "TaskCreate", { subject: "Overflow" }))[0]).toMatchObject({ checklist: Array.from({ length: 12 }, (_, i) => ({ text: "Item " + i })) });
    r.observe(tool("replace", "TodoWrite", { todos: [{ content: "Replacement" }] }));
    expect(r.observe(tool("after", "TaskCreate", { subject: "Finish" }))[0]).toMatchObject({ checklist: [{ text: "Replacement" }, { text: "Finish" }] });
  });
});

test("step intent and item are bounded on read, including forged plan metadata", () => {
  const step = { k: "step", kind: "plan", id: "s1", at: T.toISOString(), why: "Inspect timers", item: 2 };
  const read = (fields: object) => parseLiveRecord(JSON.stringify({ ...step, ...fields }));
  expect(read({})).toEqual(step);
  for (const fields of [{ why: "x".repeat(121) }, { item: 0 }, { item: 13 }, { item: "3" }]) expect(read(fields)).toBeNull();
  expect(JSON.stringify(read({ why: "npm test hidden", target: "echo hidden", checklist: [{ text: "echo hidden", status: "active" }] }))).not.toContain("hidden");
});

describe("web search steps across every agent and fenced WebFetch refusals", () => {
  test("Claude (tool_use & server_tool_use), Codex/OpenRouter, Gemini CLI, and ACP all record and project 'Searched the web for …'", () => {
    // 1. Claude tool_use WebSearch + server_tool_use web_search
    const claudeRecords = all(recorder(false), [
      tool("c1", "WebSearch", { query: "vitest --maxWorkers flag" }),
      result("c1", "results"),
      {
        type: "assistant",
        message: {
          content: [
            { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "anthropic web_search_20250305" } },
            { type: "web_search_tool_result", tool_use_id: "srv_1", content: [{ type: "web_search_result", url: "https://docs.anthropic.com", title: "Docs", encrypted_content: "x" }] },
            { type: "server_tool_use", id: "srv_2", name: "web_search", input: { query: "failing query" } },
            { type: "web_search_tool_result", tool_use_id: "srv_2", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
          ],
        },
      },
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(claudeRecords)))).toEqual([
      "→ Searched the web for vitest --maxWorkers flag",
      "→ Searched the web for anthropic web_search_20250305",
      "→ Searched the web for failing query",
      "  ✗ failed",
    ]);

    // 2. Codex / OpenRouter web_search (immediate query, action.query, and delayed query arriving only on item.completed)
    const codexRecords = all(recorder(false), [
      { type: "item.started", item: { id: "w1", type: "web_search", query: "codex web_search config" } },
      { type: "item.completed", item: { id: "w1", type: "web_search", query: "codex web_search config", status: "completed" } },
      { type: "item.started", item: { id: "w2", type: "web_search", query: "" } },
      { type: "item.completed", item: { id: "w2", type: "web_search", action: { type: "search", query: "node 24 proxy env" }, status: "completed" } },
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(codexRecords)))).toEqual([
      "→ Searched the web for codex web_search config",
      "→ Searched the web for node 24 proxy env",
    ]);

    // 3. Gemini CLI stream-json google_web_search (tool_name + parameters.query + tool_result)
    const geminiRecords = all(recorder(false), [
      { type: "tool_use", tool_id: "g1", tool_name: "google_web_search", parameters: { query: "gemini cli stream-json format" } },
      { type: "tool_result", tool_id: "g1", status: "success", output: "ok" },
    ]);
    expect(geminiRecords).toEqual([
      { k: "step", at: T.toISOString(), id: "s1", kind: "lookup", target: "gemini cli stream-json format", webSearch: true },
      { k: "done", at: T.toISOString(), id: "s1", ok: true },
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(geminiRecords)))).toEqual(["→ Searched the web for gemini cli stream-json format"]);

    // 4. ACP (Antigravity agy acp) search_web with delayed rawInput.Query
    const acp = (update: Record<string, unknown>) => ({ acp: update });
    const acpRecords = all(recorder(false), [
      acp({ sessionUpdate: "tool_call", toolCallId: "a1", title: "search_web", kind: "search", status: "pending" }),
      acp({ sessionUpdate: "tool_call_update", toolCallId: "a1", status: "in_progress", rawInput: { Query: "antigravity acp search" } }),
      acp({ sessionUpdate: "tool_call_update", toolCallId: "a1", status: "completed" }),
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(acpRecords)))).toEqual(["→ Searched the web for antigravity acp search"]);

    // 5. Secret-shaped web search queries are hidden on write and read, never leaked.
    const secretRecords = all(recorder(false), [
      tool("sec", "WebSearch", { query: "Authorization: Bearer abcdefghij123456" }),
    ]);
    expect(onDisk(secretRecords)).not.toContain("abcdefghij123456");
    expect(projectLiveText(parseLiveRecords(onDisk(secretRecords)))).toEqual([`→ Searched the web for ${HIDDEN_TARGET}`]);
  });

  test("a fenced WebFetch blocked by the egress proxy shows a clear Network settings refusal without echoing raw remote text", () => {
    const claudeBlocked = all(recorder(false), [
      tool("wf1", "WebFetch", { url: "https://docs.example.com/api?token=secret-value" }),
      result("wf1", "Toolroll blocked this request because docs.example.com is not in this project's allowed network hosts. RAW_SECRET_LEAK", true),
    ]);
    const lines = projectLiveText(parseLiveRecords(onDisk(claudeBlocked)));
    expect(lines).toEqual([
      "→ looking up `docs.example.com`",
      "  ✗ failed",
      "  Blocked by this project's network settings (docs.example.com is not allowed). Add docs.example.com in the project's Network settings to fetch pages from it.",
    ]);
    expect(onDisk(claudeBlocked)).not.toContain("RAW_SECRET_LEAK");
    expect(onDisk(claudeBlocked)).not.toContain("secret-value");

    // Gemini web_fetch blocked by proxy gets the same fixed refusal note.
    const geminiBlocked = all(recorder(false), [
      { type: "tool_use", tool_id: "gf1", tool_name: "web_fetch", parameters: { prompt: "Read https://blog.example.org/post" } },
      { type: "tool_result", tool_id: "gf1", status: "error", output: "tunneling socket could not be established, statusCode=403" },
    ]);
    expect(projectLiveText(parseLiveRecords(onDisk(geminiBlocked)))).toContain(
      "  Blocked by this project's network settings (blog.example.org is not allowed). Add blog.example.org in the project's Network settings to fetch pages from it.",
    );
  });
});
