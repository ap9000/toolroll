/**
 * Pi builds tasks (docs/every-agent-plan.md step 6): its argv, its sign-in and billing, and how a build's outcome is
 * read from `pi --mode json` (one JSON event per line, documented at
 * github.com/badlogic/pi-mono, packages/coding-agent/docs/json.md).
 *
 * - **Launch**: a fresh session that is never saved (`--no-session`), none of the operator's Pi extensions, MCP
 *   servers, skills or prompt templates, and no project-local `.pi/` settings (`--no-approve`). The project's tools
 *   come through Toolroll's own Pi extension, named with `--extension` for this launch only (pi-tools-extension.ts).
 *   The repository's AGENTS.md still loads, as it does for Codex.
 * - **Home**: a folder of the launch's own (isolatedPiHome, PI_CODING_AGENT_DIR), holding a copy of the one sign-in its
 *   model uses and nothing else of the operator's Pi folder, which no build writes (a planted sign-ins entry whose key
 *   is `!command` would run in the operator's next Pi session). A renewed OAuth sign-in is carried back, re-proved.
 * - **Model**: always `provider/model` (`anthropic/claude-sonnet-4-5`): the provider part says which of Pi's sign-ins
 *   pays, so a bare or fuzzy name is refused before anything runs.
 * - **Billing**: Pi keeps its sign-ins in `~/.pi/agent/auth.json`. A subscription login (an OAuth sign-in to a plan
 *   Toolroll knows) bills as that plan, unpriced. Anything else (an API key, an unknown provider, no sign-in at all)
 *   is metered and never priced: Pi's own cost figure comes from its catalogue, not from the bill, so it is kept apart.
 * - **Outcome**: the session header proves Pi came up; the last assistant message is the final text; its stop reason
 *   says how the turn ended (`error` and `aborted` are failures); every assistant message's usage is added up once.
 */
import { randomBytes } from "node:crypto";
import { providerEffort, type EffortLevel } from "./contracts/provider.js";
import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runStreamJsonl, type ExecResult, type RunOptions } from "./exec.js";
import { MODEL_ID } from "./contracts/provider.js";
import { PLAIN_AGENT_ENV } from "./agent-fence.js";
import { copySessions, keepSessions, PI_SESSION_NAME, withCodexSessionsLock } from "./provider-home.js";
import type { StructuralTerminal } from "./exhaustion.js";

/** A Pi build model: `provider/model`, inside the task contract's model id (argv safety, no TOML-hostile characters). */
const PI_MODEL = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/** Why a model can't be a Pi build's, or null when it can. */
export function piModelProblem(model: string | null): string | null {
  if (model === null || model === "" || model === "default") return "Pi builds need an exact model, written provider/model (for example anthropic/claude-sonnet-4-5)";
  if (!MODEL_ID.test(model) || !PI_MODEL.test(model)) return "a Pi model is written provider/model, in letters, digits and . _ : / - (for example anthropic/claude-sonnet-4-5)";
  return null;
}

/** The provider part of a Pi model (`anthropic` of `anthropic/claude-sonnet-4-5`), or null when it has none. */
function piProviderOf(model: string | null): string | null {
  if (model === null || piModelProblem(model) !== null) return null;
  return model.slice(0, model.indexOf("/"));
}

/**
 * The providers whose Pi OAuth sign-in is a subscription plan: Claude Pro/Max, a ChatGPT plan (Codex), GitHub Copilot,
 * and Google's Gemini CLI and Antigravity plans. Fail closed: a provider not named here (OpenRouter's sign-in mints a
 * metered key, say) is metered even when Pi stored it as an OAuth sign-in.
 */
const PI_PLAN_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "github-copilot", "google-gemini-cli", "google-antigravity"]);

/** Where Pi keeps its configuration and sign-ins for a Toolroll launch: the default folder, always (a launch sheds
 * PI_CODING_AGENT_DIR, so what is read here and what the fence admits are the same place). */
function piAgentDir(home: string = homedir()): string {
  return join(home, ".pi", "agent");
}

/** How Pi would pay for a model: its plan, a metered credential, no sign-in for that provider, or unreadable. */
export type PiLogin = { kind: "plan" | "metered" | "none" | "unreadable"; provider: string | null };

/**
 * What a Pi launch on one model signs in with, read once: its provider, the sign-ins entry for that provider and that
 * provider's own model settings, as parsed from one read of each file, and how that sign-in pays. Billing is decided
 * from it, and a build's own folder is written from it (isolatedPiHome), so the sign-in admitted is byte for byte the
 * one launched, whatever the operator's files say by then.
 */
export type PiCredentialSnapshot = { provider: string | null; login: PiLogin; entry: Readonly<Record<string, unknown>> | null; custom: Readonly<Record<string, unknown>> | null };

/**
 * How Pi is signed in for `model`, read from its sign-ins file (never executed, never trusted to say more than its
 * entry's kind). The entry Pi itself acts on decides: an OAuth entry for a plan provider is the plan; an API-key entry
 * is metered. Pi's model settings (models.json) can hand a provider a key of their own; a provider named there with
 * one is metered too, whatever auth.json says.
 */
export function piCredentialSnapshot(model: string | null, home: string = homedir()): PiCredentialSnapshot {
  const provider = piProviderOf(model);
  if (provider === null) return { provider: null, login: { kind: "none", provider: null }, entry: null, custom: null };
  const read = (name: string): Record<string, unknown> | null | "unreadable" => {
    const path = join(piAgentDir(home), name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 2_000_000) return "unreadable";
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : "unreadable";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
    }
  };
  const auth = read("auth.json");
  if (auth === "unreadable") return { provider, login: { kind: "unreadable", provider }, entry: null, custom: null };
  const models = read("models.json");
  const custom = models !== null && models !== "unreadable" ? objectOf(objectOf(models["providers"])?.[provider]) : null;
  const entry = auth === null ? null : objectOf(auth[provider]);
  // Frozen copies: nothing later (a refresh of the operator's file, a caller) changes what was admitted.
  const snapshot = (login: PiLogin): PiCredentialSnapshot => ({ provider, login, entry: entry === null ? null : Object.freeze(structuredClone(entry)), custom: custom === null ? null : Object.freeze(structuredClone(custom)) });
  if (models === "unreadable" || (custom !== null && custom["apiKey"] !== undefined)) return snapshot({ kind: entry === null ? "none" : "metered", provider });
  if (entry === null) return snapshot({ kind: "none", provider });
  if (entry["type"] === "oauth" && PI_PLAN_PROVIDERS.has(provider)) return snapshot({ kind: "plan", provider });
  return snapshot({ kind: "metered", provider });
}

/** How Pi is signed in for `model` now (piCredentialSnapshot's login). */
export function piLoginOf(model: string | null, home: string = homedir()): PiLogin {
  return piCredentialSnapshot(model, home).login;
}

/** How many model services Pi has a saved sign-in for (auth.json entries), or null when its file can't be read. */
export function piSignIns(home: string = homedir()): number | null {
  const path = join(piAgentDir(home), "auth.json");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    const parsed = objectOf(JSON.parse(readFileSync(path, "utf8")));
    if (parsed === null) return null;
    return Object.values(parsed).filter(entry => { const one = objectOf(entry); return one !== null && (one["type"] === "oauth" || one["type"] === "api_key"); }).length;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

/** The models Pi's own settings name (its default and its enabled models), as exact `provider/model` ids a build can
 * use: what Settings → Models offers for Pi. Patterns and bare names are left out (a build never runs a fuzzy match). */
export function piBuildModels(home: string = homedir()): string[] {
  const path = join(piAgentDir(home), "settings.json");
  let settings: Record<string, unknown> | null = null;
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= 2_000_000) settings = objectOf(JSON.parse(readFileSync(path, "utf8")));
  } catch { settings = null; }
  if (settings === null) return [];
  const provider = typeof settings["defaultProvider"] === "string" ? settings["defaultProvider"].trim() : "";
  const model = typeof settings["defaultModel"] === "string" ? settings["defaultModel"].trim() : "";
  const named = [model.includes("/") || provider === "" ? model : `${provider}/${model}`, ...(Array.isArray(settings["enabledModels"]) ? settings["enabledModels"] : [])];
  return [...new Set(named.filter((one): one is string => typeof one === "string" && piModelProblem(one) === null && !one.includes("*")))].slice(0, 30);
}

/** A Pi build's own agent folder (`PI_CODING_AGENT_DIR`) and how its renewed sign-in goes back; `withSessions` false
 * leaves its task's sessions alone. */
export type PiHome = { dir: string; keep: (provenGone: boolean, withSessions?: boolean) => void; cleanup: () => void };

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** An OAuth sign-in entry as Pi writes one: its kind, two tokens, an expiry, and only plain values beside them (never a
 * key or env, which Pi resolves, `!command` included). Anything else is not carried back. */
/** A renewal the build's folder may carry back: exactly the copied entry's fields, only the tokens and expiry changed,
 * and the expiry later. Anything else written there (a new field, another account or project) stays in the folder. */
function renewalOf(copied: unknown, renewed: Record<string, unknown>): boolean {
  const before = oauthEntry(copied);
  if (before === null) return false;
  const names = Object.keys(before).sort(), after = Object.keys(renewed).sort();
  if (names.length !== after.length || names.some((name, i) => name !== after[i])) return false;
  for (const name of names) if (name !== "access" && name !== "refresh" && name !== "expires" && before[name] !== renewed[name]) return false;
  return (renewed["expires"] as number) > (before["expires"] as number);
}

function oauthEntry(value: unknown): Record<string, unknown> | null {
  const entry = objectOf(value);
  if (entry === null || entry["type"] !== "oauth" || typeof entry["access"] !== "string" || typeof entry["refresh"] !== "string"
    || typeof entry["expires"] !== "number" || !Number.isFinite(entry["expires"])) return null;
  for (const [name, field] of Object.entries(entry)) {
    if (name === "key" || name === "env" || name === "apiKey") return null;
    if (!(typeof field === "string" || typeof field === "number" || typeof field === "boolean") || (typeof field === "string" && field.length > 16_384)) return null;
  }
  return entry;
}
const readJsonFile = (path: string): Record<string, unknown> | null => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 2_000_000) return null;
    return objectOf(JSON.parse(readFileSync(path, "utf8")));
  } catch { return null; }
};

/**
 * A Pi build's agent folder, made in the system temp folder (a run folder no other launch reads, agent-fence.ts
 * RUN_FOLDER_PREFIXES), written from the snapshot its billing was decided from (piCredentialSnapshot), never from the
 * operator's files as they are by now: a copy of the sign-in for its model's provider alone (every other sign-in stays
 * out of its reach), and that provider's own model settings when Pi's settings named it. No extensions, skills,
 * instructions or sessions of the operator's. After the run, once its processes are proven gone, a renewed OAuth
 * sign-in for that provider is carried back into the operator's file, and only when the operator's entry is still the
 * one copied out. A snapshot whose sign-in couldn't be read, or holds none, makes no folder.
 */
export function isolatedPiHome(snapshot: PiCredentialSnapshot, home: string = homedir(), root: string = tmpdir(), options: { sessions?: string | null; seed?: boolean } = {}): PiHome {
  const provider = snapshot.provider;
  if (provider === null) throw new Error("a Pi build needs a provider/model");
  if (snapshot.login.kind === "unreadable") throw new Error("Pi's sign-ins couldn't be read");
  const copied = snapshot.entry;
  if (copied === null) throw new Error(`Pi isn't signed in to ${provider}`);
  const dir = mkdtempSync(join(root, "so-pi-"));
  const realHome = realpathSync(dir);
  const sessions = join(dir, "sessions");
  let homeFd: number;
  try { homeFd = openSync(realHome, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  try {
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ [provider]: copied }), { mode: 0o600, flag: "wx" });
    if (snapshot.custom !== null) writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: snapshot.custom } }), { mode: 0o600, flag: "wx" });
    mkdirSync(sessions, { mode: 0o700 });
    if (options.sessions != null && options.seed !== false) copySessions(options.sessions, sessions, PI_SESSION_NAME);
  } catch (error) { closeSync(homeFd); rmSync(dir, { recursive: true, force: true }); throw error; }
  const sameHome = (): boolean => {
    try {
      const held = fstatSync(homeFd), there = lstatSync(realHome);
      return there.isDirectory() && !there.isSymbolicLink() && there.ino === held.ino && there.dev === held.dev;
    } catch { return false; }
  };
  let done = false;
  return {
    dir,
    keep: (provenGone, withSessions = true) => {
      if (!provenGone || done) return;
      carryBackPiRenewal(provider, copied, dir, home);
      if (withSessions && options.sessions != null) {
        const kept = options.sessions;
        try { withCodexSessionsLock(dirname(kept), () => { if (!sameHome()) throw new Error("the launch's home changed"); keepSessions(sessions, realHome, kept, PI_SESSION_NAME); }); } catch { /* not kept */ }
      }
    },
    cleanup: () => { if (!done) { done = true; closeSync(homeFd); } rmSync(dir, { recursive: true, force: true }); },
  };
}

/**
 * A renewed OAuth sign-in carried back from a launch's own Pi folder (`dir`) into the operator's file, after its processes
 * are proven gone (the caller's to prove): only a renewal of exactly the entry `copied` into that folder (renewalOf: the
 * same fields, only the tokens and expiry changed, the expiry later), under Pi's own lock, and only when the operator's
 * entry is still the one copied out. Anything else stays where it is. Pi builds (isolatedPiHome) and Pi chats
 * (agent-thread/chat-turn.ts) carry back the same way.
 */
export function carryBackPiRenewal(provider: string, copied: unknown, dir: string, home: string = homedir()): void {
  if (oauthEntry(copied) === null) return;
  const renewed = oauthEntry(readJsonFile(join(dir, "auth.json"))?.[provider]);
  if (renewed === null || sameJson(renewed, copied) || !renewalOf(copied, renewed)) return;
  const target = join(piAgentDir(home), "auth.json");
  // Pi's own lock (proper-lockfile: a folder beside the file): another Pi writing now wins, and nothing is carried.
  const lock = `${target}.lock`;
  try { mkdirSync(lock); } catch { return; }
  try {
    const now = readJsonFile(target);
    // The operator signed in again (or out) meanwhile: theirs stands.
    if (now === null || !sameJson(now[provider], copied)) return;
    const temp = `${target}.toolroll-${randomBytes(6).toString("hex")}`;
    writeFileSync(temp, JSON.stringify({ ...now, [provider]: renewed }, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } catch { /* not carried: the operator's sign-in stays as it was */ } finally { try { rmdirSync(lock); } catch { /* gone */ } }
}

/** A Pi folder's sign-in files, written from a pin's snapshot (piCredentialSnapshot): the one entry for its provider and
 * that provider's own model settings, nothing else. Used for a Pi chat's own folder, written right before each turn. */
export function piHomeFiles(snapshot: PiCredentialSnapshot): { provider: string; auth: string; models: string | null } | { problem: string } {
  if (snapshot.provider === null) return { problem: "Pi chats need a model written provider/model (for example anthropic/claude-sonnet-4-5)" };
  if (snapshot.login.kind === "unreadable") return { problem: "Pi's sign-ins couldn't be read" };
  if (snapshot.entry === null) return { problem: `Pi isn't signed in to ${snapshot.provider}: run \`pi\`, then /login` };
  return { provider: snapshot.provider, auth: JSON.stringify({ [snapshot.provider]: snapshot.entry }), models: snapshot.custom === null ? null : JSON.stringify({ providers: { [snapshot.provider]: snapshot.custom } }) };
}

/** How a Pi build on `model` bills: its plan only when its sign-in proves one, else metered. */
export function piBillingOf(model: string | null, home: string = homedir()): "subscription" | "api-key" {
  return piSnapshotBilling(piCredentialSnapshot(model, home));
}

/** How a launch from this snapshot bills: its plan only when its sign-in proves one, else metered. */
export function piSnapshotBilling(snapshot: PiCredentialSnapshot): "subscription" | "api-key" {
  return snapshot.login.kind === "plan" ? "subscription" : "api-key";
}

/**
 * A build's own setup: none of the operator's extensions (the built-in MCP one among them), MCP servers, skills or
 * prompt templates, and no project-local `.pi/` configuration. Sessions persist inside this launch's private
 * `PI_CODING_AGENT_DIR/sessions/` so repairs resume with `--session <id>`. Long flags only: a Pi older than one of
 * these reads an unknown long flag as an extension's and goes on, where an unknown short one stops it.
 */
export const PI_BUILD_ISOLATION_ARGV: readonly string[] = ["--no-extensions", "--no-mcp", "--no-approve", "--no-skills", "--no-prompt-templates"];

/** A Pi build's argv. The brief goes last, after `-p`; Pi reads an argument starting with `-` or `@` as a flag or a
 * file to attach, so such a brief is led by a space. A model that isn't `provider/model` is never rendered: the gateway
 * refuses that launch before anything starts (invoke.ts), and Pi's own default never stands in for it. */
export function piBuildArgv(input: { brief: string; model: string | null; effort?: EffortLevel | undefined; resumeSession?: string | null; toolArgv?: readonly string[] }): string[] {
  const thinking = providerEffort(input.effort, "pi");
  return [
    "--mode", "json",
    ...PI_BUILD_ISOLATION_ARGV,
    ...(piModelProblem(input.model) === null ? ["--model", input.model!] : []),
    ...(thinking === null ? [] : ["--thinking", thinking]),
    ...(input.resumeSession ? ["--session", input.resumeSession] : []),
    ...(input.toolArgv ?? []),
    "-p", /^[-@]/.test(input.brief) ? ` ${input.brief}` : input.brief,
  ];
}

/** What a Pi build keeps of Toolroll's environment: the plain settings (path, locale, terminal, user), its home and
 * XDG folders, and the certificate settings its model calls need. No key of any model service, and none of Pi's own
 * folder overrides (PI_CODING_AGENT_DIR and its siblings): Pi signs in from its own folder, as the fence admits it. */
export const PI_INHERITED_ENV: readonly string[] = [...PLAIN_AGENT_ENV, "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];

/** Set for every Pi build: no start-up requests to pi.dev (version checks, catalogue refreshes) and no update notice. */
export const PI_BUILD_ENV: Readonly<Record<string, string>> = { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };

// ---- the outcome ----------------------------------------------------------------------------

/** The synthetic record the runner keeps (a type Pi itself never emits), and the parser reads. */
const PI_OUTCOME_TYPE = "toolroll.pi_outcome";

type PiUsageTotal = { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number | null; messages: number };

/** A Pi build's outcome, folded from its events one at a time and bounded whatever the stream's length. */
export type PiOutcome = {
  type: typeof PI_OUTCOME_TYPE;
  sessionSeen: boolean;
  sessionId: string | null;
  sessionConflict: boolean;
  /** The last assistant message's text (bounded) and how it ended. */
  finalText: string | null;
  stopReason: string | null;
  /** The last assistant message's own error, or a terminal error event's. */
  error: string | null;
  /** Pi gave up retrying (auto_retry_end success false), or said its run settled aborted. */
  gaveUp: boolean;
  settled: "clean" | "aborted" | null;
  usage: PiUsageTotal;
  /** The `provider/model` every assistant message named, or "mixed" when they differ. */
  model: string | null;
};

const FINAL_TEXT_CAP = 64 * 1024;
const ERROR_CAP = 2 * 1024;

function emptyPiOutcome(): PiOutcome {
  return { type: PI_OUTCOME_TYPE, sessionSeen: false, sessionId: null, sessionConflict: false, finalText: null, stopReason: null, error: null, gaveUp: false, settled: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, messages: 0 }, model: null };
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
const text = (value: unknown, cap: number): string | null => typeof value === "string" && value !== "" ? value.slice(0, cap) : null;

function messageText(message: Record<string, unknown>): string | null {
  const content = message["content"];
  if (typeof content === "string") return text(content, FINAL_TEXT_CAP);
  if (!Array.isArray(content)) return null;
  const parts = content.flatMap(block => { const one = objectOf(block); return one !== null && one["type"] === "text" && typeof one["text"] === "string" ? [one["text"]] : []; });
  return parts.length === 0 ? null : parts.join("\n").slice(0, FINAL_TEXT_CAP);
}

/** Fold one assistant message into the outcome: counted once (its `message_end`), the last one's text and ending kept. */
function foldAssistant(outcome: PiOutcome, message: Record<string, unknown>): void {
  const usage = objectOf(message["usage"]);
  if (usage !== null) {
    outcome.usage.input += count(usage["input"]);
    outcome.usage.output += count(usage["output"]);
    outcome.usage.cacheRead += count(usage["cacheRead"]);
    outcome.usage.cacheWrite += count(usage["cacheWrite"]);
    const cost = objectOf(usage["cost"])?.["total"];
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) outcome.usage.costUsd = (outcome.usage.costUsd ?? 0) + cost;
  }
  outcome.usage.messages += 1;
  const provider = text(message["provider"], 64);
  const model = text(message["model"], 128);
  if (provider !== null && model !== null) {
    const named = `${provider}/${model}`;
    outcome.model = outcome.model === null || outcome.model === named ? named : "mixed";
  }
  outcome.finalText = messageText(message);
  outcome.stopReason = text(message["stopReason"], 32);
  outcome.error = outcome.stopReason === "error" || outcome.stopReason === "aborted" ? text(message["errorMessage"], ERROR_CAP) ?? `Pi's model call ended: ${outcome.stopReason}` : null;
  // A later answer after a retry clears an earlier give-up only if it ended cleanly.
  if (outcome.error === null) outcome.gaveUp = false;
}

/** Fold one parsed Pi event into the outcome. Unknown events change nothing. */
function foldPiEvent(outcome: PiOutcome, event: Record<string, unknown>): void {
  const type = typeof event["type"] === "string" ? event["type"] : "";
  if (type === "session") {
    const id = text(event["id"], 256)?.trim() || null;
    if (id !== null) {
      if (outcome.sessionId === null) outcome.sessionId = id;
      else if (outcome.sessionId !== id) outcome.sessionConflict = true;
    }
    outcome.sessionSeen = true;
  } else if (type === "message_end") {
    const message = objectOf(event["message"]);
    if (message !== null && message["role"] === "assistant") foldAssistant(outcome, message);
  } else if (type === "compaction_end") {
    // A summary is a model call too: its usage counts.
    const usage = objectOf(objectOf(event["result"])?.["usage"]);
    if (usage !== null) {
      outcome.usage.input += count(usage["input"]);
      outcome.usage.output += count(usage["output"]);
    }
  } else if (type === "auto_retry_end") {
    if (event["success"] === false) {
      outcome.gaveUp = true;
      outcome.error = text(event["finalError"], ERROR_CAP) ?? outcome.error ?? "Pi gave up retrying its model call";
    }
  } else if (type === "agent_settled") {
    outcome.settled = event["aborted"] === true ? "aborted" : "clean";
  } else if (type === "error" || type === "extension_error") {
    const error = objectOf(event["error"]);
    outcome.error = text(event["message"], ERROR_CAP) ?? text(event["error"], ERROR_CAP) ?? text(error?.["message"], ERROR_CAP) ?? "Pi reported an error";
  }
}

/** Whether the outcome is a clean finish: Pi came up, its last answer ended (stop, or its output limit), nothing failed. */
export function piFinishedCleanly(outcome: PiOutcome): boolean {
  return outcome.sessionSeen && outcome.usage.messages > 0 && (outcome.stopReason === "stop" || outcome.stopReason === "length")
    && outcome.error === null && !outcome.gaveUp && outcome.settled !== "aborted";
}

/** Read a Pi build's stdout: the runner's one outcome record, or (a recorded fixture) Pi's own event lines folded here. */
export function readPiOutcome(stdout: string): PiOutcome {
  const outcome = emptyPiOutcome();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let event: Record<string, unknown> | null;
    try { event = objectOf(JSON.parse(line)); } catch { continue; }
    if (event === null) continue;
    if (event["type"] === PI_OUTCOME_TYPE) return outcomeFromRecord(event);
    foldPiEvent(outcome, event);
  }
  return outcome;
}

/** The runner's record re-proved field by field: anything out of shape reads as nothing seen. */
function outcomeFromRecord(record: Record<string, unknown>): PiOutcome {
  const outcome = emptyPiOutcome();
  const usage = objectOf(record["usage"]);
  outcome.sessionSeen = record["sessionSeen"] === true;
  outcome.sessionId = text(record["sessionId"], 256);
  outcome.sessionConflict = record["sessionConflict"] === true;
  outcome.finalText = text(record["finalText"], FINAL_TEXT_CAP);
  outcome.stopReason = text(record["stopReason"], 32);
  outcome.error = text(record["error"], ERROR_CAP);
  outcome.gaveUp = record["gaveUp"] === true;
  outcome.settled = record["settled"] === "clean" || record["settled"] === "aborted" ? record["settled"] : null;
  outcome.model = text(record["model"], 200);
  if (usage !== null) {
    outcome.usage = { input: count(usage["input"]), output: count(usage["output"]), cacheRead: count(usage["cacheRead"]), cacheWrite: count(usage["cacheWrite"]),
      costUsd: typeof usage["costUsd"] === "number" && Number.isFinite(usage["costUsd"]) && usage["costUsd"] >= 0 ? usage["costUsd"] : null, messages: count(usage["messages"]) };
  }
  return outcome;
}

/** The structural failure terminal a Pi outcome carries, or null when nothing failed. */
export function piTerminal(outcome: PiOutcome): StructuralTerminal | null {
  if (outcome.error !== null || outcome.gaveUp) return { failed: true, text: outcome.error, code: outcome.gaveUp ? "retries-exhausted" : outcome.stopReason ?? "error" };
  if (outcome.settled === "aborted") return { failed: true, text: "Pi stopped before it finished", code: "aborted" };
  return null;
}

/**
 * The streaming transport for a Pi build: the shared JSONL runner (its spawn, watchdog, process group, containment and
 * session registry), with every parsed event folded into one bounded outcome; the result's stdout is that one record.
 * A line too long for the runner to keep is lost to the fold: its usage is undercounted, which is why Pi's usage is
 * never priced (an unpriced run counts as unknown, never as free).
 */
export function runPiStreamJsonl(file: string, args: readonly string[], options: RunOptions = {}): Promise<ExecResult> {
  const outcome = emptyPiOutcome();
  const listener = options.onStreamEvent;
  return runStreamJsonl(file, args, {
    ...options,
    onStreamEvent: event => {
      foldPiEvent(outcome, event);
      if (event["type"] === "session" && options.onSessionId !== undefined && outcome.sessionId !== null) {
        try { options.onSessionId(outcome.sessionId); } catch { /* a registry that can't be written never kills the turn */ }
      }
      listener?.(event);
    },
  }).then(result => ({ ...result, stdout: `${JSON.stringify(outcome)}\n` }));
}
