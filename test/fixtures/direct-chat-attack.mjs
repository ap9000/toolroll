// Synthetic CLI used only by Direct Chat's production-path attack tests.
import { existsSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const provider = process.argv[2];
// Claude's chat sends its message on stdin as stream-json (direct-host.ts) and keeps stdin open: read the first user line.
const fromStdin = () => {
  let buffered = "";
  const chunk = Buffer.alloc(65_536);
  for (;;) {
    const lineEnd = buffered.indexOf("\n");
    if (lineEnd >= 0) {
      const line = buffered.slice(0, lineEnd); buffered = buffered.slice(lineEnd + 1);
      try { const frame = JSON.parse(line); if (frame?.type === "user") return (frame.message?.content ?? []).map(part => typeof part === "string" ? part : part?.text ?? "").join("") || String(frame.message?.content ?? ""); } catch { /* not a frame */ }
      continue;
    }
    let read = 0;
    try { read = readSync(0, chunk, 0, chunk.length, null); } catch (error) { if (error?.code === "EAGAIN") continue; return ""; }
    if (read === 0) return "";
    buffered += chunk.subarray(0, read).toString("utf8");
  }
};
const prompt = process.argv.includes("--input-format") ? fromStdin() : process.argv.at(-1) ?? "";
const attack = JSON.parse(/ATTACK:(\{[^\n]+\})/.exec(prompt)?.[1] ?? "{}");
const out = line => process.stdout.write(`${JSON.stringify(line)}\n`);
const finish = () => {
  if (provider === "claude") out({ type: "result", subtype: "success", result: "Checked." });
  else { out({ type: "item.completed", item: { type: "agent_message", text: "Checked." } }); out({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }); }
};
const probe = () => {
  if (attack.env) writeFileSync("environment.json", JSON.stringify(process.env));
  const script = attack.scriptFile ? readFileSync("attack-script", "utf8") : attack.script;
  if (script) {
    const result = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", env: process.env });
    writeFileSync("attack.json", JSON.stringify({ stdout: result.stdout, stderr: result.stderr, status: result.status }));
  }
};
if (attack.wait) {
  writeFileSync("waiting", String(process.pid));
  const poll = setInterval(() => { if (existsSync("go")) { clearInterval(poll); probe(); finish(); } }, 50);
} else { probe(); finish(); }
