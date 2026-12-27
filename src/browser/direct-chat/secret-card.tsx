import { useCallback, useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DirectChatDetail } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { FormToken } from "../ui/index.js";
import { KButton, KInput, KSelect } from "../ui/kit/index.js";
import { OnePasswordPicker } from "./one-password.js";

export type Card = NonNullable<DirectChatDetail["turns"][number]["secretCard"]>;

function keepEscapeHere(event: KeyboardEvent) {
  if (event.key === "Escape") event.stopPropagation();
}

/** `typed`: the person just opened this card, with the key they pasted or nothing yet. */
export function SecretCard({ card, thread, turn, refresh, inline, typed }: { inline?: boolean; card: Card; thread: string; turn: string; refresh: (answered?: boolean) => void; typed?: string | undefined }) {
  const csrf = useContext(FormToken);
  const field = useRef<HTMLInputElement>(null);
  const [mine, forget] = useState(typed);
  const place = useCallback((node: HTMLInputElement | null) => {
    field.current = node;
    if (!node || mine === undefined) return;
    node.value = mine;
    node.focus();
  }, [mine]);
  // A saved secret needs no field, so the choice is where to begin.
  useEffect(() => { if (typed !== undefined && !field.current) document.getElementById("secret-" + card.id + "-choice")?.focus(); }, []);
  const receipt = useRef<HTMLParagraphElement>(null);
  const chosen = useRef<HTMLSpanElement>(null);
  const sending = useRef(false);
  const asking = useRef<AbortController>(null);
  const [selected, choose] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState("");
  const [done, finish] = useState("");
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<{ id: string; name: string }>();
  useEffect(() => { if (done) receipt.current?.focus(); }, [done]);
  useEffect(() => { if (picked) chosen.current?.focus(); }, [picked]);
  // Leaving the chat ends a wait for 1Password, and its prompt.
  useEffect(() => () => asking.current?.abort(), []);
  const result = done || (!busy && card.result);
  const variable = <span className="dc-secret-name">{card.name || card.label}</span>;
  const source = !inline && <span>Direct Chat · <bdi>{card.chat}</bdi></span>;
  if (result) return <>
    {source}
    <p className="dc-secret-line" ref={receipt} tabIndex={-1} onKeyDown={keepEscapeHere}>{variable} · {result}</p>
    {error && <span role="alert">{error}</span>}
  </>;
  const saved = card.reuse ?? card.replaceAt;
  const vaulted = saved === "1Password";
  const store = vaulted ? "1password" : saved === "Project .env" ? "env" : saved?.startsWith("GitHub") ? "github" : "local";
  const items: [string,string][] = [["run","This run only"]];
  if (card.replace !== null) items.push(["env","Project .env"]);
  if (card.local) items.push(["local",card.local]);
  if (card.github) items.push(["github","GitHub repo secret"]);
  const reuse: [string,string][] = card.reuse ? [["reuse", "Use saved · " + card.reuse]] : [];
  const choices: [string,string][] = picked ? [["1password", "Keep in 1Password"], ...items]
    : card.reuse && !vaulted ? [...reuse, [store, "Replace · " + card.reuse]] : [...reuse, ...items];
  const destination = choices.find(([key]) => key === selected)?.[0] ?? (picked ? "1password" : card.reuse && !mine ? "reuse" : saved && items.some(([key]) => key === store) ? store : card.local ? "local" : "run");
  const replacing = destination === "env" ? card.replace : destination === "local" ? card.localSaved : destination === "github" && store === "github";
  const id = "secret-" + card.id;
  const waits = picked || (destination === "reuse" && vaulted) ? card.onePassword : undefined;

  const from1Password = picked?.name ?? (waits && "Saved item");

  function stopPicking(problem = "") {
    setPicking(false);
    report(problem);
    focusSource();
  }
  // What the card would use now: the chosen or saved item, or else the field.
  function focusSource() {
    requestAnimationFrame(() => (chosen.current ?? field.current)?.focus());
  }

  async function answer(choice: string) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    report("");
    const leaving = waits && choice !== "decline" ? asking.current = new AbortController() : null;
    try {
      const target = choice === "reuse" && (store === "env" || store === "local") ? "reuse-" + store : choice;
      const body = new URLSearchParams({ csrf, turn, secretCard: card.id, destination: target });
      if (choice !== "decline" && choice !== "reuse") {
        if (picked) body.set("secretRef", picked.id);
        else body.set("secretValue", field.current?.value ?? "");
        if (replacing) body.set("replace","yes");
      }
      if (choice === "github" && card.github) body.set("githubRepo",card.github);
      const res = await fetch("/engine/direct-chats/" + thread + "/messages", {
        method: "POST", credentials: "same-origin", mode: "same-origin", referrerPolicy: "same-origin", redirect: "error", cache: "no-store", signal: leaving?.signal ?? null,
        headers: keyed({ accept: "application/json" }), body,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        report(data.error || "Couldn’t confirm the save. Refresh this chat.");
        if (res.status === 409) refresh();
        return;
      }
      if (field.current) field.current.value = "";
      forget(undefined);
      finish(choice === "decline" ? "Declined" : choice === "reuse" ? card.reuse! : choice === "1password" ? "1Password" : choice === "github" ? "GitHub repo secret · " + card.github : items.find(([key]) => key === choice)![1]);
      setPicked(undefined);
      refresh(true);
    } catch {
      report("Couldn’t confirm the answer. Check your connection and refresh this chat.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <form className="dc-ask dc-secret" autoComplete="off" method="post" onSubmit={event => {
    event.preventDefault();
    if (!picking) void answer(destination);
  }} onKeyDown={keepEscapeHere}>
    {source}
    <label htmlFor={destination === "reuse" ? id + "-choice" : id}>{card.label}</label>
    {variable}
    {card.why && <span>{card.why}</span>}
    {replacing && <span id={id + "-replace"}>This replaces the saved {variable}.</span>}
    {destination === "github" && <span>Save to {card.github} without sharing the value with the agent.</span>}
    {destination !== "reuse" && <div className="dc-secret-field" hidden={picking || !!picked}>
      <KInput id={id} ref={place} type="password" required autoComplete="off" disabled={busy || picking || !!picked}
        aria-invalid={!!error} aria-describedby={[replacing && id + "-replace", error && id + "-error"].filter(Boolean).join(" ") || undefined} />
      {card.onePassword && <KButton variant="ghost" label="Use 1Password" disabled={busy} onClick={() => { report(""); setPicking(true); }} />}
    </div>}
    {picking && <OnePasswordPicker thread={thread} fields={{ csrf, turn, secretCard: card.id }} waiting={card.onePassword ?? ""}
      cancel={stopPicking} pick={one => { choose(undefined); setPicked(one); setPicking(false); }} />}
    {from1Password && !picking && <div className="dc-secret-field">
      <span ref={chosen} tabIndex={-1}><bdi>{from1Password}</bdi></span>
      <KButton variant="ghost" label="Change" disabled={busy} onClick={() => { report(""); setPicking(true); }} />
      {picked && <KButton variant="ghost" label="Clear" disabled={busy} onClick={() => { report(""); choose(card.reuse && !vaulted ? store : undefined); setPicked(undefined); focusSource(); }} />}
    </div>}
    {busy && !picking && waits && <span role="status">{waits}</span>}
    {error && <span id={id + "-error"} role="alert">{error}</span>}
    {!picking && <div className="dc-secret-actions">
      <KSelect id={id + "-choice"} aria-label="Destination" items={choices} value={destination} disabled={busy} onChange={e => choose(e.target.value)} />
      <span>
        <KButton variant="ghost" label="Not now" disabled={busy} onClick={() => void answer("decline")} />
        <KButton type="submit" variant="primary" label={destination === "reuse" || destination === "1password" ? "Continue" : "Save securely"} disabled={busy} />
      </span>
    </div>}
  </form>;
}
