/**
 * 1Password as a source for a secret card, through its own command-line tool (`op`).
 *
 * Only a person answering an open card gets here (secret-answer.ts proves that before and after each call). Values and
 * names go back to that caller and nowhere else. What `op` says when it fails can name an item, so it only picks one of
 * our own sentences.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { DirectChatSecretChoices } from "../contracts/engine-api.js";
import { ownProgram } from "../program-folders.js";
import { DestinationIssue, serviceAccountToken } from "./secret-destinations.js";

type Choice = Extract<DirectChatSecretChoices, { ok: true }>["choices"][number];
/**
 * `root`: Toolroll's state folder. `signal`: the request, so a closed page stops `op`. `unattended`: nobody clicked, so
 * only a service account may answer. It never opens a prompt.
 */
export type OnePassword = { root: string; signal?: AbortSignal | undefined; deadlineMs?: number; unattended?: boolean | undefined };

// Long enough to reach a fingerprint reader.
const DEADLINE_MS = 45_000;
const OUTPUT = 4 * 1024 * 1024;
const WAITING = 3;

export const TOO_MANY_ITEMS = "1Password has too many items to list here. Enter the value instead.";
const issues = {
  missing: "1Password’s command-line tool isn’t on this computer.",
  signIn: "1Password’s command-line tool isn’t signed in. In the 1Password app, open Settings → Developer and turn on “Integrate with 1Password CLI”.",
  locked: "1Password is locked or wasn’t approved in time. Approve it on this computer, then try again.",
  gone: "That item is no longer in 1Password. Choose another.",
  access: "1Password didn’t give access to that item.",
  token: "1Password didn’t accept its service account token. Save a new one in Settings → Integrations.",
  empty: "The 1Password service account can’t read any items. Add one to its vault, or create a service account that can read another vault.",
  large: TOO_MANY_ITEMS,
  busy: "1Password is already waiting for an answer. Finish that first.",
  failed: "1Password couldn’t answer. Try again.",
};
const issue = (why: keyof typeof issues) => new DestinationIssue(issues[why]);

function whyFailed(said: string, token: boolean): keyof typeof issues {
  if (token && /unauthorized|\b401\b|service account.{0,60}(?:deleted|expired|invalid|revoked)|invalid.{0,30}token/i.test(said)) return "token";
  if (/not (?:currently )?signed in|no accounts? (?:configured|found)|account add|op signin/i.test(said)) return "signIn";
  if (/isn't an? (?:item|vault|field)|(?:could not|couldn't|can't) find|not found|does(?:n't| not) (?:exist|have a)|no item/i.test(said)) return "gone";
  if (/forbidden|\b403\b|permission|not authorized to|(?:don't|do not) have access/i.test(said)) return "access";
  if (/authoriz|dismissed|locked|biometric|desktop app|timed? ?out/i.test(said)) return "locked";
  return "failed";
}

/** `op` from Toolroll's own folders (program-folders.ts). A throwaway test world has only its own PATH (scripts/isolated-env.mjs). */
export function onePasswordTool(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env["TOOLROLL_PATH_AS_GIVEN"] !== "1") return ownProgram("op");
  for (const folder of (env["PATH"] ?? "").split(delimiter)) {
    if (!folder.startsWith("/")) continue;
    try {
      const file = realpathSync(join(folder, "op"));
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* next */ }
  }
  return null;
}

// Named one by one, so no token or key of ours can reach it.
const PASS = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "OP_ACCOUNT"];

function run(file: string, args: readonly string[], token: string | null, signal: AbortSignal | undefined, deadlineMs: number): Promise<string> {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  for (const name of PASS) if (process.env[name] !== undefined) env[name] = process.env[name];
  // A token already belongs to one account.
  if (token) { delete env["OP_ACCOUNT"]; env["OP_SERVICE_ACCOUNT_TOKEN"] = token; }
  return new Promise((resolve, reject) => {
    // Without --cache=false, op starts a daemon that hangs on a prompt a background service can't show.
    const child = spawn(file, ["--cache=false", ...args], { cwd: "/", env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0, said = "";
    const finish = (why: keyof typeof issues | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (why === null) resolve(Buffer.concat(out).toString("utf8"));
      else { child.kill("SIGKILL"); reject(issue(why)); }
    };
    const stop = () => finish("failed");
    const timer = setTimeout(() => finish("locked"), deadlineMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => { if ((size += chunk.length) > OUTPUT) finish("large"); else out.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { if (said.length < 4096) said += chunk.toString("utf8"); });
    child.on("error", () => finish("missing"));
    child.on("close", code => finish(code === 0 ? null : whyFailed(said, token !== null)));
  });
}

// One question at a time: a person can't tell two 1Password prompts apart.
let last: Promise<unknown> = Promise.resolve();
let waiting = 0;
type Call = (...args: string[]) => Promise<string>;
async function op<T>(input: OnePassword, work: (call: Call, token: boolean) => Promise<T>): Promise<T> {
  const file = onePasswordTool();
  if (!file) throw issue("missing");
  if (waiting >= WAITING) throw issue("busy");
  waiting++;
  const limit = input.deadlineMs ?? DEADLINE_MS, end = performance.now() + limit;
  // A call that was cancelled or ran out of time in line answers at once, and its turn then does nothing.
  let leave = () => {}, timer: NodeJS.Timeout | undefined;
  const left = new Promise<never>((_, reject) => {
    leave = () => reject(issue("failed"));
    timer = setTimeout(() => reject(issue("busy")), limit);
    if (input.signal?.aborted) leave();
    input.signal?.addEventListener("abort", leave, { once: true });
  });
  const turn = last.then(async () => {
    clearTimeout(timer);
    if (input.signal?.aborted) throw issue("failed");
    if (performance.now() >= end) throw issue("busy");
    const token = await serviceAccountToken(input.root);
    if (!token && input.unattended) throw issue("locked");
    return work(async (...args) => {
      if (input.signal?.aborted) throw issue("failed");
      return run(file, args, token, input.signal, Math.max(1, end - performance.now()));
    }, token !== null);
  });
  last = turn.catch(() => undefined);
  try { return await Promise.race([turn, left]); } finally {
    waiting--;
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", leave);
  }
}

const ID = "[a-z0-9]{26}", PART = "[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9._-])?";
const VAULT = new RegExp(`^${ID}$`), ONE = new RegExp(`^${PART}$`);
const ITEM = new RegExp(`^(${ID})/(${ID})$`);
const FIELD = new RegExp(`^${ID}/${ID}(?:/${PART}){1,2}$`);
export const fieldRef = (text: string | null): text is string => text !== null && FIELD.test(text);

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
// Anyone who shares a vault can name an item. One line of plain text, without characters that reorder or hide it.
const shown = (value: unknown): string => typeof value === "string" ? value.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120) : "";

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { throw issue("failed"); }
}

const COMMON = new Set(["api", "key", "token", "secret", "password", "access", "the", "for", "and", "to", "a", "of"]);
/** Every item this person can open, the closest to what was asked for first. Nothing is chosen for them. */
export async function onePasswordItems(input: OnePassword, asked: string): Promise<Choice[]> {
  const list = await op(input, async (call, token) => {
    const listed = async (...args: string[]) => { const all = parsed(await call(...args, "--format", "json")); return Array.isArray(all) ? all : []; };
    if (!token) return listed("item", "list");
    // A service account has to name each vault.
    const all: unknown[] = [];
    for (const vault of await listed("vault", "list")) {
      const id = String(record(vault)["id"]);
      if (VAULT.test(id)) all.push(...await listed("item", "list", "--vault", id));
    }
    if (all.length === 0) throw issue("empty");
    return all;
  });
  const words = [...new Set(asked.toLowerCase().split(/[^\p{L}\p{N}]+/u))].filter(Boolean);
  const scored = list.flatMap(entry => {
    const item = record(entry), vault = record(item["vault"]), id = `${String(vault["id"])}/${String(item["id"])}`;
    if (!ITEM.test(id)) return [];
    const name = shown(item["title"]) || "Untitled", title = name.toLowerCase();
    const score = words.reduce((sum, word) => sum + (title.includes(word) ? COMMON.has(word) ? 1 : 4 : 0), 0);
    return [{ score, title, choice: { id, name, vault: shown(vault["name"]) } }];
  });
  return scored.sort((a, b) => b.score - a.score || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)).map(one => one.choice);
}

/** An item's hidden fields or, when it has none, its text fields. Never a value. */
export async function onePasswordFields(input: OnePassword, item: string): Promise<Choice[]> {
  const [, vault, id] = ITEM.exec(item) ?? [];
  if (!vault || !id) throw issue("gone");
  const choices = offered(item, await op(input, call => call("item", "get", id, "--vault", vault, "--format", "json")));
  if (choices.length === 0) throw new DestinationIssue("That item has no field to use here. Choose another.");
  return choices;
}

function offered(item: string, answer: string): Choice[] {
  const { fields } = record(parsed(answer));
  const all = (Array.isArray(fields) ? fields : []).map(record).filter(field => field["purpose"] !== "NOTES" && field["type"] !== "OTP");
  const hidden = all.filter(field => field["type"] === "CONCEALED");
  return (hidden.length > 0 ? hidden : all).flatMap(field => {
    const section = record(field["section"]);
    // Each part alone, so an id with a slash in it can't point at another field.
    const parts = [...(section["id"] === undefined || section["id"] === "" ? [] : [section["id"]]), field["id"]];
    const name = [shown(section["label"]), shown(field["label"]) || shown(field["id"])].filter(Boolean).join(" · ");
    return parts.every(part => typeof part === "string" && ONE.test(part)) ? [{ id: [item, ...parts].join("/"), name }] : [];
  });
}

/**
 * The value now, read again each time so it follows a changed key. `chosen`: just picked, so it must be a field that the
 * item offers now. Nobody can name a note, a one-time code or an unlisted field instead.
 */
export async function onePasswordValue(input: OnePassword, ref: string, chosen = false): Promise<string> {
  if (!fieldRef(ref)) throw issue("gone");
  return op(input, async call => {
    if (chosen) {
      const [vault, id] = ref.split("/") as [string, string];
      const now = await call("item", "get", id, "--vault", vault, "--format", "json");
      if (!offered(vault + "/" + id, now).some(one => one.id === ref)) throw issue("gone");
    }
    return call("read", "--no-newline", `op://${ref}`);
  });
}
