import { useEffect, useRef, useState } from "react";
import type { LeadPin, TeamResponse } from "../team-contract.js";
import { keyed } from "./mutation-key.js";

const pinsChanged = "so:lead-pins-changed";

export function pinHref(pin: LeadPin) {
  if (pin.scope) return "/chat?" + pin.scope.kind + "=" + encodeURIComponent(pin.scope.key);
  return pin.thread ? "/chat?private=1" : "/chat?lead=" + encodeURIComponent(pin.leadId);
}

/** Invalidate shortcuts after a write. Never share an account's fetched profiles between pages. */
export function useLeadPins(csrf: string, enabled = true) {
  const [pins, setPins] = useState<LeadPin[] | null>();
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
    if (!enabled) { setPins(undefined); setError(""); return; }
    const refresh = () => { void reload(); };
    refresh();
    window.addEventListener(pinsChanged, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      version.current++;
      window.removeEventListener(pinsChanged, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [csrf, enabled]);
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
  return { pins: pins ?? null, loading: pins === undefined, saving, error, reload, move, pin: (leadId: string, pinned: boolean) => save("pin", { leadId, pinned }) };
}

export function refreshLeadPins() { window.dispatchEvent(new Event(pinsChanged)); }
