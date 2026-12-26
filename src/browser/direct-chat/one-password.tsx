import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DirectChatSecretChoices } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { KButton, KInput } from "../ui/kit/index.js";

type Choice = Extract<DirectChatSecretChoices, { ok: true }>["choices"][number];
const SHOWN = 100;
const lost = "Couldn’t reach 1Password. Check your connection and try again.";

/** Choosing an item, then a field when it has more than one. The names stay in this component. */
export function OnePasswordPicker({ thread, fields, waiting, pick, cancel }: {
  thread: string; fields: Record<string, string>; waiting: string;
  pick: (chosen: { id: string; name: string }) => void; cancel: (error?: string) => void;
}) {
  const asking = useRef<AbortController>(null);
  const search = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<Choice[]>();
  const [item, setItem] = useState<Choice>();
  const [choices, setChoices] = useState<Choice[]>();
  const [busy, setBusy] = useState(true);
  const [find, setFind] = useState("");
  const [error, setError] = useState("");

  async function load(chosen?: Choice) {
    asking.current?.abort();
    const mine = asking.current = new AbortController();
    setBusy(true);
    setError("");
    let data: DirectChatSecretChoices;
    try {
      const res = await fetch("/engine/direct-chats/" + thread + "/secret-choices", {
        method: "POST", credentials: "same-origin", mode: "same-origin", referrerPolicy: "same-origin", redirect: "error", cache: "no-store", signal: mine.signal,
        headers: keyed({ accept: "application/json" }), body: new URLSearchParams({ ...fields, ...(chosen ? { secretRef: chosen.id } : {}) }),
      });
      data = await res.json();
    } catch { data = { ok: false, error: lost }; }
    if (mine.signal.aborted) return;
    setBusy(false);
    if (!data.ok) {
      if (chosen) setError(data.error || lost);
      else cancel(data.error || lost);
    } else if (!chosen) setItems(data.choices);
    else if (data.choices.length === 1) pick({ id: data.choices[0]!.id, name: chosen.name + " · " + data.choices[0]!.name });
    else {
      setItem(chosen);
      setChoices(data.choices);
    }
  }
  useEffect(() => {
    void load();
    return () => asking.current?.abort();
    // One question to 1Password for each opening of the list.
  }, []);
  useEffect(() => {
    // Focus stays here while it waits, so Escape still cancels.
    if (busy) box.current?.focus();
    else if (choices) box.current?.querySelector<HTMLElement>("li button")?.focus();
    else search.current?.focus();
  }, [busy, choices]);

  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = choices ?? items?.filter(one => words.every(word => (one.name + " " + (one.vault ?? "")).toLowerCase().includes(word))) ?? [];

  function move(event: KeyboardEvent) {
    if (event.key === "Escape") return cancel();
    // Enter in the search field never chooses. The order follows words an agent wrote.
    if (event.key === "Enter" && event.target === search.current) return event.preventDefault();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const stops = [...box.current!.querySelectorAll<HTMLElement>("input, li button")];
    stops[stops.indexOf(document.activeElement as HTMLElement) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  return <div className="dc-secret-pick" ref={box} role="group" aria-label="1Password" tabIndex={-1} onKeyDown={move}>
    {busy ? <span role="status">{waiting}</span> : <>
      {choices ? <span><bdi>{item!.name}</bdi></span>
        : <KInput ref={search} type="search" aria-label="Search 1Password" placeholder="Search 1Password" autoComplete="off" value={find} onChange={e => setFind(e.target.value)} />}
      {error && <span role="alert">{error}</span>}
      <ul aria-label={choices ? "Fields" : "Items"}>
        {matching.slice(0, choices ? undefined : SHOWN).map(one => <li key={one.id}>
          <button type="button" onClick={() => choices ? pick({ id: one.id, name: item!.name + " · " + one.name }) : void load(one)}>
            <bdi>{one.name}</bdi>{one.vault && <span><bdi>{one.vault}</bdi></span>}
          </button>
        </li>)}
      </ul>
      {matching.length === 0 && <span role="status">{items?.length ? "No matches" : "No items in 1Password"}</span>}
      {!choices && matching.length > SHOWN && <span>Search to see the rest.</span>}
    </>}
    <div className="dc-secret-actions">
      {choices && !busy && <KButton variant="ghost" label="Back" onClick={() => setChoices(undefined)} />}
      <KButton variant="ghost" label="Cancel" onClick={() => cancel()} />
    </div>
  </div>;
}
