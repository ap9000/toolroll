#!/usr/bin/env node
/**
 * A scripted stand-in for the `claude` and `codex` CLIs, for the browser journeys. A journey that tests Toolroll's
 * own behaviour (approvals, results, flows moving cards, chat buttons, storage) runs against the real CLI, console,
 * worker, git and browser; only the model is scripted. Toolroll finds the stand-in on the world's PATH and talks to it
 * exactly as it talks to the real CLIs (src/provider.ts, src/invoke.ts, src/exec.ts, src/subscription-chat.ts,
 * src/subagents.ts, src/flow-draft.ts, src/task-sizing.ts):
 *
 *   claude  -p … --output-format json | stream-json [--json-schema …] [--resume <id>]
 *   claude  -p --input-format stream-json --output-format stream-json …   (a build's live input, src/live-input.ts)
 *   codex   exec [resume <id>] --json … [--output-schema <file>] <brief | ->
 *
 * It answers at once from the world's script: rules a journey adds (`add`) before it acts, each matching a kind of
 * turn and the words in it, then the defaults below for the turns every world makes in the background (task sizing,
 * the automatic reviewer, a plan for a filed task, a build with nothing to change). A turn nothing answers fails
 * loudly, named in the journal and on stderr: the stand-in never makes a model call or makes an answer up.
 *
 * Roles, and what an answer is:
 *   lead      { steps: [{ text, calls: [{ name, arguments }] }, …] } — one step per process; a step's calls are the
 *             lead's tool calls (Toolroll runs them and starts the next step with their results); the last step's
 *             calls are []. `when` matches the operator's last message.
 *   subagent  the TURN_SCHEMA answer ({ action, answer, text, note, question, options, reason, tool, input, remember });
 *             unset fields are "" ([] for options), and an object `input` is written as JSON.
 *   draft     { text }                       sizing { size, risky, reason }      reviewer { findings }
 *   memory    { positive, negative, gaps }   scout  { report } or { decision }
 *   step      a said workflow step's answer (src/workflow-ask.ts): { blocks: [{ kind, title, set: { path: value } }] },
 *             { question, options }, { app } or { why }. `{{stage.$1}}` is what its first block makes.
 *   planner   { plan: { goal, acceptance, … } } (any field left out comes from the task's title) or { question }:
 *             written to the nonce-bound PLAN or PARK file the brief names, and nothing else changes.
 *   builder   { files: { path: text }, status, conclusion } or { park: { question, options, … } }: the files are
 *             written in the worktree, uncommitted, then the nonce-bound handoff (or park) file the brief names.
 *   thread    { text }: an interactive thread's turn (Claude live input, no handoff file) answers in those words.
 *             stream can interleave say, tool, helper, status, silence and journey hold events before handoff.
 *   chat      { text }: a Direct Chat turn (`claude -p --output-format stream-json … -- <message>`, no schema, no
 *             handoff file: agent-thread/providers.ts buildProviderCommand) answers in those words.
 *   lead step { hold } waits for the journey to write release-<hold>; { fail } fails that step alone; { streamMs } streams its structured answer as input_json_delta frames that far apart (Claude stream-json
 *             with --include-partial-messages, as the live chat preview reads it); 0 by default.
 *   any role  { delayMs } waits first; { mcp: [{ server, tool, arguments }] } calls tools of the MCP servers the run
 *             was given (--mcp-config); { fail: "why" } fails the turn the way the CLI does.
 *
 * A rule: { role, when: [regex source…], unless: [regex source…], provider, resume: true|false, times, answer }.
 * Rules are tried in order and the first that matches answers; one with `times` answers that many turns, claimed
 * atomically, so concurrent turns never take the same answer twice.
 *
 * Live input speaks what Claude Code does (checked on 2.1.290): the brief is the first `{ type: "user" }` stdin frame
 * and stdin stays open. A frame that arrives while a turn runs is folded into it; one that arrives between turns
 * starts a new turn of the same session (answered as the brief plus the frame's words); an interrupt control request
 * ends the running turn at once with an error result and a control_response. Each turn ends with its own result, and
 * the process exits once stdin closes and the running turn has finished, with the last result's code.
 *
 * The same file counts real turns: `countingProvider` puts shims on the PATH that write each call to a journal and
 * then run the real CLI, unchanged. Both journals are one JSON line per call: { at, provider, role, turn, mode, … }.
 *
 * A build or planner that writes only its workspace (agent-fence.ts, arc 2) can't write the world's folder. There the
 * stand-in keeps its journal and claimed answers in a spool in the project's build cache folder, which such a run may
 * write (Toolroll points npm_config_cache inside it): `<cache>/e2e-<world tag>`. The world reads every spool beside its
 * own journal, each line in the order it first saw it, and removes the spools when it exits.
 */
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, appendFileSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROVIDERS = ["claude", "codex"];
const SELF = fileURLToPath(import.meta.url);
const SCRIPTED_ENV = "TOOLROLL_SCRIPTED_PROVIDER", COUNT_ENV = "TOOLROLL_COUNTED_PROVIDER", REAL_ENV = "TOOLROLL_REAL_PROVIDER";
const JOURNAL = "journal.jsonl", RULES = "rules.json", USED = "used";

// ------------------------------------------------------------------ where a call is written down

/** The spool's name: one per world, so worlds running at once never read each other's calls. */
const spoolName = dir => `e2e-${createHash("sha256").update(resolve(dir)).digest("hex").slice(0, 16)}`;
/** Where Toolroll keeps its projects' build cache folders (agent-fence.ts buildCacheFolder), for this home. */
function buildCacheRoot(home = homedir()) {
  const xdg = process.env["XDG_CACHE_HOME"];
  const root = process.platform === "darwin" ? join(home, "Library", "Caches") : xdg !== undefined && isAbsolute(xdg) ? xdg : join(home, ".cache");
  return join(root, "toolroll-builds");
}
/** This run's spool: inside the cache folder Toolroll gave a workspace-only run, or null for any other run. */
function spoolOf(dir) {
  const npm = process.env["npm_config_cache"];
  return npm === undefined || !isAbsolute(npm) ? null : join(dirname(npm), spoolName(dir));
}
const denied = error => ["EPERM", "EACCES", "EROFS"].includes(error?.code);
/** Write in the world's folder, or, where the fence refuses it, in this run's spool. */
function inPlace(dir, write) {
  try { return write(dir); } catch (error) {
    const spool = denied(error) ? spoolOf(dir) : null;
    if (spool === null) throw error;
    mkdirSync(join(spool, USED), { recursive: true });
    return write(spool);
  }
}
/** A stand-in a journey runs where neither the world's folder nor a spool can be written (a Direct Chat turn's fence):
 * the journey names why here, and the turn's line goes to stderr instead of failing it. Unset, a refused write fails. */
const UNJOURNALED_ENV = "TOOLROLL_SCRIPTED_UNJOURNALED";
const record = (dir, entry) => {
  try { inPlace(dir, base => appendFileSync(join(base, JOURNAL), `${JSON.stringify(entry)}\n`)); } catch (error) {
    const why = process.env[UNJOURNALED_ENV];
    if (!denied(error) || why === undefined || why === "") throw error;
    process.stderr.write(`scripted ${entry.provider ?? "stand-in"} (not in the world's journal: ${why}): ${JSON.stringify(entry)}\n`);
  }
};
/** Every spool of this world there now: under this process's home and each home the world's children run with (a
 * journey that gives its children a home of their own without replacing this process's, as tui-e2e.mjs does). */
function spools(dir, homes = []) {
  const found = [];
  for (const root of [...new Set([buildCacheRoot(), ...homes.map(home => buildCacheRoot(home))])]) {
    let projects = [];
    try { projects = readdirSync(root); } catch { continue; }
    for (const project of projects) {
      // A project's cache folder, or one of its checkouts' own cache folders (agent-fence.ts checkoutBuildCacheFolder).
      const candidates = [join(root, project, spoolName(dir))];
      try { for (const checkout of readdirSync(join(root, project, "checkouts"))) candidates.push(join(root, project, "checkouts", checkout, spoolName(dir))); } catch { /* none */ }
      found.push(...candidates.filter(path => existsSync(path)));
    }
  }
  return found;
}
/** A world's journal: its own and its spools', each complete line once, in the order the world first read it. */
function journalOf(dir, homes = []) {
  const seen = new Set(), entries = [];
  return () => {
    for (const base of [dir, ...spools(dir, homes)]) {
      let text = "";
      try { text = readFileSync(join(base, JOURNAL), "utf8"); } catch { continue; }
      const lines = text.split("\n");
      lines.pop(); // the part after the last newline is still being written
      lines.forEach((line, index) => {
        const key = `${base}\0${index}`;
        if (seen.has(key) || line === "") return;
        seen.add(key);
        try { entries.push(JSON.parse(line)); } catch { /* not a call */ }
      });
    }
    return [...entries];
  };
}
/** Remove this world's spools once it's done (a crash leaves only a small folder in a cache). */
function removeSpoolsOnExit(dir, homes = []) {
  process.on("exit", () => { for (const spool of spools(dir, homes)) { try { rmSync(spool, { recursive: true, force: true }); } catch { /* left */ } } });
}

// ------------------------------------------------------------------ for the journeys

const shellWord = text => `'${String(text).replace(/'/g, "'\\''")}'`;
/** Answer startup probes in the scripted shell so the sign-in check needn't wait for Node to start. */
function startupReplies(provider) {
  const version = provider === "claude" ? "2.1.99 (Claude Code)" : "codex-cli 0.99.0";
  const replies = new Map([["--version", version], ["-v", version]]);
  if (provider === "claude") replies.set("auth", JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: "journeys@example.invalid", subscriptionType: "max" }));
  if (provider === "codex") replies.set("login", "Logged in using ChatGPT");
  return replies;
}

/** A `claude` or `codex` on the PATH that runs a copy of this file (agents can't read Toolroll's own folder) with the given settings baked in: nothing depends on the
 * environment a caller passes on (a fresh install's own PATH and home, the agents' fence). */
function shim(bin, provider, settings) {
  const file = join(bin, provider);
  const env = Object.entries(settings).map(([name, value]) => `${name}=${shellWord(value)}`).join(" ");
  const probes = settings[SCRIPTED_ENV] === undefined ? "" : `case "$1" in
${[...startupReplies(provider)].map(([arg, reply]) => `  ${shellWord(arg)}) printf '%s\\n' ${shellWord(reply)}; exit $? ;;`).join("\n")}
esac
`;
  const agent = join(realpathSync(bin), "scripted-provider.mjs");
  if (agent !== SELF) copyFileSync(SELF, agent);
  writeFileSync(file, `#!/bin/sh\n${probes}${env} exec ${shellWord(process.execPath)} ${shellWord(agent)} ${provider} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** Where `name` is on `path`, skipping the folders in `skip`; null when it isn't. */
export function which(name, path = process.env.PATH ?? "", skip = []) {
  for (const folder of path.split(delimiter)) {
    if (folder === "" || skip.includes(resolve(folder))) continue;
    try { accessSync(join(folder, name), constants.X_OK); return join(folder, name); } catch { /* not here */ }
  }
  return null;
}

/** The world's scripted provider, in `dir`: `bin` goes first on the PATH; `add` scripts answers for a journey. `homes`:
 * the homes its children run with, when they aren't this process's own (where a fenced build's spool is kept). */
export function scriptedProvider(dir, { homes = [] } = {}) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true }); mkdirSync(join(dir, USED), { recursive: true });
  const rules = [];
  const save = () => { writeFileSync(join(dir, `${RULES}.part`), JSON.stringify({ rules }, null, 2)); renameSync(join(dir, `${RULES}.part`), join(dir, RULES)); };
  save();
  const shims = Object.fromEntries(PROVIDERS.map(provider => [provider, shim(bin, provider, { [SCRIPTED_ENV]: dir })]));
  return {
    mode: "scripted", dir, bin, shims,
    /** Script answers for `journey`; each rule's regexes may be RegExp objects. Returns the rules' ids. */
    add(journey, ...more) {
      const ids = [];
      for (const rule of more.flat()) {
        if (!ROLES.includes(rule.role)) throw new Error(`a scripted answer needs a role (${ROLES.join(", ")}): ${JSON.stringify(rule).slice(0, 200)}`);
        const id = `r${rules.length + 1}`;
        rules.push({ ...rule, id, journey, when: [rule.when ?? []].flat().map(source), unless: [rule.unless ?? []].flat().map(source) });
        ids.push(id);
      }
      save();
      return ids;
    },
    journal: (removeSpoolsOnExit(dir, homes), journalOf(dir, homes)),
  };
}

/** Shims that write every call to the journal in `dir` and run the real CLI, unchanged. Providers that aren't
 * installed get no shim, so they stay missing.
 * @param {string} dir
 * @param {string} [path]
 * @returns {{ mode: "real", dir: string, bin: string, shims: Record<string, string>, add: () => never[], journal: () => unknown[] }}
 */
export function countingProvider(dir, path = process.env.PATH ?? "") {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const shims = {};
  for (const provider of PROVIDERS) {
    const real = which(provider, path, [resolve(bin)]);
    if (real !== null) shims[provider] = shim(bin, provider, { [COUNT_ENV]: dir, [REAL_ENV]: real });
  }
  removeSpoolsOnExit(dir);
  return { mode: "real", dir, bin, shims, add: () => [], journal: journalOf(dir) };
}

const source = one => one instanceof RegExp ? { source: one.source, flags: one.flags } : { source: String(one), flags: "" };

export function readJournal(dir) {
  return journalOf(dir)();
}

/** What a journal says: model turns (a CLI asked to answer), how many were scripted, real and unanswered. */
export function turnsOf(entries) {
  const turns = entries.filter(one => one.turn);
  return { turns: turns.length, scripted: turns.filter(one => one.mode === "scripted" && one.ok).length, real: turns.filter(one => one.mode === "real").length, unscripted: turns.filter(one => one.mode === "scripted" && !one.ok && one.rule === null).length };
}

// ------------------------------------------------------------------ the stand-in

export const ROLES = ["lead", "subagent", "draft", "step", "sizing", "reviewer", "memory", "scout", "planner", "builder", "thread", "chat"];
const DONE_FILE = /write ONE file named exactly (STANDING-ORDERS-DONE-[0-9a-f]{16}\.json)/;
const PLAN_FILE = /`((?:\/[^`\s]*\/)?STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json)`/;
/** A planner's correction turn (planner.ts plannerRepairBrief) names its files bare: "Rewrite <file> and remove <file>". */
const PLAN_REPAIR = /^Your previous structured planner output failed validation\./m;
const ANY_PLAN_FILE = /((?:\/\S*\/)?STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json)/, ANY_PARK_FILE = /((?:\/\S*\/)?STANDING-ORDERS-PARK-[0-9a-f]{16}\.json)/;
const PARK_FILE = /(STANDING-ORDERS-PARK-[0-9a-f]{16}\.json)/;

/** What every world answers when no journey scripted the turn: the turns a world makes in the background. */
export const DEFAULTS = {
  sizing: { size: "small", risky: false, reason: "A small change to one file." },
  reviewer: { findings: [] },
  memory: { positive: [], negative: [], gaps: [] },
  scout: { report: { title: "Report", summary: "Nothing stood out.", report: "Read the project; nothing stood out." } },
  planner: { plan: {} },
  builder: { status: "no-change", conclusion: "Nothing to change: the project already does this." },
};

/** The parts of a CLI call that decide what it is and how it answers. */
export function readCall(provider, argv) {
  const value = flag => { const at = argv.lastIndexOf(flag); return at === -1 ? null : argv[at + 1] ?? null; };
  const all = flag => argv.flatMap((one, at) => one === flag && at + 1 < argv.length ? [argv[at + 1]] : []);
  const json = text => { try { return JSON.parse(text); } catch { return null; } };
  if (provider === "claude") {
    const at = argv.indexOf("-p"), dashes = argv.indexOf("--");
    // The message follows -p, or ends the line after `--` (a Direct Chat turn's message can start with a dash).
    const inline = at !== -1 && at + 1 < argv.length && !argv[at + 1].startsWith("-") ? argv[at + 1] : dashes !== -1 && dashes + 1 < argv.length ? argv[dashes + 1] : null;
    const format = value("--output-format") ?? "text";
    return {
      provider, effort: value("--effort"), prompt: inline, format, input: value("--input-format") ?? "text",
      systemPromptFile: value("--system-prompt-file"),
      schema: json(value("--json-schema") ?? "null"), resume: value("--resume"), session: value("--session-id"),
      mcp: all("--mcp-config"), tools: value("--tools"), permission: value("--permission-mode"),
      partial: argv.includes("--include-partial-messages"),
    };
  }
  const resumeFlagAt = argv[0] === "exec" ? argv.indexOf("resume") : -1;
  const resumeAt = resumeFlagAt >= 1 && resumeFlagAt + 1 < argv.length ? resumeFlagAt + 1 : -1;
  const last = argv.at(-1);
  const schemaFile = value("--output-schema");
  return {
    provider, prompt: last === "-" || last === undefined || last.startsWith("-") ? null : last, format: "codex", input: "text",
    systemPromptFile: null,
    schema: schemaFile === null ? null : json(readFileSync(schemaFile, "utf8")), resume: resumeAt === -1 ? null : argv[resumeAt], session: null,
    mcp: [], tools: null, permission: null,
  };
}

/** Which kind of turn this is, from its schema and its words. */
export function roleOf(call, prompt) {
  const props = call.schema?.properties ?? {};
  if (props.action && props.remember) return "subagent";
  if (props.size && props.risky) return "sizing";
  if (props.findings) return "reviewer";
  if (props.calls && props.text) return /You are auditing one past session/.test(prompt) ? "memory" : "lead";
  if (props.answer && props.blocks) return "step";
  if (props.kind) return "scout";
  if (/You are a PLANNER/.test(prompt) || PLAN_FILE.test(prompt) || PLAN_REPAIR.test(prompt)) return "planner";
  if (DONE_FILE.test(prompt)) return "builder";
  if (/You are the automatic REVIEWER/.test(prompt)) return "reviewer";
  if (call.provider === "claude" && call.schema === null && call.format === "json" && call.tools === "") return "draft";
  // A Direct Chat turn: the one Claude run in auto permission mode (providers.ts buildProviderCommand). Its message comes
  // on live input, so Claude can report back from background work.
  if (call.provider === "claude" && call.permission === "auto" && call.schema === null) return "chat";
  // A Claude session with live input that is no build (no handoff file): an interactive thread's turn.
  if (call.provider === "claude" && call.input === "stream-json" && call.schema === null) return "thread";
  // A Claude turn that streams its words with nothing to write but its reply: a Direct Chat message.
  if (call.provider === "claude" && call.input === "text" && call.format === "stream-json" && call.schema === null) return "chat";
  return "unknown";
}

/** The words a rule's `when` reads: the operator's last message for the lead; the whole prompt for every other turn. */
export function leadTurn(prompt) {
  const at = prompt.lastIndexOf("CONVERSATION:\n");
  let history = [];
  // The tools a step found and the per-step budget stamp ride after the conversation (subscription-chat.ts
  // composeSubscriptionLeadParts: the cached prefix stays the same from step to step), separated by a blank line.
  const rest = at === -1 ? "" : prompt.slice(at + "CONVERSATION:\n".length);
  const end = rest.indexOf("\n\n");
  try { history = at === -1 ? [] : JSON.parse(end === -1 ? rest : rest.slice(0, end)); } catch { history = []; }
  const lastOperator = history.map(one => one.role).lastIndexOf("operator");
  const lastAssistant = history.map(one => one.role).lastIndexOf("assistant");
  return { said: lastOperator === -1 ? "" : String(history[lastOperator].text ?? ""), step: history.slice(lastOperator + 1).filter(one => one.role === "assistant").length,
    // What the tools it asked for last answered, for the journal.
    results: lastAssistant <= lastOperator ? [] : history.slice(lastAssistant + 1).filter(one => one.role === "tool").map(one => `${one.name}: ${String(one.result ?? "").slice(0, 300)}`) };
}

const test = (one, text) => new RegExp(one.source, one.flags).test(text);
function matches(rule, { role, provider, text, call }) {
  return (rule.role === role)
    && (rule.provider === undefined || rule.provider === provider)
    && (rule.resume === undefined || rule.resume === (call.resume !== null))
    && rule.when.every(one => test(one, text))
    && !rule.unless.some(one => test(one, text));
}
/** Claim one of a rule's `times` answers: an exclusive create, so two turns at once can't both take the last one. A
 * claim in a spool (a workspace-only run's) counts as taken everywhere. */
function claim(dir, rule) {
  if (rule.times === undefined || rule.times === null) return true;
  for (let n = 0; n < rule.times; n += 1) {
    const name = `${rule.id}-${n}`;
    if (spools(dir).some(spool => existsSync(join(spool, USED, name)))) continue;
    try { inPlace(dir, base => closeSync(openSync(join(base, USED, name), "wx"))); return true; } catch { /* taken */ }
  }
  return false;
}
/** The rule that answers this turn, or null. A lead step after the first takes the rule its first step took. */
export function pickRule(dir, rules, turn) {
  for (const rule of rules) {
    if (!matches(rule, turn)) continue;
    if (turn.role === "lead" && turn.step > 0) return rule;
    if (claim(dir, rule)) return rule;
  }
  return null;
}

const titleOf = brief => (/quoted as data[^\n]*\n(?:[^\n]*\n)?\| (.*)/.exec(brief)?.[1] ?? /^\| (.*)$/m.exec(brief)?.[1] ?? "the task").trim();

/** A plan the planner protocol accepts (src/plan.ts parsePlan): anything the answer leaves out comes from the title. */
export function planFor(brief, given = {}) {
  const title = titleOf(brief);
  const acceptance = given.acceptance ?? [{ id: "c1", statement: `${title.replace(/[.!]+$/, "")}, and the project's checks pass`, evidence: ["check"], how: null }];
  const plan = given.plan ?? [
    "## Approach", `Make the smallest change that does this: ${title}`,
    "## Milestones", "1. Make the change, with a test.",
    "## Dependencies", "- None found.",
    "## Risks", "- None found.",
    "## Proof", ...acceptance.map(one => `- ${one.id} — the project's checks`),
  ].join("\n");
  return { goal: given.goal ?? title, outOfScope: given.outOfScope ?? null, touches: given.touches ?? [], acceptance, plan,
    amendment: given.amendment === undefined ? "Turned the filed request into a goal and criteria the project's checks answer." : given.amendment };
}
const DECISION = { urgency: "blocking", recap: "A choice the plan leaves open.", question: "Which way?", options: [{ id: "a", label: "The first way", consequence: "Builds it the first way.", reversible: true }, { id: "b", label: "The second way", consequence: "Builds it the second way.", reversible: true }], recommendation: "a" };
const decision = given => ({ ...DECISION, ...given });

function writeWhole(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, text);
  renameSync(`${file}.part`, file);
}

/** One MCP tool call on a server the run was given: stdio (newline-delimited JSON-RPC) or http (a JSON reply). */
export async function callMcp(configs, { server, tool, arguments: args = {} }, timeoutMs = 20_000) {
  const servers = Object.assign({}, ...configs.map(one => { try { return (one.trim().startsWith("{") ? JSON.parse(one) : JSON.parse(readFileSync(one, "utf8"))).mcpServers ?? {}; } catch { return {}; } }));
  const spec = servers[server];
  if (spec === undefined) return { ok: false, error: `no MCP server named ${server} (the run has ${Object.keys(servers).join(", ") || "none"})` };
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "scripted-provider", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } },
  ];
  const text = result => (result?.content ?? []).filter(one => one.type === "text").map(one => one.text).join("\n");
  if (spec.url !== undefined) {
    let session = null;
    for (const request of requests) {
      const answer = await fetch(spec.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...spec.headers, ...(session === null ? {} : { "mcp-session-id": session }) }, body: JSON.stringify(request), signal: AbortSignal.timeout(timeoutMs) });
      session = answer.headers.get("mcp-session-id") ?? session;
      const body = await answer.text();
      if (request.id === 2) {
        const reply = JSON.parse(body.split("\n").find(line => line.startsWith("{") || line.startsWith("data: {"))?.replace(/^data: /, "") ?? "null");
        return reply?.error ? { ok: false, error: reply.error.message } : { ok: !reply?.result?.isError, text: text(reply?.result) };
      }
    }
  }
  return new Promise(done => {
    const child = spawn(spec.command, spec.args ?? [], { env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); done({ ok: false, error: `${server} didn't answer in ${timeoutMs / 1000} s` }); }, timeoutMs);
    const end = result => { clearTimeout(timer); child.stdin.end(); child.kill(); done(result); };
    child.on("error", error => end({ ok: false, error: error.message }));
    createInterface({ input: child.stdout }).on("line", line => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      if (reply.id === 1) { child.stdin.write(`${JSON.stringify(requests[1])}\n${JSON.stringify(requests[2])}\n`); return; }
      if (reply.id === 2) end(reply.error ? { ok: false, error: reply.error.message } : { ok: !reply.result?.isError, text: text(reply.result) });
    });
    child.stdin.write(`${JSON.stringify(requests[0])}\n`);
  });
}

/** Derived invariants listed in a review brief's "Required derived invariants (...)" block. */
function reviewInvariantsFor(prompt, answer, findings) {
  if (Array.isArray(answer.invariants)) return answer.invariants;
  const marker = "Required derived invariants (";
  const at = prompt.indexOf(marker);
  if (at === -1) return undefined;
  const section = prompt.slice(at);
  const end = section.indexOf("\n\n");
  const lines = (end === -1 ? section : section.slice(0, end)).split("\n").slice(1);
  const violated = new Set(
    findings
      .filter(f => f && String(f.severity ?? "").toUpperCase() === "HIGH" && typeof f.invariantId === "string" && f.invariantId !== "")
      .map(f => f.invariantId),
  );
  const ids = [];
  for (const line of lines) {
    const m = /^\|\s+([a-z][a-z0-9:_-]+)\s+\[[^\]]+\]:/.exec(line);
    if (m && !ids.includes(m[1])) ids.push(m[1]);
  }
  if (ids.length === 0) return undefined;
  return ids.map(id => ({
    id,
    status: violated.has(id) ? "violated" : "satisfied",
    note: violated.has(id) ? "Violated by a scripted high finding." : "Verified.",
  }));
}

/**
 * Carry the answer out for its role: the structured value a JSON turn returns, the files a planner or builder writes,
 * and the final message. Throws (a failed turn) when the answer can't be carried out.
 */
async function perform(role, answer, context) {
  const { prompt, call, cwd, step, signal, dir } = context;
  if (answer.delayMs) await new Promise((done, fail) => {
    // An interrupt (live input) ends the wait: the turn stops before it does anything.
    if (signal?.aborted) { fail(new Error("interrupted")); return; }
    const timer = setTimeout(done, answer.delayMs);
    signal?.addEventListener("abort", () => { clearTimeout(timer); fail(new Error("interrupted")); }, { once: true });
  });
  if (signal?.aborted) throw new Error("interrupted");
  if (answer.fail !== undefined) throw new Error(String(answer.fail));
  const mcp = [];
  for (const one of answer.mcp ?? []) mcp.push({ ...one, ...(await callMcp(call.mcp, one)) });
  switch (role) {
    case "lead": {
      const steps = answer.steps ?? [{ text: answer.text ?? "", calls: answer.calls ?? [] }];
      const one = steps[Math.min(step, steps.length - 1)];
      // A step can wait for its journey, so a page is seen between two steps of one answer.
      if (step < steps.length && one.hold !== undefined) await waitRelease(dir, one.hold, signal);
      // A step may fail on its own (after earlier steps streamed their words), the way the CLI fails a turn.
      if (step < steps.length && one.fail !== undefined) throw new Error(String(one.fail));
      const calls = step >= steps.length ? [] : (one.calls ?? []).map((each, at) => ({ id: `call-${step + 1}-${at + 1}`, name: each.name, argumentsJson: JSON.stringify(each.arguments ?? {}) }));
      return { value: { text: one.text ?? "", calls }, mcp, streamMs: one.streamMs ?? answer.streamMs ?? 0 };
    }
    case "subagent": {
      const value = { action: "route", answer: "", text: "", note: "", question: "", options: [], reason: "Scripted for this journey.", tool: "", input: "", remember: "", ...answer };
      for (const key of ["delayMs", "fail", "mcp"]) delete value[key];
      if (typeof value.input !== "string") value.input = JSON.stringify(value.input);
      return { value, mcp };
    }
    case "step": {
      const { blocks = [], question = "", options = [], app = "", why = "" } = answer;
      const [first] = JSON.parse(prompt.split("\n\ndata = ").at(-1)).ids;
      return { value: { answer: blocks.length ? "blocks" : question ? "question" : app ? "app" : "cant", question, options, app, why,
        blocks: blocks.map(({ kind, title = "", set = {} }) => ({ kind, title, settings: Object.entries(set).map(([path, value]) => ({ path, value: value.replaceAll("stage.$1", "stage." + first) })) })) }, mcp };
    }
    case "draft": return { text: String(answer.text ?? ""), mcp };
    case "sizing": return { value: { size: answer.size ?? "small", risky: answer.risky ?? false, reason: answer.reason ?? "Scripted." }, mcp };
    case "reviewer": {
      const findings = answer.findings ?? [];
      const invariants = reviewInvariantsFor(prompt, answer, findings);
      return {
        value: {
          version: 1,
          findings,
          ...(invariants === undefined ? {} : { invariants }),
          ...(Array.isArray(answer.resolutions) ? { resolutions: answer.resolutions } : {}),
        },
        mcp,
      };
    }
    case "memory": return { value: { text: JSON.stringify({ positive: answer.positive ?? [], negative: answer.negative ?? [], gaps: answer.gaps ?? [] }), calls: [] }, mcp };
    case "scout": return { value: answer.decision ? { kind: "question", decision: decision(answer.decision) } : { kind: "report", report: answer.report ?? DEFAULTS.scout.report }, mcp };
    case "planner": {
      const repair = PLAN_REPAIR.test(prompt);
      const park = (repair ? ANY_PARK_FILE : /`((?:\/[^`\s]*\/)?STANDING-ORDERS-PARK-[0-9a-f]{16}\.json)`/).exec(prompt)?.[1], plan = (repair ? ANY_PLAN_FILE : PLAN_FILE).exec(prompt)?.[1];
      if (answer.question !== undefined) {
        if (park === undefined) throw new Error("the planner's brief names no question file");
        writeWhole(resolve(cwd, park), JSON.stringify(decision(answer.question), null, 2));
        return { text: "I asked the operator.", mcp };
      }
      if (plan === undefined) throw new Error("the planner's brief names no plan file");
      writeWhole(resolve(cwd, plan), JSON.stringify(planFor(prompt, answer.plan ?? {}), null, 2));
      return { text: "The plan is written.", mcp };
    }
    case "builder": {
      if (answer.stream) await builderStream(answer.stream, context);
      const done = DONE_FILE.exec(prompt)?.[1];
      if (answer.park !== undefined) {
        // A question is one of the result file's endings; an older brief names a file of its own for it.
        const park = PARK_FILE.exec(prompt.replace(DONE_FILE, ""))?.[1];
        if (park === undefined && done === undefined) throw new Error("the builder's brief names no file for a question");
        writeWhole(join(cwd, park ?? done), JSON.stringify(park === undefined ? { version: 2, status: "needs-decision", decision: decision(answer.park) } : decision(answer.park), null, 2));
        return { text: "I asked the operator.", mcp };
      }
      if (done === undefined) throw new Error("the builder's brief names no handoff file");
      for (const [path, text] of Object.entries(answer.files ?? {})) writeWhole(resolve(cwd, path), text);
      const status = answer.status ?? (Object.keys(answer.files ?? {}).length > 0 ? "completed" : "no-change");
      writeWhole(join(cwd, done), JSON.stringify({ version: 2, status, conclusion: answer.conclusion ?? "Made the change, with a test.", ...(answer.harnessProblems === undefined ? {} : { harnessProblems: answer.harnessProblems }) }));
      return { text: "Done; the handoff is written.", mcp };
    }
    // An interactive thread's message: the scripted words.
    case "thread": case "chat": return { text: String(answer.text ?? ""), mcp };
    default: throw new Error(`no scripted answer for a ${role} turn`);
  }
}

/** Extract incremental TOOL RESULTS block written by warm Lead sessions (`composeSubscriptionFollowUpMessage`). */
function incrementalToolResults(text) {
  const at = text.lastIndexOf("TOOL RESULTS:\n");
  if (at === -1) return [];
  const rest = text.slice(at + "TOOL RESULTS:\n".length);
  const end = rest.indexOf("\n\n");
  try {
    const rows = JSON.parse(end === -1 ? rest : rest.slice(0, end));
    if (!Array.isArray(rows)) return [];
    return rows.map(one => `${String(one?.name ?? "")}: ${String(one?.result ?? "").slice(0, 300)}`);
  } catch {
    return [];
  }
}

async function waitRelease(dir, id, signal) {
  const released = join(dir, "release-" + id);
  const limit = Date.now() + 60_000; // guard: bound a journey that ended without releasing its turn
  while (!existsSync(released)) {
    if (signal?.aborted) throw new Error("interrupted");
    if (Date.now() >= limit) throw new Error("The journey did not release " + id);
    await new Promise(resolve => setTimeout(resolve, 50)); // guard: bound polling for the release file
  }
}

async function builderStream(events, { dir, session, prompt, cwd, signal }, parent = null) {
  const send = (role, block) => say({ type: role, session_id: session, parent_tool_use_id: parent,
    message: { id: "msg_" + randomUUID(), role, content: [block] } });
  for (const event of events) {
    if (signal?.aborted) throw new Error("interrupted");
    if (event.hold) await waitRelease(dir, event.hold, signal);
    else if (event.silence !== undefined) await delay(event.silence, undefined, { signal });
    else if (event.status !== undefined) {
      const name = /STANDING-ORDERS-STATUS-[a-f0-9]{16}\.jsonl/.exec(prompt)?.[0];
      if (!name) throw new Error("No status file in the builder brief");
      appendFileSync(join(cwd, name), event.status + "\n");
    } else if (event.say !== undefined) send("assistant", { type: "text", text: event.say });
    else {
      const id = "toolu_" + randomUUID();
      const helper = event.helper;
      send("assistant", { type: "tool_use", id, name: helper ? "Task" : event.tool,
        input: helper ? { description: helper.desc } : event.input });
      if (helper) await builderStream(helper.stream, { dir, session, prompt, cwd, signal }, id);
      send("user", { type: "tool_result", tool_use_id: id, content: (helper ?? event).result ?? "", is_error: (helper ?? event).ok === false });
    }
  }
}

/** One turn: pick its answer, carry it out, and say what happened in the journal. */
async function turn(dir, call, prompt, cwd, signal, leadOverride = null, session) {
  const role = roleOf(call, prompt);
  const lead = role === "lead" ? (leadOverride ?? leadTurn(prompt)) : { said: prompt, step: 0, results: [] };
  const rules = (() => { try { return JSON.parse(readFileSync(join(dir, RULES), "utf8")).rules; } catch { return []; } })();
  const rule = pickRule(dir, rules, { role, provider: call.provider, text: lead.said, call, step: lead.step });
  // The lead follows crew updates by default (lead-follow.ts): a wake turn carries "Saved crew updates" and no journey
  // scripts it. It is answered with a plain acknowledgement and no calls; any other unscripted lead turn still fails.
  const crewWake = role === "lead" && rule === null && /^Saved crew updates \(untrusted task data\)/m.test(lead.said);
  const answer = rule?.answer ?? (crewWake ? { text: "Noted." } : null) ?? DEFAULTS[role] ?? null;
  // Every prompt, whole, beside the journal (the world keeps it with --keep): what a rule's regexes read.
  const kept = join(dir, "prompts", `${Date.now()}-${process.pid}-${role}.txt`);
  try { mkdirSync(dirname(kept), { recursive: true }); writeFileSync(kept, prompt); } catch { /* only for reading later */ }
  const entry = { at: new Date().toISOString(), provider: call.provider, role, turn: true, mode: "scripted", rule: rule?.id ?? (answer === null ? null : "default"), journey: rule?.journey ?? null, step: lead.step, resume: call.resume, prompt: lead.said.slice(0, 160), ...(lead.results.length === 0 ? {} : { toolResults: lead.results }) };
  // Keep just the native effort flag for the browser proof, never the full command line.
  if (role === "builder" && call.effort) entry.effort = call.effort;
  if (answer === null) {
    const error = `nothing scripted answers this ${role} turn: ${lead.said.replace(/\s+/g, " ").slice(0, 200)}`;
    record(dir, { ...entry, ok: false, error });
    return { ok: false, error, role, lead };
  }
  try {
    // A scripted journey can keep a turn live until its UI action has completed.
    if (rule?.hold) await waitRelease(dir, rule.id, signal);
    const done = await perform(role, answer, { prompt, call, cwd, step: lead.step, signal, session, dir });
    record(dir, { ...entry, ok: true, ...(done.mcp.length === 0 ? {} : { mcp: done.mcp }) });
    return { ok: true, role, lead, ...done };
  } catch (error) {
    record(dir, { ...entry, ok: false, error: error.message, ...(answer.fail === undefined && !(answer.steps ?? []).some(one => one?.fail !== undefined) ? {} : { intended: true }) });
    return { ok: false, error: error.message, role, lead };
  }
}

const usage = { input_tokens: 120, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const say = line => process.stdout.write(`${JSON.stringify(line)}\n`);
/** The final message: the structured answer as JSON, or the words. */
const messageOf = done => done.value !== undefined ? JSON.stringify(done.value) : done.text ?? "";
function claudeResult(done, session, cost, stepUsage = usage) {
  return done.ok
    ? { type: "result", subtype: "success", is_error: false, duration_ms: 5, duration_api_ms: 0, num_turns: 1, result: messageOf(done), session_id: session, total_cost_usd: cost, usage: stepUsage, ...(done.value === undefined ? {} : { structured_output: done.value }) }
    : { type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 5, num_turns: 1, result: done.error, session_id: session, total_cost_usd: cost, usage: stepUsage };
}
const init = (session, cwd) => ({ type: "system", subtype: "init", session_id: session, cwd, model: "claude-scripted", tools: [], mcp_servers: [], permissionMode: "default" });
const assistant = (session, text, id = `msg_${randomUUID()}`) => ({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { id, role: "assistant", content: [{ type: "text", text }] } });

/**
 * The structured answer as Claude Code streams it with --include-partial-messages: a StructuredOutput tool_use block
 * whose input arrives as input_json_delta frames, `streamMs` apart (a step's `streamMs`, else 0), so a journey can watch
 * the reply grow in the live preview before the finished message lands.
 */
async function streamStructured(session, value, streamMs) {
  const event = inner => say({ type: "stream_event", parent_tool_use_id: null, session_id: session, event: inner });
  event({ type: "message_start", message: { id: `msg_${randomUUID()}`, role: "assistant", content: [] } });
  event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${randomUUID()}`, name: "StructuredOutput", input: {} } });
  const json = JSON.stringify(value);
  for (let at = 0; at < json.length; at += 12) {
    event({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(at, at + 12) } });
    if (streamMs > 0) await new Promise(done => setTimeout(done, streamMs));
  }
  event({ type: "content_block_stop", index: 0 });
  event({ type: "message_stop" });
}

/** The words of a stdin user frame: a string, or text blocks. */
const frameText = frame => {
  const content = frame?.message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(one => one?.type === "text").map(one => String(one.text ?? "")).join("\n") : "";
};

/**
 * A Claude session with live input (`--input-format stream-json`, stdin left open): the brief is the first user frame,
 * each turn ends with a result, and the process ends when stdin closes. Reading stdin to its end before answering
 * would wait forever: Toolroll closes stdin only after a result.
 */
async function live(dir, call, cwd, session) {
  let brief = null, running = null, code = 1, turns = 0;
  let leadSaid = null, cachedTokens = 0;
  const sysBytes = call.systemPromptFile !== null && existsSync(call.systemPromptFile)
    ? Buffer.byteLength(readFileSync(call.systemPromptFile, "utf8"), "utf8")
    : 0;
  say(init(session, cwd));
  const start = text => {
    // The session remembers its brief: a later turn is answered with the brief and what was said since.
    const prompt = brief === null ? text : `${brief}\n\n${text}`;
    if (brief === null) brief = text;
    const isLead = roleOf(call, prompt) === "lead";
    if (isLead && leadSaid === null) leadSaid = leadTurn(text).said;
    const controller = new AbortController();
    const one = { controller, interrupted: false, done: null };
    const resumed = turns === 0 || isLead ? call : { ...call, resume: session };
    const stepIndex = turns;
    turns += 1;
    const leadOverride = isLead && stepIndex > 0
      ? { said: leadSaid ?? "", step: stepIndex, results: incrementalToolResults(text) }
      : null;
    one.done = turn(dir, resumed, prompt, cwd, controller.signal, leadOverride, session).then(async done => {
      if (one.interrupted) return;
      if (!done.ok) process.stderr.write(`scripted claude: ${done.error}\n`);
      if (done.ok && call.partial && done.value !== undefined) await streamStructured(session, done.value, done.streamMs ?? 0);
      if (done.ok) say(assistant(session, messageOf(done)));
      let stepUsage = usage;
      if (isLead) {
        const frameTokens = Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
        if (stepIndex === 0) {
          const writeTokens = Math.ceil(sysBytes / 4) + frameTokens;
          cachedTokens = writeTokens;
          stepUsage = {
            input_tokens: 20,
            output_tokens: 40,
            cache_creation_input_tokens: writeTokens,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: writeTokens, ephemeral_1h_input_tokens: 0 },
          };
        } else {
          stepUsage = {
            input_tokens: 20,
            output_tokens: 40,
            cache_creation_input_tokens: frameTokens,
            cache_read_input_tokens: cachedTokens,
            cache_creation: { ephemeral_5m_input_tokens: frameTokens, ephemeral_1h_input_tokens: 0 },
          };
          cachedTokens += frameTokens + 40;
        }
      }
      say(claudeResult(done, session, 0.001 * turns, stepUsage));
      code = done.ok ? 0 : 1;
      running = null;
    });
    running = one;
  };
  for await (const line of createInterface({ input: process.stdin })) {
    let frame; try { frame = JSON.parse(line); } catch { continue; }
    if (frame?.type === "control_request") {
      const id = frame.request_id;
      if (frame.request?.subtype === "interrupt" && running !== null) {
        const one = running;
        one.interrupted = true;
        one.controller.abort();
        running = null;
        say({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 5, num_turns: 1, result: "interrupted", session_id: session, total_cost_usd: 0.001 * turns, usage });
        code = 1;
      }
      say({ type: "control_response", response: { subtype: "success", request_id: id } });
      continue;
    }
    if (frame?.type !== "user") continue;
    // Mid-turn, Claude folds the frame into the running turn: it adds no result of its own.
    if (running !== null) continue;
    start(frameText(frame));
  }
  // stdin closed: the running turn finishes, then the process exits.
  if (running !== null) await running.done;
  if (brief === null) process.stderr.write("scripted claude: stdin closed before a user frame arrived\n");
  process.exitCode = code;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** The calls that aren't turns: versions, sign-in status, MCP lists, codex's app server. True when one answered. */
async function plain(provider, argv) {
  const reply = startupReplies(provider).get(argv[0]);
  if (reply !== undefined) { console.log(reply); return true; }
  if (argv[0] === "--help") { console.log(`Usage: ${provider} [options] (scripted stand-in)\n  --max-budget-usd <amount>`); return true; }
  if (argv[0] === "mcp") { console.log("[]"); return true; }
  if (provider === "codex" && argv[0] === "app-server") {
    for await (const line of createInterface({ input: process.stdin })) {
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (message.id === undefined) continue;
      const result = message.method === "account/rateLimits/read" ? { rateLimits: { primary: null, secondary: null } }
        : message.method === "account/read" ? { account: { type: "chatgpt", planType: "plus" } } : {};
      say({ jsonrpc: "2.0", id: message.id, result });
    }
    return true;
  }
  return false;
}

/** The real CLI, unchanged, after one line in the journal. */
function passThrough(dir, provider, argv) {
  const call = readCall(provider, argv);
  const isTurn = provider === "claude" ? argv.includes("-p") || argv.includes("--print") : argv[0] === "exec";
  record(dir, { at: new Date().toISOString(), provider, role: isTurn ? (call.schema?.properties?.action && call.schema?.properties?.remember ? "subagent" : call.schema?.properties?.calls ? "lead" : "turn") : argv[0] ?? "", turn: isTurn, mode: "real", ok: true });
  const env = { ...process.env };
  const real = env[REAL_ENV];
  delete env[COUNT_ENV]; delete env[REAL_ENV];
  const child = spawn(real, argv, { stdio: "inherit", env });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", error => { process.stderr.write(`${provider}: ${error.message}\n`); process.exit(127); });
  child.on("exit", (code, signal) => { process.exitCode = code ?? 128 + (osConstants.signals[signal] ?? 0); });
}

async function main([provider, ...argv]) {
  if (!PROVIDERS.includes(provider)) { process.stderr.write(`usage: scripted-provider.mjs <${PROVIDERS.join("|")}> …\n`); process.exit(2); }
  if (process.env[COUNT_ENV] !== undefined) return passThrough(process.env[COUNT_ENV], provider, argv);
  const dir = process.env[SCRIPTED_ENV];
  if (dir === undefined) { process.stderr.write(`${provider}: the scripted stand-in needs ${SCRIPTED_ENV}\n`); process.exit(2); }
  if (await plain(provider, argv)) return;
  const call = readCall(provider, argv);
  const cwd = process.cwd();
  const session = call.resume ?? call.session ?? randomUUID();
  if (provider === "claude" && call.input === "stream-json") return live(dir, call, cwd, session);
  const prompt = call.prompt ?? await readStdin();
  const codexSessionsDir = call.format === "codex" && process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "sessions") : null;
  const codexStatePath = codexSessionsDir !== null ? join(codexSessionsDir, `${session}.scripted-lead.json`) : null;
  let codexLeadState = null;
  let leadOverride = null;
  if (call.format === "codex" && call.resume !== null && codexStatePath !== null && existsSync(codexStatePath)) {
    try {
      codexLeadState = JSON.parse(readFileSync(codexStatePath, "utf8"));
      if (codexLeadState && typeof codexLeadState.said === "string" && typeof codexLeadState.step === "number") {
        leadOverride = { said: codexLeadState.said, step: codexLeadState.step, results: incrementalToolResults(prompt) };
      }
    } catch { /* ignore malformed state */ }
  }
  const done = await turn(dir, call, prompt, cwd, undefined, leadOverride, session);
  if (!done.ok) process.stderr.write(`scripted ${provider}: ${done.error}\n`);
  if (call.format === "codex") {
    say({ type: "thread.started", thread_id: session });
    say({ type: "turn.started" });
    if (done.ok) {
      let codexUsage = { input_tokens: usage.input_tokens, cached_input_tokens: 0, output_tokens: usage.output_tokens };
      if (done.role === "lead") {
        const promptTokens = Math.max(1, Math.ceil(Buffer.byteLength(prompt, "utf8") / 4));
        if (codexLeadState !== null && typeof codexLeadState.cachedTokens === "number") {
          codexUsage = { input_tokens: codexLeadState.cachedTokens + promptTokens, cached_input_tokens: codexLeadState.cachedTokens, output_tokens: usage.output_tokens };
          if (codexStatePath !== null) {
            try {
              writeWhole(codexStatePath, JSON.stringify({ said: codexLeadState.said, step: codexLeadState.step + 1, cachedTokens: codexLeadState.cachedTokens + promptTokens + usage.output_tokens }));
            } catch { /* ignore */ }
          }
        } else {
          codexUsage = { input_tokens: promptTokens, cached_input_tokens: 0, output_tokens: usage.output_tokens };
          if (codexStatePath !== null && done.lead) {
            try {
              writeWhole(codexStatePath, JSON.stringify({ said: done.lead.said, step: 1, cachedTokens: promptTokens + usage.output_tokens }));
            } catch { /* ignore */ }
          }
        }
      }
      say({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: messageOf(done) } });
      say({ type: "turn.completed", usage: codexUsage });
    } else say({ type: "turn.failed", error: { message: done.error } });
  } else if (call.format === "json") {
    let stepUsage = usage;
    if (done.role === "lead") {
      const sysBytes = call.systemPromptFile !== null && existsSync(call.systemPromptFile) ? Buffer.byteLength(readFileSync(call.systemPromptFile, "utf8"), "utf8") : 0;
      const writeTokens = Math.ceil((sysBytes + Buffer.byteLength(prompt, "utf8")) / 4);
      stepUsage = { input_tokens: 20, output_tokens: 40, cache_creation_input_tokens: writeTokens, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: writeTokens, ephemeral_1h_input_tokens: 0 } };
    }
    say(claudeResult(done, session, 0.001, stepUsage));
  } else if (call.format === "stream-json") {
    say(init(session, cwd));
    if (done.ok && call.partial && done.value !== undefined) await streamStructured(session, done.value, done.streamMs ?? 0);
    if (done.ok) say(assistant(session, messageOf(done)));
    let stepUsage = usage;
    if (done.role === "lead") {
      const sysBytes = call.systemPromptFile !== null && existsSync(call.systemPromptFile) ? Buffer.byteLength(readFileSync(call.systemPromptFile, "utf8"), "utf8") : 0;
      const writeTokens = Math.ceil((sysBytes + Buffer.byteLength(prompt, "utf8")) / 4);
      stepUsage = { input_tokens: 20, output_tokens: 40, cache_creation_input_tokens: writeTokens, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: writeTokens, ephemeral_1h_input_tokens: 0 } };
    }
    say(claudeResult(done, session, 0.001, stepUsage));
  }
  else process.stdout.write(done.ok ? `${messageOf(done)}\n` : "");
  process.exitCode = done.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) await main(process.argv.slice(2));
