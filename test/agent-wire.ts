import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scriptedProvider, planFor } from "../scripts/fixtures/scripted-provider.mjs";
import { ACP_AGENTS, isAcpProvider } from "../src/acp-agents.js";
import { adapterFor, type ProviderId } from "../src/provider.js";
import { saveProviderKey, setAuthMode } from "../src/keys.js";
import { piCredentialSnapshot, isolatedPiHome } from "../src/pi-build.js";
import { fakePid } from "./fake-pid.js";
import { createRunHostDir, readRunHostExit, writeRunHostSpec, runHostExitPath, type RunHostAcpSpec, type RunHostExitRecord, type RunHostRecord } from "../src/run-host.js";
import { run, type ExecResult, type RunOptions } from "../src/exec.js";

export const now = () => new Date("2026-12-08T06:12:10Z");
export const done = "STANDING-ORDERS-DONE-1234567890abcdef.json";
export const plan = "STANDING-ORDERS-PLAN-1234567890abcdef.json";
export const brief = `write ONE file named exactly ${done}`;
export const prompt = "Check the release notes";
export const answer = "Keep the examples";
export const file = (path: string) => readFileSync(path, "utf8");
export const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export const output = (...frames: unknown[]) => `printf '%s\\n' ${frames.map(f => quote(JSON.stringify(f))).join(" ")}`;
export const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
  return path;
};

const models = { claude: "sonnet", codex: "gpt-5.2", openrouter: "anthropic/claude-sonnet-5", gemini: "gemini-2.5-pro", pi: "anthropic/claude-sonnet-4-5" };
const loginFiles: Partial<Record<ProviderId, string>> = {
  claude: ".claude/.credentials.json", codex: ".codex/auth.json", gemini: ".gemini/oauth_creds.json",
  pi: ".pi/agent/auth.json", opencode: ".local/share/opencode/auth.json", grok: ".grok/auth.json",
  goose: ".config/goose/config.yaml", qwen: ".qwen/oauth_creds.json",
};
const piMessage = { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", stopReason: "stop",
  content: [{ type: "text", text: "Tests passed" }], usage: { input: 100, output: 20 } };
const piStart = { type: "session", version: 3, id: "s-1", timestamp: now().toISOString(), cwd: "/work" };
const agy = file(join(import.meta.dirname, "fixtures/chat/agy-1.5.23.ndjson"))
  .replace('"event":"result"', '"event":"result","conversation_id":"conv_abc_1"');
const shellOutput = [...Array.from({ length: 24 }, (_, i) => "Check " + i), "API_KEY=fixture-private", "Tests passed"].join("\n");
const command = { type: "command_execution", id: "c", command: "npm test" };

// Only the stream shape is provider-specific. The result file belongs to Toolroll.
function shellBuild(provider: "gemini" | "pi", planning: boolean) {
  const write = `${output(planning ? planFor(prompt) : { version: 2, status: "completed", conclusion: "Tests passed" })} > ${planning ? plan : done}`;
  return write + "\n" + (provider === "pi" ? output(piStart, { type: "agent_start" },
    { type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "npm test" } },
    { type: "tool_execution_end", toolCallId: "c", toolName: "bash", result: { content: [{ type: "text", text: shellOutput }] }, isError: false },
    { type: "message_end", message: piMessage }, { type: "agent_end", messages: [] }, { type: "agent_settled", aborted: false })
    : output({ type: "init", session_id: "s-1", model: models.gemini },
      { type: "tool_use", tool_name: "run_shell_command", tool_id: "c", parameters: { command: "npm test" } },
      { type: "tool_result", tool_id: "c", status: "success", output: shellOutput },
      { type: "message", role: "assistant", content: "Tests passed" },
      { type: "result", status: "success", stats: { input_tokens: 900, output_tokens: 88, total_tokens: 988 } }));
}

export function wire(provider: ProviderId) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-contract-")));
  const home = join(root, "home"), cwd = join(root, "work");
  mkdirSync(join(root, "state")); mkdirSync(home); mkdirSync(cwd);
  const scripted = provider === "claude" || provider === "codex" || provider === "openrouter" ? scriptedProvider(join(root, "scripted")) : null;
  scripted?.add("contract", { role: "builder", answer: { files: { "done.txt": "ok" }, ...(provider === "claude" ? {
    stream: [{ tool: "Bash", input: { command: "npm test" }, result: "Tests passed" },
      { helper: { desc: "Review tests", stream: [{ say: "Checked one example" }] } }],
  } : {}) } }, { role: "lead", answer: { calls: [{ name: "recap" }] } });
  const bin = scripted?.bin ?? join(root, "bin"), adapter = adapterFor(provider);
  mkdirSync(bin, { recursive: true });
  const model = isAcpProvider(provider) ? "fake/model" : models[provider];
  const login = loginFiles[provider], log = join(root, "acp.log");
  if (login) {
    mkdirSync(dirname(join(home, login)), { recursive: true });
    writeFileSync(join(home, login), JSON.stringify(provider === "pi" ? { anthropic: { type: "api_key", key: "fixture-only" } } : { token: "fixture-only" }));
  }
  if (provider === "gemini") setAuthMode(provider, "subscription", home);
  if (provider === "openrouter") saveProviderKey(provider, "fixture-only", home);
  const own = provider === "pi" ? isolatedPiHome(piCredentialSnapshot(model, home), home, root, { sessions: null }) : null;
  const env: Record<string, string> = { PATH: bin, HOME: home, ...(own ? { PI_CODING_AGENT_DIR: own.dir } : {}) };
  const fixture = join(import.meta.dirname, "fixtures/fake-acp-agent.mjs");
  const acp = isAcpProvider(provider) ? ACP_AGENTS[provider] : null;
  for (const path of acp?.home ?? []) mkdirSync(join(home, path), { recursive: true });
  if (acp) script(join(bin, acp.binary), `exec ${quote(process.execPath)} ${quote(fixture)} "$@"`);
  if (provider === "gemini" || provider === "pi") script(join(bin, adapter.binary), shellBuild(provider, false));
  const binary = join(bin, adapter.binary);
  const standIn = (body: string) => script(join(root, "stand-in"), body);
  const options = (extra: RunOptions = {}): RunOptions => ({
    cwd, ...extra, envAllowlist: [], env: { ...env, ...extra.env, PATH: bin, HOME: home },
  });
  const buffered = (body: string, args: readonly string[] = [], extra: RunOptions = {}) =>
    run("/bin/sh", [standIn(body), ...args], options({ processGroup: true, ...extra }));
  function program(kind: "build" | "plan" | "auth" | "offline" | "crash" | "start" | "repair" | "review" | "chat") {
    if (kind === "crash") return "exit 17";
    if (kind === "offline") return "echo 'getaddrinfo ENOTFOUND' >&2; exit 1";
    if (kind === "auth" && !acp) {
      if (provider === "pi") return output(piStart, { type: "message_end", message: { ...piMessage, stopReason: "error", errorMessage: "Invalid API key" } }) + "\nexit 1";
      return `echo '${provider === "claude" ? "Please run /login" : provider === "openrouter" ? "Invalid API key" : "Not logged in"}' >&2; exit 1`;
    }
    if (acp) return `${acp.authMethod ? "FAKE_ACP_GOOGLE=1 " : ""}FAKE_ACP_LOG=${quote(log)} FAKE_ACP=${kind === "auth" ? "auth-required" : kind === "build" ? "effort-variant" : kind === "chat" ? "ok" : "handoff"} FAKE_ACP_HANDOFF=${kind === "build" ? "1" : "0"} exec ${quote(binary)} "$@"`;
    if (kind === "start") return provider === "pi" ? output(piStart)
      : provider === "gemini" ? output(JSON.parse(agy.split("\n")[0]!))
      : provider === "claude" ? output({ type: "system", subtype: "init", session_id: "s-1" })
      : output({ type: "thread.started", thread_id: "s-1" });
    if (kind === "chat") {
      if (provider === "gemini") return `printf '%s' ${quote(agy)}`;
      if (provider === "pi") return output(piStart, { type: "turn_end", message: piMessage, toolResults: [] }, { type: "agent_end", messages: [] });
      if (provider === "claude") return output({ type: "system", subtype: "init", session_id: "s-1" },
        { type: "result", subtype: "success", result: "Tests passed", session_id: "s-1" });
      return output({ type: "thread.started", thread_id: "s-1" }, { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "Tests passed" } },
        { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } });
    }
    if (provider === "gemini" && kind === "plan") return shellBuild(provider, true);
    const extra = (provider === "codex" || provider === "openrouter") && kind === "build"
      ? output({ type: "item.started", item: command }, { type: "item.completed", item: { ...command, exit_code: 0, aggregated_output: "Tests passed" } }) + "\n" : "";
    return extra + `exec ${quote(binary)} "$@"`;
  }
  return { root, home, cwd, provider, model, login, adapter, acp, bin, binary, log, env, options, buffered, program, standIn };
}
export type Wire = ReturnType<typeof wire>;

export function finishedHost(w: Wire, runId: number, taskRef: number, leaseId: string, at: Date, result: ExecResult) {
  const hostDir = join(w.root, "state", "host-" + runId);
  mkdirSync(hostDir, { mode: 0o700 });
  const record: RunHostRecord = {
    v: 1, runId, taskRef, leaseId, hostDir, role: "builder", phase: "build", pid: fakePid(runId),
    specPath: join(hostDir, "spec.json"), specDigest: "d".repeat(64), runtimeDist: w.root,
    provider: w.provider, model: w.model, taskId: leaseId.slice(leaseId.indexOf("-") + 1), worktree: w.cwd,
    branch: null, started: "fixture", lastSeq: 0, createdAt: at.toISOString(),
  };
  const exit: RunHostExitRecord = {
    ...result, v: 1, runId, specDigest: record.specDigest, hostPid: record.pid, hostStarted: record.started,
    lastSeq: 0, sessionId: null, stopped: false, stoppedByPlane: false, error: null, egressCounts: null, finishedAt: at.toISOString(),
  };
  writeFileSync(runHostExitPath(hostDir), JSON.stringify(exit), { mode: 0o600 });
  return { record, context: null };
}

export async function hostedRefusal(w: Wire, runId: number, taskRef: number, leaseId: string, acp: RunHostAcpSpec) {
  const hostDir = createRunHostDir(join(w.root, "state"), runId);
  const { specPath, digest } = writeRunHostSpec({
    v: 1, runId, runtimeDist: w.root, hostDir, transport: "acp", acp, owner: "contract",
    file: "/bin/sh", args: [w.standIn(w.program("auth")), ...w.acp!.argv], cwd: w.cwd,
    env: w.env, envAllowlist: [], secretEnv: [], processGroup: true,
  });
  const entry = new URL("../dist/run-host.js", import.meta.url).href;
  const main = `import { runHostProcess } from ${JSON.stringify(entry)}; process.exit(await runHostProcess(process.argv[1], { gated: false }));`;
  const host = await run(process.execPath, ["--input-type=module", "-e", main, specPath], w.options({ processGroup: true }));
  const exit = readRunHostExit(hostDir);
  if (!exit || exit.hostPid === process.pid || exit.code !== host.code) throw Error("No matching ACP host exit");
  const record: RunHostRecord = {
    v: 1, runId, taskRef, leaseId, hostDir, role: "builder", phase: "build", pid: exit.hostPid,
    specPath, specDigest: digest, runtimeDist: w.root, provider: w.provider, model: w.model,
    taskId: "auth", worktree: w.cwd, branch: "auth", started: exit.hostStarted ?? "fixture",
    // This handoff starts after the host has exited and all its process events have been accounted for.
    lastSeq: exit.lastSeq, createdAt: now().toISOString(),
  };
  return { exit, record, context: null };
}
