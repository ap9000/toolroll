// Scripted Claude Code stand-in for verify-toolroll, copied from the app-e2e "direct-chat" journey's
// liveDirectChatAgents (scripts/app-e2e.mjs). It answers the version and sign-in checks and every Direct Chat
// turn with a fixed, realistic reply ("## Discount check", a table, a code block), and edits README.md in the
// chat's working copy. It never calls a model or the network.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const shellWord = text => "'" + String(text).replace(/'/g, "'\\''") + "'";

export function installScriptedClaude({ bin }) {
  const scriptSource = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version" || args[0] === "-v") { console.log("2.1.99 (Claude Code)"); process.exit(0); }
if (args[0] === "--help") { console.log("Usage: claude [options] (direct-chat live stand-in)\\n  --max-budget-usd <amount>"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "journeys@example.invalid", subscriptionType: "max" })); process.exit(0); }
if (args[0] === "mcp") { console.log("[]"); process.exit(0); }

const say = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
const usage = { input_tokens: 1800, output_tokens: 420, cache_creation_input_tokens: 0, cache_read_input_tokens: 1200 };
const session = "sess-direct-chat-live-1";

function readPrompt() {
  const dash = args.indexOf("--");
  if (dash >= 0 && args[dash + 1] !== undefined) return args.slice(dash + 1).join(" ");
  const pIdx = args.indexOf("-p");
  if (pIdx >= 0 && args[pIdx + 1] && !args[pIdx + 1].startsWith("-")) return args[pIdx + 1];
  // Live input (what Direct Chat sends): the message is the first user frame on stdin, which stays open until the answer.
  if (args.includes("--input-format")) {
    let seen = "";
    const chunk = Buffer.alloc(65536);
    for (;;) {
      let read = 0;
      try { read = fs.readSync(0, chunk, 0, chunk.length, null); } catch (error) { if (error.code === "EAGAIN") continue; return ""; }
      if (read === 0) return "";
      seen += chunk.toString("utf8", 0, read);
      for (const line of seen.split("\\n").slice(0, -1)) {
        try {
          const frame = JSON.parse(line);
          if (frame.type !== "user") continue;
          const content = frame.message?.content;
          return typeof content === "string" ? content : (content ?? []).map(block => block.text ?? "").join("");
        } catch { /* not a frame */ }
      }
    }
  }
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

const prompt = readPrompt();
say({ type: "system", subtype: "init", session_id: session, cwd: process.cwd(), model: "claude-sonnet-5-5", tools: [], mcp_servers: [], permissionMode: "default" });

if (prompt.includes("Run the long audit")) {
  const readId = "toolu_long_read";
  const bashId = "toolu_long_bash";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_l1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_l2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "# Shop\\n", is_error: false }] } });
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_l3", role: "assistant", content: [{ type: "tool_use", id: bashId, name: "Bash", input: { command: "npm run audit:full" } }] } });
  say({ type: "stream_event", parent_tool_use_id: null, session_id: session, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checked README.md and started the full audit..." } } });
  const stopNow = () => process.exit(143);
  process.on("SIGTERM", stopNow);
  process.on("SIGINT", stopNow);
  setTimeout(() => process.exit(0), 60_000); // guard: bound safety ceiling if SIGTERM never arrives
} else if (prompt.includes("Continue with a short summary")) {
  const readId = "toolu_cont_read";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_c1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_c2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "ok", is_error: false }] } });
  const text = "Continued after stopping: **README.md** is ready to ship.";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_c3", role: "assistant", content: [{ type: "text", text }], usage } });
  say({ type: "result", subtype: "success", is_error: false, duration_ms: 900, duration_api_ms: 800, num_turns: 1, result: text, session_id: session, total_cost_usd: 0.002, usage });
} else {
  const readId = "toolu_t1_read";
  const bashId = "toolu_t1_bash";
  const editId = "toolu_t1_edit";
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: "src/price.js" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_2", role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "export function priceWithDiscount() {}", is_error: false }] } });
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_3", role: "assistant", content: [{ type: "tool_use", id: bashId, name: "Bash", input: { command: "npm test" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_4", role: "user", content: [{ type: "tool_result", tool_use_id: bashId, content: "4 passed", is_error: false }] } });
  try { fs.appendFileSync(path.join(process.cwd(), "README.md"), "\\nDiscount rounding verified.\\n"); } catch {}
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_5", role: "assistant", content: [{ type: "tool_use", id: editId, name: "Edit", input: { file_path: "README.md" } }] } });
  say({ type: "user", parent_tool_use_id: null, session_id: session, message: { id: "msg_6", role: "user", content: [{ type: "tool_result", tool_use_id: editId, content: "edited", is_error: false }] } });
  const text = [
    "## Discount check",
    "",
    "Reviewed README.md and verified the discount helper.",
    "",
    "| Case | Price | Discount | Total |",
    "| --- | ---: | ---: | ---: |",
    "| Standard | $100 | 15% | $85 |",
    "| Cap | $50 | 0% | $50 |",
    "",
    "\`\`\`js",
    "export function applyDiscount(price, pct) {",
    "  return price * (1 - pct / 100);",
    "}",
    "\`\`\`",
  ].join("\\n");
  say({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id: "msg_7", role: "assistant", content: [{ type: "text", text }], usage } });
  say({ type: "result", subtype: "success", is_error: false, duration_ms: 1400, duration_api_ms: 1200, num_turns: 1, result: text, session_id: session, total_cost_usd: 0.004, usage });
}
`;
  // The command is a /bin/sh wrapper, as the scripted provider's are: a `#!` naming this Node directly makes Toolroll
  // check that Node's folders, and a CI runner's tool cache is group-writable, so its sign-in check rightly refuses it.
  writeFileSync(join(bin, "claude-stand-in.cjs"), scriptSource.replace(/^#![^\n]*\n/, ""));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(join(bin, "claude-stand-in.cjs"))} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
}
