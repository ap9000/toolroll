import { randomBytes } from "node:crypto";
import type { Store } from "../store.js";
import { secretStorage } from "../tool-secret-store.js";
import type { DirectChatHost, DirectChatThreadRow } from "./direct-host.js";
import { checkValue, DestinationIssue, envReplacement, githubTarget, savedEnv, projectSecret, sendGithub, writeProjectEnv } from "./secret-destinations.js";
import { readSecretRequest, type SecretRequest } from "./secret-request.js";

type Request = SecretRequest & { id: string; at: string; ignored: boolean; outcome?: string; held?: string };
const stale = "This request is no longer open. Check the latest reply.";
const saved = "Secret saved";
const lifetime = 30 * 60_000;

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
  const request = readSecretRequest({ name: card.name, label: card.label, why: card.why });
  if (!request) return null;
  const age = now.getTime() - Date.parse(card.at);
  const open = row["latest"] === row["seq"] && row["archived_at"] === null && row["provider"] === row["agent"]
    && row["provider"] === thread.provider && row["account_generation"] === thread.accountGeneration && age >= 0 && age < lifetime;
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
function reusable(store: Store, thread: DirectChatThreadRow, name: string) {
  const last = store.handle.prepare("SELECT outcome FROM action_ledger WHERE repo=? AND action=? AND detail=? ORDER BY id DESC LIMIT 1")
    .get(thread.repo, saved, name)?.["outcome"];
  if (last === "macOS Keychain" || last === "This computer") return last === computer() ? last : null;
  if (last === "Project .env" && envReplacement(thread.repo, name)) return last;
  if (typeof last === "string" && last.startsWith("GitHub repo secret · ") && last === "GitHub repo secret · " + githubTarget(store, thread.repo)) return last;
  return null;
}

export function secretView(store: Store, thread: DirectChatThreadRow, turn: string, now: Date) {
  const row = read(store, thread, turn, now);
  if (!row) return {};
  const { card, request, open } = row;
  const result = card.outcome ?? (!open ? "Expired" : card.held ? "Saving…" : null);
  return { secretCard: {
    ...request, id: card.id, result, chat: thread.title, href: "/direct-chats/" + thread.id,
    local: result ? null : computer(), github: result ? null : githubTarget(store, thread.repo),
    replace: result || !card.ignored ? null : envReplacement(thread.repo, card.name),
    reuse: result ? null : reusable(store, thread, card.name),
  } };
}

type Context = { store: Store; host: Pick<DirectChatHost, "sendMessage" | "stateRoot" | "notifyThreadChanged">;
  thread: DirectChatThreadRow; turn: string; clock: () => Date; allowed: () => boolean };

export async function continueSaved(input: Context) {
  const { store, thread, turn, clock } = input;
  const row = read(store, thread, turn, clock());
  if (!row?.open || row.card.outcome || !reusable(store, thread, row.card.name)) return;
  await answerSecret(input, new URLSearchParams({ secretCard: row.card.id, destination: "reuse" }));
}

export async function answerSecret(input: Context, form: URLSearchParams) {
  const { store, host, thread, turn, clock, allowed } = input;
  const destination = form.get("destination"), id = form.get("secretCard"), value = form.get("secretValue") ?? "";
  const claim = randomBytes(16).toString("hex");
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
    const reuse = reusable(store, thread, name);
    let outcome: string;
    let grant: { name: string; value: string } | undefined;
    if (destination === "decline") outcome = "Declined";
    else if (destination === "reuse" && reuse) {
      outcome = reuse;
      if (!reuse.startsWith("GitHub")) {
        const found = reuse === "Project .env" ? await savedEnv(thread.repo, name) : await projectSecret(host.stateRoot, thread.repo, name, check);
        if (!found) throw new DestinationIssue("The saved secret is unavailable. Check this computer’s secret store.");
        checkValue(found);
        grant = { name, value: found };
      }
    } else {
      if (reuse) throw new DestinationIssue("This secret is already saved. Refresh the chat.");
      checkValue(value);
      if (destination === "github") {
        const target = form.get("githubRepo");
        if (!target) throw new DestinationIssue(stale);
        await sendGithub(store, thread.repo, target, name, value, check);
        outcome = "GitHub repo secret · " + target;
      } else {
        if (destination === "local" && computer()) {
          outcome = computer()!;
          await projectSecret(host.stateRoot, thread.repo, name, check, value);
        } else if (destination === "env" && card.ignored) {
          await writeProjectEnv(thread.repo, name, value, form.get("replace") === "yes", check);
          outcome = "Project .env";
        } else if (destination === "run") outcome = "This run only";
        else throw new DestinationIssue("Choose an available destination.");
        grant = { name, value };
      }
    }
    const record = () => {
      if (destination === "run") current();
      if (destination === "reuse" || destination === "decline") current(claim);
      update({ ...card, outcome });
      store.recordAction({ at: clock().toISOString(), actor: thread.owner, repo: thread.repo, taskId: null, runId: null,
        action: destination === "decline" ? "Secret declined" : destination === "reuse" ? "Secret used" : saved,
        outcome, source: "access", detail: name });
    };
    if (destination !== "run") {
      store.transact(record);
      recorded = true;
    }
    const prompt = destination === "decline" ? name + " was declined. Continue without it."
      : grant ? name + " is in this turn’s environment. Continue without printing or storing its value."
      : name + " is saved in GitHub. You do not have the value. Continue.";
    const sent = await host.sendMessage({ owner: thread.owner, threadId: thread.id, requestId: claim, prompt, displayPrompt: "",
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
