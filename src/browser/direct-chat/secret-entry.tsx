import { useEffect, useId, useRef, useState } from "react";
import type { DirectChatStarted } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { KButton, KInput } from "../ui/kit/index.js";
import type { Card } from "./secret-card.js";

export type Pasted = NonNullable<Extract<DirectChatStarted, { ok: false }>["pastedSecret"]> & { words: string };

export async function postChat(path: string, fields: Record<string, string>): Promise<DirectChatStarted> {
  try {
    const res = await fetch("/engine/direct-chats" + path, {
      method: "POST", credentials: "same-origin", mode: "same-origin", referrerPolicy: "same-origin", redirect: "error", cache: "no-store",
      headers: keyed({ accept: "application/json" }), body: new URLSearchParams(fields),
    });
    const data = await res.json() as DirectChatStarted;
    return data.ok || data.error ? data : { ok: false, error: "Couldn’t send that. Refresh this chat." };
  } catch { return { ok: false, error: "Couldn’t reach Toolroll. Check your connection and try again." }; }
}

/** The message with its key taken out, and what goes on the card. `placed`: the names this message was given before, so
 * a second key of the same kind never replaces the first. */
export function cutSecret(text: string, { start, length, name: suggested }: Pasted, placed: string[]) {
  let before = text.slice(0, start), name = suggested;
  const after = text.slice(start + length);
  if (name && before.endsWith(name + "=")) before = before.slice(0, -name.length - 1);
  // A card takes a name of up to 40 characters.
  else for (let n = 2; name && placed.includes(name); n++) name = suggested!.slice(0, 39 - String(n).length) + "_" + n;
  return { name, value: text.slice(start, start + length), rest: (before + after).trim() ? before + (name ?? "") + after : "" };
}

/** Where a message's key is in the words still being written, or null when it isn't there. Files were named after the
 * words, and the words were trimmed first. */
export function inDraft(draft: string, sent: string, found: Pasted): Pasted | null {
  const start = found.start + (/^\s/.test(sent) ? 0 : draft.length - draft.trimStart().length);
  return start + found.length <= draft.trimEnd().length ? { ...found, start } : null;
}

export const CARD_LATE = "Couldn’t show the card. Your message is still here. Try again.";

/** One line over the composer. Return takes the safe choice, and nothing when there is none. Escape goes back to the message. */
export function PastedSecret({ found, busy, save, send, back }: { found: Pasted; busy: boolean; save: (() => void) | null; send: () => void; back: () => void }) {
  const id = useId(), row = useRef<HTMLDivElement>(null);
  useEffect(() => { (save ? row.current?.querySelector("button") : row.current)?.focus(); }, [found]);
  return <div className="dc-switch-row dc-pasted" role="group" tabIndex={-1} aria-labelledby={id} ref={row} onKeyDown={event => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    back();
  }}>
    <span id={id} className="dc-switch-row-text">{found.words}</span>
    <span className="dc-pasted-choices">
      {save && <KButton variant="tinted" sm label={found.name ? "Save it safely" : "Take it out"} disabled={busy} onClick={save} />}
      <KButton variant="ghost" sm label="Send anyway" disabled={busy} onClick={send} />
    </span>
  </div>;
}

/** The first step of a card opened without a name. */
export function SecretName({ card, thread, turn, csrf, focus, refresh, leave }: { card: Card; thread: string; turn: string; csrf: string; focus: boolean; refresh: () => void; leave: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, report] = useState("");
  const id = "secret-name-" + card.id;
  useEffect(() => { if (focus) field.current?.focus(); }, []);
  async function answer(fields: Record<string, string>, then?: () => void) {
    setBusy(true);
    report("");
    const data = await postChat("/" + thread + "/messages", { csrf, turn, secretCard: card.id, ...fields });
    setBusy(false);
    if (!data.ok) return report(data.error);
    refresh();
    then?.();
  }
  return <form className="dc-ask dc-secret" autoComplete="off" method="post" onSubmit={event => {
    event.preventDefault();
    if (!busy) void answer({ secretName: field.current?.value ?? "" });
  }} onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}>
    <label htmlFor={id}>Name the secret</label>
    <KInput id={id} ref={field} required maxLength={40} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="STRIPE_KEY" disabled={busy}
      aria-invalid={!!error} aria-describedby={error ? id + "-error" : undefined} />
    {error && <span id={id + "-error"} role="alert">{error}</span>}
    <div className="dc-secret-actions">
      <span>
        <KButton variant="ghost" label="Not now" disabled={busy} onClick={() => void answer({ destination: "decline" }, leave)} />
        <KButton type="submit" variant="primary" label="Continue" disabled={busy} />
      </span>
    </div>
  </form>;
}
