import { describe, expect, test } from "vitest";
import { runGeminiStreamJsonl } from "./exec.js";
import { adapterFor, softDenial } from "./provider.js";

// A tool the harness's own policy refused must never let an exit 0 read as finished work (invoke.ts, softDenial).
describe("a refused tool is kept and named", () => {
  test("Gemini: the runner keeps a policy_violation tool_result, named by its tool_use; the parse reads it", async () => {
    const events = [
      { type: "init", session_id: "s-1", model: "m" },
      { type: "tool_use", tool_name: "run_shell_command", tool_id: "t1", parameters: { command: "npm test" } },
      { type: "tool_result", tool_id: "t1", status: "error", error: { type: "policy_violation", message: "Tool execution denied by policy." } },
      { type: "tool_use", tool_name: "read_file", tool_id: "t2", parameters: {} },
      { type: "tool_result", tool_id: "t2", status: "error", error: { type: "file_not_found", message: "no such file" } },
      { type: "result", status: "success", stats: { input_tokens: 1, output_tokens: 1 } },
    ];
    const script = `for (const line of ${JSON.stringify(events.map(event => JSON.stringify(event)))}) console.log(line);`;
    const result = await runGeminiStreamJsonl(process.execPath, ["-e", script], { timeoutMs: 10_000 });
    expect(result.code).toBe(0);
    const envelope = adapterFor("gemini").parse(result.stdout);
    expect(envelope.deniedTools).toEqual(["run_shell_command"]);
    expect(envelope.promptConsumed).toBe(true);
    expect(softDenial("gemini", envelope, result.stderr)).toContain('"run_shell_command"');
  });

  test("Gemini: a stderr refusal past the stderr cap still counts; a quoted lookalike doesn't; a long name is read whole", async () => {
    const noise = "x".repeat(70 * 1024);
    const script = [
      `process.stderr.write(${JSON.stringify(noise)} + "\\n");`,
      `process.stderr.write('warning: see docs, e.g. "Tool execution denied by policy." means a rule said no\\n');`,
      `process.stderr.write('Example: Tool execution denied by policy. This message indicates a missing permission.\\n');`,
      `process.stderr.write('Error: Tool execution for "${"n".repeat(120)}" denied by policy.\\n');`,
      `console.log(JSON.stringify({ type: "init", session_id: "s-2", model: "m" }));`,
      `console.log(JSON.stringify({ type: "result", status: "success", stats: {} }));`,
    ].join("");
    const result = await runGeminiStreamJsonl(process.execPath, ["-e", script], { timeoutMs: 10_000 });
    expect(result.stderr.length).toBeLessThanOrEqual(64 * 1024);
    expect(adapterFor("gemini").parse(result.stdout).deniedTools).toEqual(["n".repeat(120)]);
  });

  test.each([
    ["status before its output", `{ type: "tool_result", tool_id: "t1", status: "error", output: "y".repeat(600 * 1024), error: { type: "policy_violation", message: "denied" } }`],
    ["status after its output", `{ type: "tool_result", tool_id: "t1", output: "y".repeat(600 * 1024), status: "error", error: { type: "policy_violation", message: "denied" } }`],
  ])("Gemini: an oversized tool_result that isn't shown to have succeeded can't pass as success (%s)", async (_, event) => {
    const script = [
      `console.log(JSON.stringify({ type: "init", session_id: "s-3", model: "m" }));`,
      `console.log(JSON.stringify(${event}));`,
      `console.log(JSON.stringify({ type: "result", status: "success", stats: {} }));`,
    ].join("");
    const result = await runGeminiStreamJsonl(process.execPath, ["-e", script], { timeoutMs: 10_000 });
    expect(adapterFor("gemini").parse(result.stdout).structuralTerminal).toMatchObject({ failed: true });
  });

  test("Gemini: an oversized tool_result that succeeded is passed over, as before", async () => {
    const script = [
      `console.log(JSON.stringify({ type: "init", session_id: "s-4", model: "m" }));`,
      `console.log(JSON.stringify({ type: "tool_result", tool_id: "t1", status: "success", output: "y".repeat(600 * 1024) }));`,
      `console.log(JSON.stringify({ type: "result", status: "success", stats: {} }));`,
    ].join("");
    const result = await runGeminiStreamJsonl(process.execPath, ["-e", script], { timeoutMs: 10_000 });
    expect(adapterFor("gemini").parse(result.stdout)).toMatchObject({ structuralTerminal: null, promptConsumed: true });
  });

  test("Gemini's stderr refusal line counts; no refusal anywhere is null; other agents' stderr is not read", () => {
    expect(softDenial("gemini", { deniedTools: [] }, 'Tool execution for "write_file" denied by policy.\n')).toContain('"write_file"');
    expect(softDenial("gemini", {}, "Tool execution denied by policy.\n")).toContain("a tool it needed");
    // The last line with no end may be the stderr cap cutting a longer sentence: never read.
    expect(softDenial("gemini", {}, "Example: Tool execution denied by policy.")).toBeNull();
    expect(softDenial("gemini", { deniedTools: [] }, "warning: slow network")).toBeNull();
    expect(softDenial("codex", {}, 'Tool execution for "x" denied by policy.')).toBeNull();
  });

  test("a name the agent wrote is cleaned: no secret, control or direction characters reach the message", () => {
    const secret = `git push https://x-access:ghp_${"a1".repeat(18)}@github.com/o/r`;
    const words = softDenial("opencode", { deniedTools: [secret, "rm\u202E -rf\n build"] }, "")!;
    expect(words).not.toContain("ghp_");
    expect(words).toContain('"rm"');
    expect(words).not.toMatch(/[\u0000-\u001F\u202A-\u202E]/);
    expect(softDenial("opencode", { deniedTools: [secret] }, "")).toContain("a tool it needed");
    expect(softDenial("opencode", { deniedTools: ["curl -H 'Authorization: Bearer abc123def456' https://x"] }, "")).toContain("a tool it needed");
    // Only a command's first word shows, so credentials in its arguments never do.
    const curl = softDenial("opencode", { deniedTools: ["curl -u alice:demo-pass https://x"] }, "")!;
    expect(curl).toContain('"curl"');
    expect(curl).not.toContain("demo-pass");
  });
});
