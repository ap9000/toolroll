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

  test("Gemini's stderr refusal line counts; no refusal anywhere is null; other agents' stderr is not read", () => {
    expect(softDenial("gemini", { deniedTools: [] }, 'Tool execution for "write_file" denied by policy.')).toContain('"write_file"');
    expect(softDenial("gemini", {}, "Tool execution denied by policy.")).toContain("a tool it needed");
    expect(softDenial("gemini", { deniedTools: [] }, "warning: slow network")).toBeNull();
    expect(softDenial("codex", {}, 'Tool execution for "x" denied by policy.')).toBeNull();
  });

  test("a name the agent wrote is cleaned: no secret, control or direction characters reach the message", () => {
    const secret = `git push https://x-access:ghp_${"a1".repeat(18)}@github.com/o/r`;
    const words = softDenial("opencode", { deniedTools: [secret, "rm\u202E -rf\n build"] }, "")!;
    expect(words).not.toContain("ghp_");
    expect(words).toContain('"rm -rf build"');
    expect(words).not.toMatch(/[\u0000-\u001F\u202A-\u202E]/);
    expect(softDenial("opencode", { deniedTools: [secret] }, "")).toContain("a tool it needed");
    expect(softDenial("opencode", { deniedTools: ["curl -H 'Authorization: Bearer abc123def456' https://x"] }, "")).toContain("a tool it needed");
  });
});
