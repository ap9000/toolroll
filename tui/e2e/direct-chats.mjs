#!/usr/bin/env node
/**
 * Direct Chats in the terminal workbench, end to end: this checkout's console, the real Rust binary in a real terminal
 * (tmux, 80x24), keys typed as a person types them. A secret kept in the project's .env, one declined, one for this run
 * only; Turbo steps allowed and refused, a long one read to its end; `/` in a conversation; and a chat closed and opened
 * again while its answer is on its way. Then the made-up secrets are looked for everywhere they must not be.
 *
 *   npm run build && (cd tui && cargo build -p toolroll-tui)
 *   node tui/e2e/direct-chats.mjs [--binary <toolroll-tui>] [--out <empty folder>]
 *
 * Only the agent is scripted (a stand-in `claude` here, which runs none of the commands it asks about). Everything else
 * is a throwaway under /tmp: home, project, database, tmux's own socket, a free port that is never 4180. The child
 * environment is built from nothing and checked before anything starts (scripts/tui-e2e.mjs preflightOf). Everything
 * started is stopped and the folder removed, pass or fail; --out keeps the screens and the console's replies.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signInLinkFrom, signInOpenerStandIn } from "../../scripts/e2e-kit.mjs";
import { childEnv, preflightOf } from "../../scripts/tui-e2e.mjs";

const here = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const option = (name, fallback) => { const at = process.argv.indexOf(name); return at === -1 ? fallback : process.argv[at + 1]; };
const binary = realpathSync(resolve(option("--binary", join(here, "tui/target/debug/toolroll-tui"))));
const out = option("--out", null);
if (out !== null) mkdirSync(out, { recursive: true });
const tmux = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].find(one => existsSync(one));
if (!tmux) throw new Error("tmux isn't installed");

const root = realpathSync(mkdtempSync("/tmp/tr-dc-"));
const at = (...parts) => join(root, ...parts);
const home = at("home"), shop = at("home", "shop"), bin = at("bin"), tmp = at("tmp"), dbDir = at("db"), db = at("db", "orders.db");
for (const one of [home, shop, bin, tmp, dbDir]) mkdirSync(one, { recursive: true });
const opened = at("opened.html"), recorded = at("terminal.raw");

/** The short mark of a value the agent answers with: it had exactly that one (it may write nowhere outside its copy). */
const mark = value => createHash("sha256").update(value).digest("hex").slice(0, 8);
/** A stand-in Claude Code: asks for a secret or for Turbo's permission as the real one does, and does nothing else. */
function standIn() {
  const fs = require("node:fs"), args = process.argv.slice(2);
  const print = text => { console.log(text); process.exit(0); };
  if (["--version", "-v"].includes(args[0])) print("2.1.99 (Claude Code)");
  if (args[0] === "--help") print("Usage: claude [options] (stand-in)\n  --max-budget-usd <amount>");
  if (args[0] === "auth") print(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "sam@example.invalid", subscriptionType: "max" }));
  if (args[0] === "mcp") print("[]");
  const say = one => process.stdout.write(JSON.stringify(one) + "\n");
  const session = "sess-terminal-1", usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const done = result => { say({ type: "result", subtype: "success", is_error: false, result, session_id: session, usage }); process.exitCode = 0; };
  const long = Array.from({ length: 24 }, (_, i) => "git push origin release-" + (i + 1)).join("\n");
  const commands = ["git push origin main", "npm install left-pad", long], answers = [];
  let started = false;
  const ask = hook => {
    const tool_use_id = "step_" + answers.length, input = { command: commands[answers.length] };
    const request = hook ? { subtype: "hook_callback", callback_id: "g1", tool_use_id, input: { cwd: process.cwd(), tool_name: "Bash", tool_input: input } }
      : { subtype: "can_use_tool", tool_use_id, tool_name: "Bash", input };
    say({ type: "control_request", request_id: request.subtype + answers.length, request });
  };
  const secret = async prompt => {
    const value = process.env.PAYMENTS_KEY;
    if (value) {
      if (args.some(arg => arg.includes(value))) throw new Error("the value is in the arguments");
      return done("The payment check passed: " + require("node:crypto").createHash("sha256").update(value).digest("hex").slice(0, 8));
    }
    if (prompt.includes("was declined")) return done("Continued without the key.");
    const server = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers["toolroll-secrets"];
    const reply = await fetch(server.url, { method: "POST", headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "request_secret",
        arguments: { name: "PAYMENTS_KEY", label: "Payments API key", why: "Check the new checkout connection." } } }) });
    if (!(await reply.json()).result) throw new Error("request_secret was refused");
    done("");
  };
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.request?.subtype === "initialize") return say({ type: "control_response", response: { request_id: frame.request_id, subtype: "success", response: {} } });
    if (frame.type === "user" && !started) {
      started = true;
      say({ type: "system", subtype: "init", session_id: session, cwd: process.cwd(), model: "claude-sonnet-5-5", tools: [], mcp_servers: [], permissionMode: "default" });
      const words = frame.message?.content, prompt = typeof words === "string" ? words : (words ?? []).map(one => one.text ?? "").join("");
      if (/payment|PAYMENTS_KEY/.test(prompt)) return void secret(prompt).then(() => process.exit(0), error => { say({ type: "result", is_error: true, result: "Failed: " + error.message, usage }); process.exit(1); });
      if (args.includes("--permission-prompt-tool")) return ask(true);
      done(Array.from({ length: 60 }, (_, i) => "Note " + (i + 1) + ": round the total once.").join("\n\n"));
      return process.exit(0);
    }
    const response = frame.response?.response;
    if (!response) return;
    if (response.hookSpecificOutput?.permissionDecision === "ask") return ask(false);
    answers.push(response.behavior ?? response.hookSpecificOutput?.permissionDecision);
    if (answers.length < commands.length) return ask(true);
    done("Answers: " + answers.join(", ") + ".");
    process.exit(0);
  });
}

const word = text => `'${String(text).replace(/'/g, "'\\''")}'`;
const exe = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
symlinkSync(process.execPath, join(bin, "node"));
writeFileSync(at("stand-in.cjs"), `(${standIn})();\n`);
exe("claude", `#!/bin/sh\nexec ${word(process.execPath)} ${word(at("stand-in.cjs"))} "$@"\n`);
for (const name of ["codex", "gemini", "opencode", "cursor-agent", "launchctl", "systemctl", "security"]) exe(name, `#!/bin/sh\necho "${name} is refused in this test" >&2\nexit 1\n`);
exe("tailscale", `#!/bin/sh\necho '{"BackendState":"Stopped"}'\n`);
exe("open-browser", "#!/bin/sh\nexit 0\n");
exe("browser", "#!/bin/sh\nexit 0\n");
signInOpenerStandIn(bin, opened);

const gitNames = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Sam", GIT_AUTHOR_EMAIL: "sam@example.invalid", GIT_COMMITTER_NAME: "Sam", GIT_COMMITTER_EMAIL: "sam@example.invalid" };
for (const [file, text] of Object.entries({ "README.md": "# Shop\n", ".gitignore": ".env\n", "package.json": '{ "name": "shop", "version": "1.0.0" }\n' })) writeFileSync(join(shop, file), text);
for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-qm", "First version"]]) execFileSync("git", ["-C", shop, ...args], { env: { PATH: "/usr/bin:/bin", HOME: home, ...gitNames } });

const xdg = { XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state") };
const env = childEnv({ bin, home, tmp, db, xdg, git: gitNames });
const checked = preflightOf(env, { bin, realHome: userInfo().homedir });
if (!checked.ok) { rmSync(root, { recursive: true, force: true }); throw new Error(`aborted before anything started: ${checked.problems.join("; ")}`); }
const port = await new Promise((done, failed) => {
  const server = createServer().once("error", failed).listen(0, "127.0.0.1", () => { const got = server.address().port; server.close(() => got === 4180 ? failed(new Error("got port 4180")) : done(got)); });
});

// ---- the terminal ----
const mux = (args, input) => execFileSync(tmux, ["-S", at("tmux.sock"), "-f", "/dev/null", ...args], { env, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
const sleep = ms => new Promise(done => setTimeout(done, ms));
const screen = () => mux(["capture-pane", "-p", "-t", "main"]);
const saved = [];
const picture = name => { saved.push(`===== ${name} =====\n${screen()}`); };
async function until(what, test, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(80)) { const got = await test(); if (got) return got; }
  picture(`FAILED: ${what}`);
  throw new Error(`never saw ${what}:\n${screen()}`);
}
const shows = (what, ms) => until(String(what), () => { const now = screen(); return (what instanceof RegExp ? what.test(now) : now.includes(what)) && now; }, ms);
const press = async (...keys) => { for (const one of keys) { mux(["send-keys", "-t", "main", one]); await sleep(120); } };
// A character at a time: the harness's own arguments never hold a value either.
const type = async text => { for (const one of text) mux(["send-keys", "-t", "main", "-l", one === ";" ? "\\;" : one]); await sleep(150); };
const paste = async text => { mux(["load-buffer", "-b", "clip", "-"], text); mux(["paste-buffer", "-p", "-d", "-b", "clip", "-t", "main"]); await sleep(200); };
const sql = query => JSON.parse(execFileSync("/usr/bin/sqlite3", ["-json", "-cmd", ".timeout 5000", db, query], { encoding: "utf8" }).trim() || "[]");
const count = (text, part) => text.split(part).length - 1;
const check = (what, ok) => { if (!ok) throw new Error(what); console.log(`ok  ${what}`); };

const made = () => `zq7+${randomBytes(9).toString("hex")}/é&=%`;
const values = [made(), made(), made()];
const forms = values.flatMap(value => [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString("base64").replace(/=+$/, ""), value.slice(4, 22)]).map(one => Buffer.from(one));
const seenArgs = new Set();
const processes = () => { for (const line of execFileSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n")) seenArgs.add(line); };
const holds = bytes => forms.some(form => bytes.includes(form));
/** Every file of the throwaway computer that holds a value in any of its forms, by path. */
function found(folder = root) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(one => {
    const path = join(folder, one.name);
    return one.isDirectory() ? found(path) : one.isFile() && holds(readFileSync(path)) ? [path.slice(root.length + 1)] : [];
  });
}
const children = pid => spawnSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const tree = pid => [pid, ...children(pid).flatMap(tree)];
const consolePid = () => Number(execFileSync("/usr/sbin/lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim().split("\n")[0]);

let owned = [], stopped = null, cookie = null;
/** `w`: the browser, signed in. The stand-in opener is handed the page; its link signs this script in. */
async function signIn() {
  await press("w");
  const link = await until("the sign-in page", () => signInLinkFrom(opened));
  const answer = await fetch(link, { redirect: "manual" });
  cookie = answer.headers.getSetCookie().map(one => one.split(";")[0]).join("; ");
}
/** What the console answers a signed-in browser for a chat, exactly as the terminal asks. */
async function reply(id) {
  const answer = await fetch(`http://127.0.0.1:${port}/engine/direct-chats/${id}?inline=1`, { headers: { cookie, accept: "application/json" } });
  if (answer.status !== 200) throw new Error(`the console answered ${answer.status}`);
  return answer.json();
}
const replies = [];
const newest = () => sql("SELECT id FROM direct_chat_thread ORDER BY created_at DESC, rowid DESC LIMIT 1")[0]?.id;
const keep = async name => replies.push([name, await reply(newest())]);
async function start(prompt) {
  await press("T");
  await shows("New thread");
  await type(prompt);
  picture(`new chat: ${prompt}`);
  await press("Enter");
  await shows("╭ Direct Chat ─");
}
const leave = async () => { await press("Escape"); await until("the workbench", () => !screen().includes("╭ Direct Chat")); };

let failure = null;
try {
  mux(["new-session", "-d", "-s", "main", "-x", "80", "-y", "24", "-c", shop, [process.execPath, join(here, "dist/bin.js"), "--port", port, "--tui-binary", binary].map(word).join(" ")]);
  mux(["set-option", "-g", "history-limit", "50000"]);
  mux(["set-option", "-t", "main", "remain-on-exit", "on"]);
  mux(["pipe-pane", "-t", "main", `cat >> ${word(recorded)}`]);
  await shows(/: +all actions/, 120_000);
  await shows("What would you like to work on?", 60_000);
  picture("the workbench");
  await signIn();

  // 1. Kept in the project's .env: Tab to it, pasted, sent.
  await start("Check the payment connection");
  await shows("Payments API key");
  await keep("a secret asked for");
  picture("a secret asked for");
  for (let i = 0; i < 4 && !/Destination +Project \.env/.test(screen()); i += 1) await press("Tab");
  await shows(/Destination +Project \.env/);
  await press("Enter");
  await paste(values[0]);
  check("the value is drawn as dots", count(await shows("Save securely"), "•") === [...values[0]].length);
  picture("a value typed");
  processes();
  await press("Enter");
  for (let i = 0; i < 10; i += 1) { processes(); await sleep(50); }
  await shows("The payment check passed: ");
  await shows("PAYMENTS_KEY · Project .env");
  await keep("a secret answered");
  picture("the receipt");
  check("the agent got exactly the value pasted", screen().includes(`passed: ${mark(values[0])}`));
  // The search finds it where it was put, and nowhere else.
  const kept = found();
  check(`only the project's .env holds it (${kept.join(", ")})`, kept.join() === "home/shop/.env");
  // Saved now, so the next chats offer it; it is taken away again for the ones that must be asked.
  await leave();
  rmSync(join(shop, ".env"));

  // 2. Declined, half a value typed and wiped with Esc first.
  await start("Check the payment connection once more");
  await shows("Payments API key");
  await press("Enter");
  await type(values[1]);
  await shows("••••");
  await press("Escape");
  await until("the value cleared", () => !screen().includes("•"));
  await press("b");
  await shows("Continued without the key.");
  await shows("PAYMENTS_KEY · Declined");
  picture("declined");
  await leave();

  // 3. This run only, typed a key at a time.
  await start("Check the payment connection for this run");
  await shows("Payments API key");
  for (let i = 0; i < 4 && !/Destination +This run only/.test(screen()); i += 1) await press("Tab");
  await shows(/Destination +This run only/);
  await press("Enter");
  await type(values[2]);
  processes();
  await press("Enter");
  for (let i = 0; i < 10; i += 1) { processes(); await sleep(50); }
  await shows("The payment check passed: ");
  await shows("PAYMENTS_KEY · This run only");
  picture("this run only");
  check("the agent got exactly the value typed", screen().includes(`passed: ${mark(values[2])}`));
  await leave();

  // 4. Find in a conversation.
  await start("Write the rounding notes");
  await shows("Note 60:");
  await press("/");
  await type("note 7");
  await press("Enter");
  await shows("Note 7:");
  await shows("1 of 1");
  picture("find");
  await press("Escape");
  await leave();

  // 5. Turbo (switched on as its page writes it): allowed, refused, and a long step read to its end.
  const repo = sql("SELECT repo FROM direct_chat_thread LIMIT 1")[0].repo;
  sql(`INSERT INTO turbo_project(repo,state,scopes,version,updated_by,updated_at) VALUES('${repo.replace(/'/g, "''")}','on','["read","edit","checks","git"]',1,'sam','${new Date().toISOString()}')`);
  await start("Push the rounding fix");
  await shows("git push origin main");
  await keep("a Turbo step");
  picture("a Turbo step");
  await press("Enter");
  check("Enter alone allows nothing", sql("SELECT count(*) AS n FROM turbo_step WHERE state IN ('allowed','denied')")[0].n === 0);
  await press("1");
  await shows("› 1 Allow once");
  picture("a step picked");
  await press("Enter");
  await shows("npm install left-pad");
  check("the first step was allowed", sql("SELECT state FROM turbo_step ORDER BY id")[0].state === "allowed");

  // Refused, with the console held still: closed and opened again from Needs you while the answer is on its way.
  await leave();
  await shows("Allow this step?");
  await press("Enter");
  await shows("npm install left-pad");
  await press("2");
  await shows("› 2 Don't allow");
  stopped = consolePid();
  process.kill(stopped, "SIGSTOP");
  await press("Enter");
  await shows("Sending…");
  picture("an answer on its way");
  await leave();
  await press("Enter");
  await shows("Reading…");
  picture("closed and opened again meanwhile");
  await press("1", "Enter", "2", "Enter");
  process.kill(stopped, "SIGCONT");
  stopped = null;
  await shows("git push origin release-1");
  const steps = sql("SELECT state FROM turbo_step ORDER BY id").map(one => one.state);
  check(`the answer landed once, on its own step (${steps.join(", ")})`, steps.join() === "allowed,denied,pending");

  await press("1");
  await shows("Read it to the end first");
  picture("a long step, not read yet");
  for (let i = 0; i < 40 && !/release-24/.test(screen()); i += 1) await press("Space");
  await press("1");
  await shows("› 1 Allow once");
  picture("a long step, read");
  await press("Enter");
  await shows("Answers: allow, deny, allow.");
  await keep("a chat with every step answered");
  picture("every step answered");

  // 6. Where the values are: nowhere but the answers' own places.
  processes();
  const drawn = mux(["capture-pane", "-p", "-e", "-S", "-", "-E", "-", "-t", "main"]);
  check("no value in what the terminal kept", !holds(Buffer.from(drawn)));
  check("no value in anything ever drawn", readFileSync(recorded).includes("Payments API key") && !holds(readFileSync(recorded)));
  check("no value in any program's arguments", ![...seenArgs].some(line => holds(Buffer.from(line))));
  const running = found();
  check(`no value in any file while it runs (${running.join(", ") || "none"})`, running.length === 0);
  await leave();
  owned = tree(Number(mux(["display-message", "-p", "-t", "main", "#{pane_pid}"]).trim()));
  await press("q");
  await shows("Quit Toolroll?");
  await press("s");
  await until("it to end", () => mux(["display-message", "-p", "-t", "main", "#{pane_dead}"]).trim() === "1", 60_000);
  const after = found();
  check(`no value in any file after it ends (${after.join(", ") || "none"})`, after.length === 0);
} catch (error) {
  failure = error;
} finally {
  if (stopped !== null) process.kill(stopped, "SIGCONT");
  if (owned.length === 0) try { owned = tree(Number(mux(["display-message", "-p", "-t", "main", "#{pane_pid}"]).trim())); } catch { /* never started */ }
  try { mux(["kill-server"]); } catch { /* gone */ }
  // Only what this script started, by process id, and only while it is still one of them (its folder is in its command).
  const mine = pid => { const line = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout; return line.includes(root) || line.includes(String(port)) || line.includes(binary); };
  for (const signal of ["SIGTERM", "SIGKILL"]) { for (const pid of owned.filter(mine)) try { process.kill(pid, signal); } catch { /* gone */ } await sleep(1000); }
  if (out !== null) {
    writeFileSync(join(out, "screens.txt"), saved.join("\n"));
    for (const [name, body] of replies) writeFileSync(join(out, `${name.replace(/\W+/g, "-")}.json`), JSON.stringify(body, null, 2));
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
if (failure !== null) { console.error(`FAILED: ${failure.message}`); process.exit(1); }
console.log("Direct Chats in the terminal: every step passed.");
