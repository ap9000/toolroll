#!/usr/bin/env node
// A stand-in ACP agent for the gateway's slow tests (src/acp-gateway.slow.test.ts). What it does is FAKE_ACP:
// ok | stall | quiet-exit | wrong-version | refuse-model | descendant | slow (holds the prompt until cancelled or killed)
// | double-answer (a second, conflicting answer with no newline, then exit) | pipe-holder (a stray in its group keeps
// stdout open) | escaped-pipe-holder (the same, in a group of its own) | ignore-term (answers, then ignores EOF and
// SIGTERM) | save-on-term (answers, ignores EOF, and needs a second after SIGTERM to write saved.txt) | silent-init (never answers initialize) | permission (asks to run a command, then finishes) | bad-permission
// (asks with two options under one id) | wait-go (finishes once a file named "go" appears in its working directory,
// first calling its first offered tool's broker and writing the status to broker.status).
// With no FAKE_ACP it reads the prompt instead (Direct Chat hands an agent no environment of the test's): "sleep 120",
// "ask permission", "bad permission", "wait for go", "delay <ms>", "pulse <count> <ms>" and "stall silently" choose those modes. A permission answer is written to
// permission.answer in its working directory.
// It writes what it was asked into $FAKE_ACP_LOG, and touches $FAKE_ACP_RAN when it starts. The MCP servers a session is
// offered at session/new, when there are any, are written to mcp.servers.json in its working directory.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
// With no FAKE_ACP, it does what the prompt asks, as an agent would: "sleep 120" is the slow mode, else ok.
let mode = process.env.FAKE_ACP ?? "auto";
const log = line => { if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${line}\n`); };
if (process.env.FAKE_ACP_RAN) writeFileSync(process.env.FAKE_ACP_RAN, String(process.pid));
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let sessionId = "ses_fake_1";
let loaded = false;
let cwd = process.cwd();
let prompt = null;
let buffer = "";
const update = body => send({ method: "session/update", params: { sessionId, update: body } });
process.stdin.on("data", chunk => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    log(message.method ?? `answer:${message.id}`);
    if (message.method === "initialize") {
      if (mode === "silent-init") continue;
      const caps = mode === "no-load-session" ? { sessionCapabilities: { close: {} } } : { loadSession: true, sessionCapabilities: { close: {} } };
      const authMethods = process.env.FAKE_ACP_GOOGLE ? [{ id: "oauth-personal", name: "Log in with Google" }] : [];
      send({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: "FakeCode", version: mode === "wrong-version" ? "9.9.9" : "1.0.0" }, agentCapabilities: caps, authMethods } });
    } else if (message.method === "authenticate" && process.env.FAKE_ACP_GOOGLE && message.params.methodId === "oauth-personal") {
      send({ id: message.id, result: {} });
    } else if (message.method === "session/new") {
      if (mode === "auth-required") {
        send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
        continue;
      }
      cwd = message.params.cwd;
      loaded = false;
      if (Array.isArray(message.params.mcpServers) && message.params.mcpServers.length > 0) writeFileSync(join(cwd, "mcp.servers.json"), JSON.stringify(message.params.mcpServers));
      const modelChoices = mode === "effort-variant"
        ? [{ value: "fake/default", name: "Default" }, { value: "fake/model", name: "Fake" }, { value: "fake/model-high", name: "Fake (High)" }]
        : [{ value: "fake/default", name: "Default" }, { value: "fake/model", name: "Fake" }];
      send({ id: message.id, result: { sessionId, configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "fake/default", options: modelChoices }] } });
    } else if (message.method === "session/load") {
      cwd = message.params.cwd;
      sessionId = message.params.sessionId;
      loaded = true;
      log(`load:${sessionId}`);
      if (Array.isArray(message.params.mcpServers) && message.params.mcpServers.length > 0) writeFileSync(join(cwd, "mcp.servers.json"), JSON.stringify(message.params.mcpServers));
      // Replay a history chunk before responding (as real ACP agents do); the client suppresses it from the new turn.
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Replayed history." } });
      send({ id: message.id, result: { sessionId, configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "fake/default", options: [{ value: "fake/default", name: "Default" }, { value: "fake/model", name: "Fake" }] }] } });
    } else if (message.method === "session/set_config_option") {
      const current = mode === "refuse-model" ? "fake/default" : message.params.value;
      if (mode === "effort-variant" && process.env.FAKE_ACP_HANDOFF === "1") log(`model:${current}`);
      const modelChoices = mode === "effort-variant"
        ? [{ value: "fake/default", name: "Default" }, { value: "fake/model", name: "Fake" }, { value: "fake/model-high", name: "Fake (High)" }]
        : [{ value: "fake/default", name: "Default" }, { value: "fake/model", name: "Fake" }];
      send({ id: message.id, result: { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: current, options: modelChoices }] } });
    } else if (message.method === "session/prompt") {
      prompt = message.id;
      log(`prompt:${message.params.prompt[0].text}`);
      const asked = message.params.prompt[0].text, lastLine = asked.split("\n").at(-1) ?? "";
      if (mode === "effort-variant" && process.env.FAKE_ACP_HANDOFF === "1") {
        update({ sessionUpdate: "tool_call", toolCallId: "cmd", title: "npm test", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed",
          content: [{ type: "content", content: { type: "text", text: "Tests passed" } }] });
      }
      const delayMatch = /\bdelay\s+(\d+)\b/.exec(lastLine);
      const pulseMatch = /\bpulse\s+(\d+)\s+(\d+)\b/.exec(lastLine);
      if (mode === "auto") mode = asked.includes("sleep 120") ? "slow" : lastLine.includes("ask permission") ? "permission" : lastLine.includes("bad permission") ? "bad-permission" : lastLine.includes("wait for go") ? "wait-go" : delayMatch !== null ? "delay" : pulseMatch !== null ? "pulse" : lastLine.includes("stall silently") ? "stall" : "ok";
      if (mode === "delay" && delayMatch !== null) {
        const waitMs = Number(delayMatch[1]);
        setTimeout(() => {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished after delay." } });
          send({ id: prompt, result: { stopReason: "end_turn" } });
        }, waitMs);
        continue;
      }
      if (mode === "pulse" && pulseMatch !== null) {
        const count = Number(pulseMatch[1]), everyMs = Number(pulseMatch[2]);
        let sent = 0;
        const tick = () => {
          sent += 1;
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: sent === 1 ? "Step 1" : ` Step ${sent}` } });
          if (sent >= count) send({ id: prompt, result: { stopReason: "end_turn" } });
          else setTimeout(tick, everyMs);
        };
        setTimeout(tick, everyMs);
        continue;
      }
      if (mode === "permission" || mode === "bad-permission") {
        const options = mode === "permission"
          ? [{ optionId: "yes-once", name: "Allow once", kind: "allow_once" }, { optionId: "yes-always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "Reject", kind: "reject_once" }]
          : [{ optionId: "same", name: "Allow once", kind: "allow_once" }, { optionId: "same", name: "Always", kind: "allow_always" }];
        update({ sessionUpdate: "tool_call", toolCallId: "t-perm", title: "run npm test", kind: "execute", status: "pending" });
        send({ id: "perm-1", method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "t-perm", title: "run npm test", kind: "execute" }, options } });
        continue;
      }
      if (mode === "wait-go") {
        writeFileSync(join(cwd, "waiting"), String(process.pid));
        const poll = setInterval(() => {
          if (!existsSync(join(cwd, "go"))) return;
          clearInterval(poll);
          const answer = () => {
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Went." } });
            send({ id: prompt, result: { stopReason: "end_turn" } });
          };
          // Its first tool's broker, at the address it was handed, from inside its sandbox: the status goes to broker.status.
          if (!existsSync(join(cwd, "mcp.servers.json"))) { answer(); return; }
          const launchFile = JSON.parse(readFileSync(join(cwd, "mcp.servers.json"), "utf8"))[0].args[1];
          const url = JSON.parse(readFileSync(launchFile, "utf8")).spec.url;
          void fetch(url, { method: "POST" }).then(r => String(r.status), e => `failed: ${e?.cause?.code ?? e}`)
            .then(status => { writeFileSync(join(cwd, "broker.status"), status); answer(); });
        }, 50);
        continue;
      }
      // Claims a running command for the sleep prompt, but starts none.
      if (mode === "slow-no-child") mode = message.params.prompt[0].text.includes("sleep 120") ? "slow-fake" : "ok";
      if (mode === "slow-fake") { update({ sessionUpdate: "tool_call", toolCallId: "t-fake", title: "sleep", kind: "execute", status: "in_progress" }); continue; }
      if (mode === "stall") continue;
      if (mode === "quiet-exit") { update({ sessionUpdate: "available_commands_update", availableCommands: [] }); setTimeout(() => process.exit(0), 50); continue; }
      if (mode === "slow") {
        // A real child, as an agent's shell tool would start: what a check must see alive before it cancels.
        const child = spawn("sleep", ["120"], { stdio: "ignore" });
        writeFileSync(join(cwd, "slow.pid"), String(child.pid));
        update({ sessionUpdate: "tool_call", toolCallId: "t-slow", title: "sleep", kind: "execute", status: "in_progress" });
        continue;
      }
      if (mode === "pipe-holder" || mode === "escaped-pipe-holder") {
        // On macOS the host can witness the detached child and must then wait for it to exit.
        // Read both Node socket pairs to EOF. A leak on either must keep the holder alive.
        // Waiting for the test to kill us after the run returns would deadlock that wait.
        const stray = mode === "escaped-pipe-holder" && process.platform === "darwin"
          ? spawn(process.execPath, ["-e", `process.stdin.resume(); new (require("node:net").Socket)({fd:3, readable:true}).resume()`], { stdio: [1, "inherit", "inherit", 2], detached: true })
          : spawn("sleep", ["300"], { stdio: ["ignore", "inherit", "inherit"], detached: mode === "escaped-pipe-holder" });
        writeFileSync(join(cwd, "stray.pid"), String(stray.pid));
      }
      if (mode === "ignore-term") { process.on("SIGTERM", () => {}); process.stdin.removeAllListeners("end"); setInterval(() => {}, 1000); }
      if (mode === "save-on-term") {
        process.on("SIGTERM", () => setTimeout(() => { writeFileSync(join(cwd, "saved.txt"), "saved\n"); process.exit(0); }, 1000));
        process.stdin.removeAllListeners("end"); setInterval(() => {}, 1000);
      }
      if (mode === "descendant") {
        const child = spawn("sleep", ["300"], { stdio: "ignore" });
        writeFileSync(join(cwd, "descendant.pid"), String(child.pid));
      }
      if (mode === "handoff" || mode === "no-load-session" || process.env.FAKE_ACP_HANDOFF === "1") {
        const doneFile = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(asked)?.[0];
        const prev = existsSync(join(cwd, "done.txt")) ? readFileSync(join(cwd, "done.txt"), "utf8") : "";
        const nextText = loaded ? "repaired-via-load\n" : prev === "built\n" ? "repaired-fresh\n" : "built\n";
        update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "write done.txt", kind: "edit", status: "pending", locations: [{ path: join(cwd, "done.txt") }] });
        writeFileSync(join(cwd, "done.txt"), nextText);
        if (doneFile) {
          writeFileSync(join(cwd, doneFile), JSON.stringify({
            version: 2,
            status: "completed",
            conclusion: loaded ? "Repaired via session/load." : prev === "built\n" ? "Repaired via fresh session." : "Initial build completed.",
          }));
        }
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: loaded ? "Resumed and fixed done.txt." : prev === "built\n" ? "Fixed done.txt in fresh session." : "Initial build transcript marker: wrote done.txt." } });
        send({ id: prompt, result: { stopReason: "end_turn", ...(mode === "effort-variant" && process.env.FAKE_ACP_HANDOFF === "1" ? { usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } } : {}) } });
        continue;
      }
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "write done.txt", kind: "edit", status: "pending", locations: [{ path: join(cwd, "done.txt") }] });
      writeFileSync(join(cwd, "done.txt"), "ok\n");
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Wrote done.txt." } });
      send({ id: prompt, result: { stopReason: "end_turn" } });
      if (mode === "double-answer") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: prompt, result: { stopReason: "refusal" } })); setTimeout(() => process.exit(0), 50); }
      if (mode === "pipe-holder" || mode === "escaped-pipe-holder") setTimeout(() => process.exit(0), 50);
    } else if (message.id === "perm-1" && message.method === undefined) {
      // The client's answer to the permission request: kept, then the turn finishes as an ok one would.
      writeFileSync(join(cwd, "permission.answer"), JSON.stringify(message.result ?? { error: message.error }));
      update({ sessionUpdate: "tool_call_update", toolCallId: "t-perm", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ran it." } });
      send({ id: prompt, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } } });
    } else if (message.method === "session/cancel") {
      if (prompt !== null) send({ id: prompt, result: { stopReason: "cancelled" } });
    } else if (message.method === "session/close") {
      send({ id: message.id, result: {} });
    } else if (message.id !== undefined && message.method !== undefined) {
      send({ id: message.id, error: { code: -32601, message: "no" } });
    }
  }
});
process.stdin.on("end", () => { log("eof"); if (mode !== "stall" && mode !== "slow" && mode !== "slow-fake") process.exit(0); });
