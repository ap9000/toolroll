import { useContext, useRef, useState } from "react";
import type { DirectChatDetail } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { FormToken } from "../ui/index.js";
import { KButton, KInput, KSelect } from "../ui/kit/index.js";

export type Card = NonNullable<DirectChatDetail["turns"][number]["secretCard"]>;

export function SecretCard({ card, thread, turn, refresh }: { card: Card; thread: string; turn: string; refresh: () => void }) {
  const csrf = useContext(FormToken);
  const field = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [destination, choose] = useState(card.local ? "local" : "run");
  const [busy, setBusy] = useState(false);
  const [error, report] = useState("");
  const [done, finish] = useState("");
  const result = card.result || done;
  const variable = <code className="k-mono">{card.name}</code>;
  if (result) return <>
    <p className="dc-secret-line" role="status">{variable} · {result}</p>
    {error && <span role="alert">{error}</span>}
  </>;
  const items: [string,string][] = [["run","This run only"]];
  if (card.replace !== null) items.push(["env","Project .env"]);
  if (card.local) items.push(["local",card.local]);
  if (card.github) items.push(["github","GitHub repo secret"]);

  async function answer(choice: string) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    report("");
    try {
      const body = new URLSearchParams({ csrf, turn, secretCard: card.id, destination: choice });
      if (choice !== "decline" && choice !== "reuse") body.set("secretValue", field.current?.value ?? "");
      if (choice === "env" && card.replace) body.set("replace","yes");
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
      finish(choice === "decline" ? "Declined" : card.reuse ?? items.find(([id]) => id === choice)![1]);
      refresh();
    } catch {
      report("Couldn’t confirm the answer. Check your connection and refresh this chat.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <form className="dc-secret" autoComplete="off" method="post" onSubmit={event => {
    event.preventDefault();
    void answer(card.reuse ? "reuse" : destination);
  }}>
    <span className="dc-secret-from">Direct Chat · <bdi>{card.chat}</bdi></span>
    <label htmlFor={"secret-" + card.id}><strong>{card.label}</strong> {variable}</label>
    {card.why && <span>{card.why}</span>}
    {card.reuse ? <span>{card.reuse}</span> : <>
      <KInput id={"secret-" + card.id} ref={field} type="password" required autoComplete="off" disabled={busy} />
      {destination === "env" && card.replace && <span>This replaces {variable} in .env.</span>}
      {destination === "github" && <span>Save to {card.github} without sharing the value with the agent.</span>}
    </>}
    {error && <span role="alert">{error}</span>}
    <div className="dc-secret-actions">
      {!card.reuse && <KSelect aria-label="Destination" items={items} value={destination} disabled={busy} onChange={e => choose(e.target.value)} />}
      <KButton variant="ghost" label="Not now" disabled={busy} onClick={() => void answer("decline")} />
      <KButton type="submit" variant="primary" label={card.reuse ? "Continue" : "Save securely"} disabled={busy} />
    </div>
  </form>;
}
