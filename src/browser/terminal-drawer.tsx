import { useEffect, useState } from "react";
import { KLinkButton, KNote, KOverlay } from "./ui/kit/index.js";

type Session = { id: string; project: string; branch: string; endedAt: string | null };

/** Reuse the terminal service's list. Opening a session still goes through /term. */
export default function Terminals({ trigger, onClose }: { trigger: HTMLElement; onClose: () => void }) {
  const [rows, setRows] = useState<Session[] | null>(null);
  const [message, setMessage] = useState("Loading terminals…");
  useEffect(() => {
    const stop = new AbortController();
    void fetch("/term/state", { signal: stop.signal, cache: "no-store", headers: { accept: "application/json" } }).then(async response => {
      if (!response.ok || response.redirected) throw Error();
      const state = await response.json();
      setRows(state.sessions.filter((s: Session) => s.endedAt === null));
      setMessage(state.problem || "No running terminals.");
    }).catch(() => { if (!stop.signal.aborted) setMessage("Couldn’t load terminals."); });
    return () => stop.abort();
  }, []);
  return <KOverlay title="Terminals" kind="drawer" trigger={trigger} onClose={onClose}>
    {rows?.length ? rows.map(row => <a key={row.id} className="so-nav" href={`/term/${encodeURIComponent(row.id)}`}>
      <span className="so-nav-l">{row.project} · {row.branch}</span></a>) : <KNote>{message}</KNote>}
    <KLinkButton href="/term" label="Open terminals" variant="ghost" />
  </KOverlay>;
}
