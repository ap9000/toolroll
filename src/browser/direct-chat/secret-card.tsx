import { useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DirectChatDetail } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { FormToken } from "../ui/index.js";
import { KButton, KInput, KSelect } from "../ui/kit/index.js";

export type Card = NonNullable<DirectChatDetail["turns"][number]["secretCard"]>;

function keepEscapeHere(event: KeyboardEvent) {
  if (event.key === "Escape") event.stopPropagation();
}

export function SecretCard({ card, thread, turn, refresh, inline }: { inline?: boolean; card: Card; thread: string; turn: string; refresh: () => void }) {
  const csrf = useContext(FormToken);
  const field = useRef<HTMLInputElement>(null);
  const receipt = useRef<HTMLParagraphElement>(null);
  const sending = useRef(false);
  const [selected, choose] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState("");
  const [done, finish] = useState("");
  useEffect(() => { if (done) receipt.current?.focus(); }, [done]);
  const result = done || (!busy && card.result);
  const variable = <span className="dc-secret-name">{card.name}</span>;
  const source = !inline && <span>Direct Chat · <bdi>{card.chat}</bdi></span>;
  if (result) return <>
    {source}
    <p className="dc-secret-line" ref={receipt} tabIndex={-1} onKeyDown={keepEscapeHere}>{variable} · {result}</p>
    {error && <span role="alert">{error}</span>}
  </>;
  const saved = card.reuse ?? card.replaceAt;
  const store = saved === "Project .env" ? "env" : saved?.startsWith("GitHub") ? "github" : "local";
  const items: [string,string][] = [["run","This run only"]];
  if (card.replace !== null) items.push(["env","Project .env"]);
  if (card.local) items.push(["local",card.local]);
  if (card.github) items.push(["github","GitHub repo secret"]);
  const choices: [string,string][] = card.reuse ? [["reuse", "Use saved · " + card.reuse], [store, "Replace · " + card.reuse]] : items;
  const destination = choices.find(([key]) => key === selected)?.[0] ?? (card.reuse ? "reuse" : saved && items.some(([key]) => key === store) ? store : card.local ? "local" : "run");
  const replacing = destination === "env" ? card.replace : destination === "local" ? card.localSaved : destination === "github" && store === "github";
  const id = "secret-" + card.id;

  async function answer(choice: string) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    report("");
    try {
      const target = choice === "reuse" && store !== "github" ? "reuse-" + store : choice;
      const body = new URLSearchParams({ csrf, turn, secretCard: card.id, destination: target });
      if (choice !== "decline" && choice !== "reuse") {
        body.set("secretValue", field.current?.value ?? "");
        if (replacing) body.set("replace","yes");
      }
      if (choice === "github" && card.github) body.set("githubRepo",card.github);
      const res = await fetch("/engine/direct-chats/" + thread + "/messages", {
        method: "POST", credentials: "same-origin", mode: "same-origin", referrerPolicy: "same-origin", redirect: "error", cache: "no-store",
        headers: keyed({ accept: "application/json" }), body,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        report(data.error || "Couldn’t confirm the save. Refresh this chat.");
        if (res.status === 409) refresh();
        return;
      }
      if (field.current) field.current.value = "";
      finish(choice === "decline" ? "Declined" : card.reuse ?? (choice === "github" ? "GitHub repo secret · " + card.github : items.find(([key]) => key === choice)![1]));
      refresh();
    } catch {
      report("Couldn’t confirm the answer. Check your connection and refresh this chat.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <form className="dc-ask dc-secret" autoComplete="off" method="post" onSubmit={event => {
    event.preventDefault();
    void answer(destination);
  }} onKeyDown={keepEscapeHere}>
    {source}
    <label htmlFor={destination === "reuse" ? id + "-choice" : id}>{card.label}</label>
    {variable}
    {card.why && <span>{card.why}</span>}
    {replacing && <span id={id + "-replace"}>This replaces the saved {variable}.</span>}
    {destination === "github" && <span>Save to {card.github} without sharing the value with the agent.</span>}
    {destination !== "reuse" && <KInput id={id} ref={field} type="password" required autoComplete="off" disabled={busy}
      aria-invalid={!!error} aria-describedby={[replacing && id + "-replace", error && id + "-error"].filter(Boolean).join(" ") || undefined} />}
    {error && <span id={id + "-error"} role="alert">{error}</span>}
    <div className="dc-secret-actions">
      <KSelect id={id + "-choice"} aria-label="Destination" items={choices} value={destination} disabled={busy} onChange={e => choose(e.target.value)} />
      <span>
        <KButton variant="ghost" label="Not now" disabled={busy} onClick={() => void answer("decline")} />
        <KButton type="submit" variant="primary" label={destination === "reuse" ? "Continue" : "Save securely"} disabled={busy} />
      </span>
    </div>
  </form>;
}
