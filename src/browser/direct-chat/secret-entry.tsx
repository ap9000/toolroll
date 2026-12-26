import { useEffect, useId, useRef, useState } from "react";
import { secretCommand } from "../../agent-thread/slash-commands.js";
import type { DirectChatStarted } from "../../contracts/engine-api.js";
import { findSecret } from "../../secret-shapes.js";
import type { TextDraft } from "../draft-history.js";
import { keyed } from "../mutation-key.js";
import { KButton, KInput } from "../ui/kit/index.js";
import type { Card } from "./secret-card.js";

export type Pasted = NonNullable<Extract<DirectChatStarted, { ok: false }>["pastedSecret"]> & { words: string };

/** Text that may hold a key stays on this page: never in a saved draft or its undo history. */
export const mayHoldSecret = (text: string): boolean => findSecret(text) !== null || secretCommand(text)?.extra === true;
export function draftWithout(draft: TextDraft, secret: string): TextDraft {
  const kept = (all: string[] | undefined) => all?.filter(one => one !== secret) ?? [];
  return secret === "" ? draft : { text: draft.text, undo: kept(draft.undo), redo: kept(draft.redo) };
}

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

/** The message with its key taken out, and what goes on the card. `text` is what the engine was sent. */
export function cutSecret(text: string, { start, length, name }: Pasted) {
  let before = text.slice(0, start);
  const after = text.slice(start + length);
  if (name && before.endsWith(name + "=")) before = before.slice(0, -name.length - 1);
  return { value: text.slice(start, start + length), rest: (before + after).trim() ? before + (name ?? "") + after : "" };
}

/** One line over the composer. Return takes the first choice, Escape goes back to the message. */
export function PastedSecret({ found, busy, save, send, back }: { found: Pasted; busy: boolean; save: (() => void) | null; send: () => void; back: () => void }) {
  const id = useId(), row = useRef<HTMLDivElement>(null);
  useEffect(() => { row.current?.querySelector("button")?.focus(); }, [found]);
  return <div className="dc-switch-row dc-pasted" role="group" aria-labelledby={id} ref={row} onKeyDown={event => {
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
