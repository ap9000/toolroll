import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DirectChatStarted } from "../contracts/engine-api.js";
import { findSecret, NAME_WORDS, secretCommand, type SecretSpot } from "../secret-shapes.js";
import { recordDirectChatTools, type Store } from "../store.js";
import type { DirectChatThreadRow } from "./direct-host.js";
import { checkValue } from "./secret-destinations.js";
import { permittedSecret } from "./secret-request.js";

/** Present only when a signed-in person typed this message, in a client that may answer cards here. */
export type Typed = {
  /** The client can show the choice when the message holds a key. */
  asks: boolean;
  /** What an earlier answer gave this client for sending exactly this message. */
  anyway?: string | undefined;
};
type Choice = NonNullable<Extract<DirectChatStarted, { ok: false }>["pastedSecret"]>;
export type Refused = { ok: false; status: number; error: string; pastedSecret?: Choice };

const NAMES: Record<string, string> = {
  "private-key": "PRIVATE_KEY", "putty-private-key": "PRIVATE_KEY", "aws-access-key": "AWS_ACCESS_KEY_ID", "aws-secret-key": "AWS_SECRET_ACCESS_KEY",
  "github-token": "REPO_TOKEN", "gitlab-token": "GITLAB_TOKEN", "npm-auth-token": "REGISTRY_TOKEN", "slack-token": "SLACK_TOKEN", "stripe-key": "STRIPE_KEY",
  "openai-key": "AI_API_KEY", "telegram-bot-token": "BOT_TOKEN", "discord-bot-token": "DISCORD_BOT_TOKEN",
};
/** The name written beside the key, or a plain one for its kind. */
export function secretName(text: string, spot: SecretSpot): string {
  const written = /(?<![A-Z0-9_])([A-Z][A-Z0-9_]*)["']?\s*[:=]\s*["']?$/.exec(text.slice(Math.max(0, spot.start - 100), spot.start))?.[1];
  const key = text.slice(spot.start, spot.end);
  const usual = key.startsWith("whsec_") ? "STRIPE_WEBHOOK_SECRET"
    : spot.kind === "password-in-url" ? /^(?:postgres|mysql|mariadb|mongodb|redis|mssql|sqlserver)/i.test(key) ? "DATABASE_URL" : "SERVICE_URL" : NAMES[spot.kind];
  return [written, usual].find(name => name !== undefined && permittedSecret(name)) ?? "API_KEY";
}

/** What `/secret` asks for, or why no card can take that name. */
export function askedSecret(text: string): { name: string | null } | Refused | null {
  const asked = secretCommand(text);
  return asked && (asked.long || (asked.name !== null && !permittedSecret(asked.name))) ? { ok: false, status: 400, error: NAME_WORDS } : asked;
}

/**
 * The answer to a message that holds a key, before anything of it is saved: where the key is, never the key. Null sends it.
 * The yes is a seal over this text, chat and request id. A request id is used once, so the yes is too.
 */
export function pastedSecret(seal: Buffer, typed: Typed | undefined, message: { owner: string; chat: string; requestId: string; text: string }, cards: boolean): Refused | null {
  const spot = typed?.asks ? findSecret(message.text) : null;
  if (!spot) return null;
  const { owner, chat, requestId, text } = message;
  const yes = createHmac("sha256", seal).update(JSON.stringify([owner, chat, requestId, text])).digest("hex");
  if (/^[0-9a-f]{64}$/.test(typed?.anyway ?? "") && timingSafeEqual(Buffer.from(typed!.anyway!), Buffer.from(yes))) return null;
  let fits = cards;
  try { checkValue(text.slice(spot.start, spot.end)); } catch { fits = false; }
  return { ok: false, status: 409, error: spot.kind === "password-in-url" ? "This link has a password in it." : "This looks like a key.",
    pastedSecret: { start: spot.start, length: spot.end - spot.start, ...(fits ? { name: secretName(text, spot) } : {}), sendAnyway: yes } };
}

/** Puts a person's own card on a turn that only holds it. The agent never sees the turn. */
export function openSecretCard(store: Store, thread: DirectChatThreadRow, turnId: string, name: string | null, ignored: boolean, now: Date) {
  const at = now.toISOString();
  recordDirectChatTools(store, { turnId, threadId: thread.id, person: thread.owner, repo: thread.repo, agent: thread.provider },
    JSON.stringify({ tools: [], secret: { name: name ?? "", label: "Secret", person: true, ignored, id: randomBytes(16).toString("hex"), at } }), now);
  store.handle.prepare("INSERT INTO direct_chat_custody (turn_id, settled_at) VALUES (?, ?)").run(turnId, at);
}
