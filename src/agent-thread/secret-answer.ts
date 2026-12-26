import { randomBytes } from "node:crypto";
import type { Store } from "../store.js";
import { secretStorage } from "../tool-secret-store.js";
import type { DirectChatHost, DirectChatThreadRow } from "./direct-host.js";
import { checkValue, DestinationIssue, envIgnored, envReplacement, githubTarget, hasProjectSecret, savedEnv, projectSecret, sendGithub, writeProjectEnv } from "./secret-destinations.js";
import { readSecretRequest, type SecretRequest } from "./secret-request.js";

type Request = SecretRequest & { id: string; at: string; ignored: boolean; outcome?: string; held?: string };
const stale = "This request is no longer open. Check the latest reply.";
const saved = "Secret saved";
const lifetime = 7 * 24 * 60 * 60_000;

// A crash may leave a claim between the external write and the ledger transaction.
// Old single-console claims had no process owner. Never steal a live or unprobeable claim.
function abandoned(claim: string) {
  if (/^[a-f0-9]{32}$/.test(claim)) return true;
  const pid = Number(claim.split(":")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function read(store: Store, thread: DirectChatThreadRow, turn: string, now: Date) {
  const row = store.handle.prepare(`SELECT json_extract(d.tools_json,'$.secret') AS card, t.seq, t.status, t.stop_requested_at,
    c.settled_at, d.agent, h.provider, h.archived_at, h.account_generation,
    (SELECT max(seq) FROM direct_chat_turn WHERE thread_id=h.id) AS latest
    FROM direct_chat_tool_delivery d JOIN direct_chat_thread h ON h.id=d.thread_id AND h.owner=d.person AND h.repo=d.repo
    JOIN direct_chat_turn t ON t.id=d.turn_id AND t.thread_id=h.id JOIN direct_chat_custody c ON c.turn_id=t.id
    WHERE d.turn_id=? AND h.id=? AND h.repo=? AND h.owner=? AND json_type(d.tools_json,'$.secret')='object'`)
    .get(turn, thread.id, thread.repo, thread.owner);
  if (!row || typeof row["card"] !== "string" || !row["settled_at"] || row["status"] !== "completed" || row["stop_requested_at"]) return null;
  const card = JSON.parse(row["card"]) as Request;
  if (card.held && abandoned(card.held)) delete card.held;
  const request = readSecretRequest({ name: card.name, label: card.label, why: card.why, replace: card.replace });
  if (!request) return null;
  const age = now.getTime() - Date.parse(card.at);
  const owner = store.accountOf(thread.owner);
  const open = row["latest"] === row["seq"] && row["archived_at"] === null && row["provider"] === row["agent"]
    && row["provider"] === thread.provider && row["account_generation"] === thread.accountGeneration && age >= 0 && age < lifetime
    && owner?.role === "approver" && !owner.revokedAt && owner.generation === thread.accountGeneration && store.accountCanAccess(thread.owner, thread.repo);
  return { card, request, open };
}

export function secretFallback(store: Store, thread: DirectChatThreadRow, turn: string, now: Date) {
  const row = read(store, thread, turn, now);
  if (!row) return "";
  const result = row.card.outcome ?? (row.open ? "Open this chat on the web at /direct-chats/" + thread.id : "Expired");
  return row.request.name + " · " + result;
}

function computer() {
  const store = secretStorage();
  return store.problem ? null : store.kind === "macos-keychain" ? "macOS Keychain" : "This computer";
}
function reusable(store: Store, thread: DirectChatThreadRow, card: Request, own = false) {
  const { name } = card;
  const row = store.handle.prepare("SELECT outcome, actor FROM action_ledger WHERE repo=? AND action=? AND detail=? ORDER BY id DESC LIMIT 1")
    .get(thread.repo, saved, name);
  if (own && row?.["actor"] !== thread.owner) return null;
  const last = row?.["outcome"];
  if (last === "macOS Keychain" || last === "This computer") return last === computer() ? last : null;
  if (last === "Project .env" && card.ignored && envReplacement(thread.repo, name)) return last;
  if (typeof last === "string" && last.startsWith("GitHub repo secret · ") && last === "GitHub repo secret · " + githubTarget(store, thread.repo)) return last;
  return null;
}

export async function localItemFor(store: Store, thread: DirectChatThreadRow, turn: string | undefined, now: Date, root: string) {
  const row = turn && read(store, thread, turn, now);
  if (!row || !row.open || row.card.outcome || row.card.held) return { item: null };
  const { card } = row;
  const [item, ignored] = await Promise.all([
    computer() ? hasProjectSecret(root, thread.repo, card.name).then(found => found ? card.id : null, () => undefined) : null,
    card.ignored && envIgnored(thread.repo),
  ]);
  return { item, ignored };
}

export function secretView(store: Store, thread: DirectChatThreadRow, turn: string, now: Date, live: { item?: string | null | undefined; ignored?: boolean } = {}) {
  const row = read(store, thread, turn, now);
  if (!row) return {};
  const { request, open } = row, localItem = live.item;
  // .gitignore can change while a card waits, so the answer from when it was asked isn't enough.
  const card = { ...row.card, ignored: row.card.ignored && live.ignored !== false };
  const result = card.outcome ?? (!open ? "Expired" : card.held ? "Saving…" : null);
  const replace = result || !card.ignored ? null : envReplacement(thread.repo, card.name);
  const local = result ? null : computer();
  const known = result ? null : reusable(store, thread, card);
  const localSaved = !!local && (localItem === card.id || (localItem === undefined && known === local));
  const savedAt = (known === local ? null : known) ?? (localSaved ? local : replace ? "Project .env" : null);
  return { secretCard: {
    ...request, id: card.id, result, chat: thread.title, href: "/direct-chats/" + thread.id,
    local, localSaved, github: result ? null : githubTarget(store, thread.repo),
    replace, reuse: card.replace ? null : savedAt, replaceAt: card.replace ? savedAt : null,
  } };
}

type Context = { store: Store; host: Pick<DirectChatHost, "sendMessage" | "stateRoot" | "notifyThreadChanged">;
  thread: DirectChatThreadRow; turn: string; clock: () => Date; allowed: () => boolean };

/** Whether this person's latest answer for this name in this chat was to use the saved copy that would be used now. */
function answeredHere(store: Store, thread: DirectChatThreadRow, name: string, saved: string) {
  const last = store.handle.prepare(`SELECT json_extract(d.tools_json,'$.secret.outcome') AS outcome
    FROM direct_chat_tool_delivery d JOIN direct_chat_turn t ON t.id=d.turn_id AND t.thread_id=d.thread_id
    WHERE d.thread_id=? AND d.person=? AND d.repo=? AND json_extract(d.tools_json,'$.secret.name')=?
      AND json_extract(d.tools_json,'$.secret.outcome') IS NOT NULL ORDER BY t.seq DESC LIMIT 1`)
    .get(thread.id, thread.owner, thread.repo, name);
  return last?.["outcome"] === saved;
}

// A saved secret is used without a card only for the person who saved it, in a chat where they already answered for it.
// An agent in any other chat can name it, but only a person's click hands it over.
export async function continueSaved(input: Context) {
  const { store, thread, turn, clock } = input;
  const row = read(store, thread, turn, clock());
  if (!row?.open || row.card.replace || row.card.held || row.card.outcome) return;
  const known = reusable(store, thread, row.card, true);
  if (!known || !answeredHere(store, thread, row.card.name, known)) return;
  await answerSecret(input, new URLSearchParams({ secretCard: row.card.id, destination: "reuse" }));
}

export async function answerSecret(input: Context, form: URLSearchParams) {
  const { store, host, thread, turn, clock, allowed } = input;
  const destination = form.get("destination"), id = form.get("secretCard"), value = form.get("secretValue") ?? "";
  const requestId = randomBytes(16).toString("hex");
  const claim = process.pid + ":" + requestId;
  const using = destination === "reuse" || destination === "reuse-local" || destination === "reuse-env";
  const refused = (error: string) => ({ ok: false as const, error });
  const current = (held?: string) => {
    const row = read(store, thread, turn, clock());
    const who = store.accountOf(thread.owner);
    if (!allowed() || !who || who.revokedAt || who.role !== "approver" || who.generation !== thread.accountGeneration ||
      !store.accountCanAccess(thread.owner, thread.repo)) throw new DestinationIssue("Your project access changed. Sign in again.");
    if (!row?.open || row.card.id !== id || row.card.outcome || row.card.held !== held) throw new DestinationIssue(stale);
    return row.card;
  };
  const update = (card: Request) => {
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret',json(?)) WHERE turn_id=?")
      .run(JSON.stringify(card), turn);
  };
  let recorded = false;
  try {
    if (Array.from(form.keys()).some(k => form.getAll(k).length !== 1 || !["csrf","secretCard","turn","secretValue","destination","githubRepo","replace"].includes(k))) return refused(stale);
    const card = store.transact(() => {
      const request = current();
      // A one-turn answer commits inside admission. A restart before admission leaves its card open.
      if (destination !== "run") update({ ...request, held: claim });
      return request;
    });
    const { name } = card;
    const check = () => { store.transact(() => current(claim)); };
    let known = reusable(store, thread, card);
    // Someone may have removed it from the Keychain, or stopped ignoring .env, since.
    if (known === "Project .env" && !(await envIgnored(thread.repo))) known = null;
    if (known && known === computer() && !(await hasProjectSecret(host.stateRoot, thread.repo, name).catch(() => true))) known = null;
    const reuse = destination === "reuse-local" ? computer() : destination === "reuse-env" ? (card.ignored ? "Project .env" : null) : known;
    const replace = form.get("replace") === "yes";
    let outcome: string;
    let grant: { name: string; value: string } | undefined;
    if (destination === "decline") outcome = "Declined";
    else if (using) {
      if (card.replace || !reuse || value || replace) throw new DestinationIssue(stale);
      outcome = reuse;
      if (!reuse.startsWith("GitHub")) {
        const found = reuse === "Project .env" ? await savedEnv(thread.repo, name) : await projectSecret(host.stateRoot, thread.repo, name, check);
        if (!found) throw new DestinationIssue("The saved secret is unavailable. Check this computer’s secret store.");
        checkValue(found);
        grant = { name, value: found };
      }
    } else {
      if (known && !card.replace && !replace && !(destination === "local" && known === computer())) throw new DestinationIssue("This secret is already saved. Refresh the chat.");
      checkValue(value);
      if (destination === "github") {
        const target = form.get("githubRepo");
        if (!target || (known?.startsWith("GitHub") && !replace)) throw new DestinationIssue(stale);
        await sendGithub(store, thread.repo, target, name, value, check);
        outcome = "GitHub repo secret · " + target;
      } else {
        if (destination === "local" && computer()) {
          outcome = computer()!;
          await projectSecret(host.stateRoot, thread.repo, name, check, value, replace);
        } else if (destination === "env" && card.ignored) {
          await writeProjectEnv(thread.repo, name, value, replace, check);
          outcome = "Project .env";
        } else if (destination === "run") outcome = "This run only";
        else throw new DestinationIssue("Choose an available destination.");
        grant = { name, value };
      }
    }
    const record = () => {
      current(destination === "run" ? undefined : claim);
      update({ ...card, outcome });
      store.recordAction({ at: clock().toISOString(), actor: thread.owner, repo: thread.repo, taskId: null, runId: null,
        action: destination === "decline" ? "Secret declined" : using ? "Secret used" : saved,
        outcome, source: "access", detail: name });
    };
    if (destination !== "run") {
      store.transact(record);
      recorded = true;
    }
    const prompt = destination === "decline" ? name + " was declined. Continue without it."
      : grant ? name + " is in this turn’s environment. Continue without printing or storing its value."
      : name + " is saved in GitHub. You do not have the value. Continue.";
    const sent = await host.sendMessage({ owner: thread.owner, threadId: thread.id, requestId, prompt, displayPrompt: "",
      expectedPredecessor: turn, stillAllowed: () => {
        if (!allowed()) return false;
        const latest = read(store, thread, turn, clock());
        return latest?.open === true && latest.card.id === id && (recorded ? latest.card.outcome === outcome : !latest.card.held && !latest.card.outcome);
      }, secretReply: { grant, onAdmit: destination === "run" ? record : undefined } });
    if (!sent.ok) return refused(recorded ? "The answer was recorded, but the chat couldn’t continue. Send a follow-up." : "The chat couldn’t start. Check the latest reply and try again.");
    return { ok: true as const, turnId: sent.turn.id };
  } catch (e) {
    return refused(e instanceof DestinationIssue ? e.message : recorded ? "The answer was recorded. Check the latest reply." : "Couldn’t confirm the save. Check the destination and try again.");
  } finally {
    store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_remove(tools_json,'$.secret.held') WHERE turn_id=? AND json_extract(tools_json,'$.secret.held')=?").run(turn, claim);
    host.notifyThreadChanged(thread.id);
  }
}
