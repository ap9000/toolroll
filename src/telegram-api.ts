/** Telegram Bot API transport, credentials, webhook secret/push helpers, network fence, and button primitives. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PhoneLink } from "./chat-channel.js";
import type { TelegramCallbackButton } from "./contracts/telegram-callback.js";
import { envValue } from "./names.js";
import { guardTelegram } from "./outbound-privacy.js";
import type { TelegramEntity } from "./reply-shape.js";

/** The environment name — and therefore the name the builder strips from agents (both names; see names.ts). */
export { TELEGRAM_TOKEN_ENV as TOKEN_ENV, TELEGRAM_TOKEN_ENVS as TOKEN_ENVS } from "./names.js";

/** BotFather's shape: numeric bot id, colon, secret. */
const TOKEN_SHAPE = /^(\d+):[A-Za-z0-9_-]{20,}$/;

/** Minutes after which an unsent reply is considered stale. */
export const UNSENT_REPLY_MS = 2 * 60_000;
export const PAIRING_TTL_MS = 10 * 60_000;
export const BRIDGE_LEASE_MS = 2 * 60_000;
export const DELIVERY_CLAIM_MS = 2 * 60_000;
const TELEGRAM_HOOK_PATH = "/hooks/telegram";
const HOOK_SECRET_FILE = "telegram-hook-secret";


// ---- pushed updates (v98) ----------------------------------------------------

/** The secret Telegram sends with every push (its header), kept beside the database; made once when asked to. */
export function telegramHookSecret(dir: string, make = false): string | null {
  const file = join(dir, HOOK_SECRET_FILE);
  try { const saved = readFileSync(file, "utf8").trim(); if (/^[A-Za-z0-9_-]{32,256}$/.test(saved)) return saved; } catch { /* none yet */ }
  if (!make) return null;
  const made = randomBytes(32).toString("base64url");
  writeFileSync(file, made, { mode: 0o600 });
  chmodSync(file, 0o600);
  return made;
}

/** The address Telegram pushes to: the public hooks address (https only) and /hooks/telegram; null without one. */
export function telegramPushUrl(hooksBase: string | null): string | null {
  if (hooksBase === null) return null;
  try {
    const url = new URL(hooksBase);
    return url.protocol === "https:" ? `${hooksBase.replace(/\/+$/, "")}${TELEGRAM_HOOK_PATH}` : null;
  } catch {
    return null;
  }
}

/** A push is Telegram's when its secret header matches ours (compared in constant time). */
export function pushedByTelegram(header: unknown, secret: string | null): boolean {
  if (secret === null || typeof header !== "string") return false;
  const given = Buffer.from(header), wanted = Buffer.from(secret);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

// ---- the credential --------------------------------------------------------

export type TokenSource = { token: string; botId: string; source: "env" | "file" };

export function loadBotToken(
  env: Record<string, string | undefined>,
  file: string,
): TokenSource | null {
  const fromEnv = envValue(env, "TELEGRAM_TOKEN");
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    const parsed = TOKEN_SHAPE.exec(fromEnv.trim());
    return parsed === null ? null : { token: fromEnv.trim(), botId: parsed[1] as string, source: "env" };
  }
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  const parsed = TOKEN_SHAPE.exec(raw);
  return parsed === null ? null : { token: raw, botId: parsed[1] as string, source: "file" };
}

export function saveBotToken(file: string, token: string): { ok: true } | { ok: false; message: string } {
  if (!TOKEN_SHAPE.test(token.trim())) {
    return {
      ok: false,
      message: "that does not look like a bot token (expected <digits>:<secret>, from @BotFather)",
    };
  }
  writeFileSync(file, `${token.trim()}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { ok: true };
}

export function clearBotToken(file: string): boolean {
  try {
    rmSync(file);
    return true;
  } catch {
    return false;
  }
}

export function redactToken(token: string): string {
  return `…${token.slice(-4)}`;
}

export function scrub(text: string, token: string): string {
  return token === "" ? text : text.split(token).join(redactToken(token));
}

// ---- the transport ---------------------------------------------------------

export type TelegramTransport = (
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  upload?: TelegramUpload,
  more?: readonly TelegramUpload[],
) => Promise<{ ok: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number }; uncertain?: boolean }>;

export type TelegramUpload = { field: "document" | "photo" | `shot${number}`; fileName: string; contentType: "image/png" | "image/jpeg" | "text/plain"; bytes: Buffer };

export const termsUpload = (file: { name: string; text: string }): TelegramUpload => ({ field: "document", fileName: file.name, contentType: "text/plain", bytes: Buffer.from(file.text, "utf8") });

export function createTransport(token: string, timeoutMs = 30_000, fetcher?: typeof fetch): TelegramTransport {
  return guardTelegram(async (method, params, signal, upload, more) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const request: RequestInit = upload === undefined
        ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: controller.signal }
        : { method: "POST", body: multipartOf(params, upload, ...(more ?? [])), signal: controller.signal };
      const response = await (fetcher ?? fetch)(`https://api.telegram.org/bot${token}/${method}`, request);
      const body = (await response.json()) as { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } } | null;
      if (body === null || typeof body !== "object" || Array.isArray(body) || typeof body.ok !== "boolean" || (body.ok && !response.ok)) {
        return { ok: false, description: "Telegram returned an invalid acknowledgement", uncertain: true };
      }
      return {
        ok: body.ok === true,
        result: body.result,
        ...(body.parameters === undefined ? {} : { parameters: body.parameters }),
        ...(typeof body.description !== "string" ? {} : { description: scrub(body.description, token) }),
      };
    } catch (error) {
      return {
        ok: false,
        description: scrub(transportError(error), token),
        uncertain: true,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  });
}

export function networkFence(env: Record<string, string | undefined>): string | null {
  const set = (name: string): boolean => (env[name] ?? "") !== "";
  if (set("CODEX_SANDBOX_NETWORK_DISABLED") || set("CODEX_SANDBOX")) return "a Codex sandbox";
  const agent = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"].some(set);
  const loopbackProxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].some(name => {
    const value = env[name] ?? "";
    if (value === "") return false;
    try { return /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(new URL(value.includes("://") ? value : `http://${value}`).hostname); } catch { return false; }
  });
  return agent && loopbackProxy ? "a Claude Code sandbox" : null;
}

export function networkFenceLine(reason: string): string {
  return `Telegram: not connecting from here — this process runs inside ${reason}, which blocks its network. Replies and notifications go out from the Toolroll service.`;
}

function transportError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  if (cause === undefined || cause === null) return message;
  const code = typeof (cause as { code?: unknown }).code === "string" ? (cause as { code: string }).code : null;
  const detail = cause instanceof Error ? cause.message : String(cause);
  const why = code !== null && !detail.includes(code) ? `${code}: ${detail}` : detail;
  return why === "" || why === message ? message : `${message} (${why.slice(0, 160)})`;
}

export function multipartOf(params: Record<string, unknown>, upload: TelegramUpload, ...more: readonly TelegramUpload[]): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  for (const one of [upload, ...more]) form.append(one.field, new Blob([new Uint8Array(one.bytes)], { type: one.contentType }), one.fileName);
  return form;
}

// ---- pairing & buttons -----------------------------------------------------

export function hashPairingCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

export function mintPairingCode(): string {
  return randomBytes(16).toString("hex");
}

export type InlineButton = TelegramCallbackButton | { text: string; url: string };
export type Keyboard = InlineButton[][];
export type CallbackKeyboard = TelegramCallbackButton[][];

export function phoneLinkButton(origin: string | null, link: PhoneLink | null): InlineButton[] | null {
  if (origin === null || link === null) return null;
  return [{ text: link.label, url: `${origin}${link.path}` }];
}

/** No trusted https origin is configured: one honest line, no localhost, no promise. */
export const NO_PHONE_LINK =
  "Phone access isn't configured. Open Toolroll on your computer.";
/** An origin exists but the card's task is not one this phone may reach now: said as that, never as missing setup. */
export const NO_TASK_LINK =
  "No phone link: this task is outside your connected projects now, so open Toolroll on the computer.";

export function linkNote(origin: string | null, link: PhoneLink | null): string | null {
  if (origin === null) return NO_PHONE_LINK;
  return link === null ? NO_TASK_LINK : null;
}

export function keyboardWith(callbacks: CallbackKeyboard | null, link: InlineButton[] | null): Keyboard | undefined {
  const rows: Keyboard = [...(callbacks ?? []), ...(link === null ? [] : [link])];
  return rows.length === 0 ? undefined : rows;
}

export function keptEntities(raw: unknown[] | undefined, length: number): TelegramEntity[] {
  return (raw ?? []).flatMap((one): TelegramEntity[] => {
    if (typeof one !== "object" || one === null) return [];
    const { type, offset, length: size, url } = one as Record<string, unknown>;
    if (typeof offset !== "number" || typeof size !== "number" || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size <= 0 || offset + size > length) return [];
    if (type === "bold") return [{ type, offset, length: size }];
    return type === "text_link" && typeof url === "string" && /^https?:\/\/\S+$/.test(url) ? [{ type, offset, length: size, url }] : [];
  });
}
