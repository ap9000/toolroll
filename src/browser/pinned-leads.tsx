import type { LeadPin, TeamResponse } from "../team-contract.js";
import { keyed } from "./mutation-key.js";
import { AgentFace } from "./ui/agent-face.js";
import { useEffect, useRef, useState } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { KButton } from "./ui/kit/index.js";

const pinsChanged = "so:lead-pins-changed";

export function pinHref(pin: LeadPin) {
  if (pin.scope) return "/chat?" + pin.scope.kind + "=" + encodeURIComponent(pin.scope.key);
  return pin.thread ? "/chat?private=1" : "/chat?lead=" + encodeURIComponent(pin.leadId);
}

/** Invalidate shortcuts after a write. Never share an account's fetched profiles between pages. */
export function useLeadPins(csrf: string) {
  const [pins, setPins] = useState<LeadPin[] | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const version = useRef(0);
  const writing = useRef(false);
  async function request(operation: "pins" | "pin" | "reorder-pins", args: Record<string, unknown>) {
    const response = operation === "pins"
      ? await fetch("/api/team?pins=1", { credentials: "same-origin", cache: "no-store" })
      : await fetch("/api/team", {
          method: "POST", credentials: "same-origin", cache: "no-store",
          headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf }),
          body: JSON.stringify({ operation, args }),
        });
    const reply = await response.json() as TeamResponse;
    if (!reply.ok && operation === "pins" && reply.code === "forbidden") return null;
    if (!reply.ok) throw new Error(reply.code === "conflict" ? "The pinned Leads changed. Check the order and try again." : reply.message);
    const rows = (reply.result as { pins?: LeadPin[] } | undefined)?.pins;
    if (!Array.isArray(rows)) throw new Error("Pinned Leads are unavailable.");
    return rows;
  }
  async function reload() {
    if (writing.current) return;
    const token = ++version.current;
    try {
      const rows = await request("pins", {});
      if (token === version.current) { setPins(rows); setError(""); }
    } catch {
      if (token === version.current) { setPins(null); setError("Couldn’t load pinned Leads."); }
    }
  }
  useEffect(() => {
    const refresh = () => { void reload(); };
    refresh();
    window.addEventListener(pinsChanged, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      version.current++;
      window.removeEventListener(pinsChanged, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [csrf]);
  async function save(operation: "pin" | "reorder-pins", args: Record<string, unknown>) {
    if (writing.current) return;
    writing.current = true;
    version.current++;
    setSaving(true);
    setError("");
    try {
      setPins(await request(operation, { ...args, requestId: crypto.randomUUID() }));
    } catch (e) {
      // A concurrent edit wins. Re-read the order and let the person decide whether to try again.
      try { setPins(await request("pins", {})); } catch { setPins(null); }
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message : "Couldn’t save pinned Leads.");
    } finally {
      window.dispatchEvent(new Event(pinsChanged));
      writing.current = false;
      setSaving(false);
    }
  }
  function move(index: number, offset: number) {
    if (!pins || !pins[index + offset]) return;
    const expected = pins.map(pin => pin.leadId);
    const leadIds = [...expected];
    leadIds.splice(index + offset, 0, ...leadIds.splice(index, 1));
    void save("reorder-pins", { expected, leadIds });
  }
  return { pins, saving, error, reload, move, pin: (leadId: string, pinned: boolean) => save("pin", { leadId, pinned }) };
}

export function refreshLeadPins() { window.dispatchEvent(new Event(pinsChanged)); }

export default function PinnedLeads({ workspace }: { workspace: BrowserWorkspace }) {
  const { pins, error, reload } = useLeadPins(workspace.csrf);
  if (error) return <KButton variant="ghost" label="Retry loading pinned Leads" onClick={() => void reload()} />;
  if (!pins?.length) return null;
  const active = workspace.team?.selected?.leadId ?? new URL(workspace.path, "http://local").searchParams.get("lead");
  return <section aria-label="Pinned Leads" className="so-rail-projects" style={{ overflowY: "auto", maxHeight: "36vh", minHeight: 68 }}>
    <p className="so-rail-h">Pinned Leads</p>
    {pins.map(row => <a className="so-nav so-nav-sub" key={row.leadId} href={pinHref(row)}
      aria-current={active === row.leadId ? "page" : undefined} title={[row.name, row.domain_summary].filter(Boolean).join(" · ")}>
      <AgentFace shape={row.avatar_shape} color={row.avatar_color} accessory={row.avatar_accessory}
        size={26} status={row.status === "paused" ? "waiting" : "unknown"} />
      <span className="so-nav-l">{row.name}</span>{row.status === "paused" && <span className="so-nav-n">Paused</span>}
    </a>)}
  </section>;
}
