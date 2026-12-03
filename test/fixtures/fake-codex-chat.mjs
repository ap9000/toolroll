// A stand-in Codex for Direct Chat's slow tests (src/agent-thread/chat-turn.slow.test.ts): a node CLI, as Codex's npm
// launcher is, run by `toolroll internal chat-turn` inside the real fence. It looks at its standard streams as node does
// when it starts (fstat), then writes probe.json in its working directory: what it could reach of its own Codex folder
// (CODEX_HOME), the person's own Codex folder, and another chat's folder named in the prompt ("other home: <path>").
// It answers in Codex's `exec --json` lines. "wait for go" holds the turn until a file named "go" appears, then calls
// its first tool's broker at the address it was handed and writes the status to broker.status.
import { existsSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = args.at(-1) ?? "";
const streams = [fstatSync(1), fstatSync(2)].every(one => one.isFIFO() || one.isSocket() || one.isFile() || one.isCharacterDevice()) ? "ok" : "odd";
const reach = (path, act) => { try { act(path); return "yes"; } catch { return "no"; } };
const home = process.env.CODEX_HOME ?? "";
const probe = {
  streams,
  ownSandboxOff: args.includes("--dangerously-bypass-approvals-and-sandbox"),
  home,
  homeSignIn: reach(join(home, "auth.json"), path => readFileSync(path, "utf8")),
  homeSession: reach(join(home, "sessions", "rollout.jsonl"), path => writeFileSync(path, "{}\n")),
  personSignIn: reach(join(process.env.HOME ?? "/", ".codex", "auth.json"), path => readFileSync(path, "utf8")),
};
const other = /other home: (\S+)/.exec(prompt)?.[1];
if (other !== undefined) probe.otherHome = reach(other, path => readFileSync(path, "utf8"));
writeFileSync("probe.json", JSON.stringify(probe));

const out = line => process.stdout.write(`${JSON.stringify(line)}\n`);
const finish = text => {
  out({ type: "item.completed", item: { id: "m1", type: "agent_message", text } });
  out({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } });
};
out({ type: "thread.started", thread_id: "thread-of-the-stand-in" });
if (prompt.includes("result then wait")) {
  finish("Result before exit.");
  writeFileSync("waiting", String(process.pid));
  const poll = setInterval(() => { if (existsSync("go")) clearInterval(poll); }, 50);
} else if (prompt.includes("wait for go")) {
  writeFileSync("waiting", String(process.pid));
  const poll = setInterval(() => {
    if (!existsSync("go")) return;
    clearInterval(poll);
    const at = args.findIndex(arg => /^mcp_servers\.[^.]+\.args=/.test(arg));
    if (at < 0) { writeFileSync("broker.status", "no tool"); finish("Went."); return; }
    const launchFile = JSON.parse(args[at].slice(args[at].indexOf("=") + 1))[1];
    const url = JSON.parse(readFileSync(launchFile, "utf8")).spec.url;
    void fetch(url, { method: "POST" }).then(r => String(r.status), e => `failed: ${e?.cause?.code ?? e}`)
      .then(status => { writeFileSync("broker.status", status); finish("Went."); });
  }, 50);
} else finish("Probed.");
