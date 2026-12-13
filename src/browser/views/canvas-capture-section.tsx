import React, { useCallback, useContext, useEffect, useState } from "react";
import { keyed } from "../mutation-key.js";
import { KButton, KLinkButton, KNote, KNotice } from "../ui/kit/index.js";
import { FormToken } from "../ui/post-form.js";
import { KSettingsSection } from "./settings-form.js";

interface Status {
  digest: string | null;
  state: "idle" | "running" | "done" | "failed";
  progress: string | null;
  error: string | null;
}

const OFFLINE = "Couldn’t reach Canvas. Check your Mac’s connection.";

export function CanvasCaptureSection({ repo, href }: { repo: string; href: string | null }): React.ReactElement {
  const [full, setFull] = useState(false);
  useEffect(() => {
    try { setFull(localStorage.getItem("toolroll.fullResolution") === "1"); } catch { /* page only */ }
  }, []);
  const csrf = useContext(FormToken);
  const [status, setStatus] = useState<Status | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const update = useCallback(async (digest?: string) => {
    setSending(true);
    try {
      const response = digest
        ? await fetch("/engine/canvas/capture", {
            method: "POST", headers: keyed({ "content-type": "application/json", accept: "application/json" }),
            body: JSON.stringify({ repo, digest, csrf, ...(full ? { fullResolution: "1" } : {}) }),
          })
        : await fetch("/engine/canvas/status?repo=" + encodeURIComponent(repo), { headers: { accept: "application/json" } });
      const result = await response.json().catch(() => null) as Status | null;
      if (response.ok && result?.state) { setStatus(result); setProblem(null); }
      else setProblem(result?.error ?? OFFLINE);
    } catch {
      setProblem(OFFLINE);
    } finally {
      setSending(false);
    }
  }, [repo, csrf, full]);
  useEffect(() => { void update(); }, [update]);
  useEffect(() => {
    if (status?.state !== "running" || problem) return;
    const timer = setTimeout(() => void update(), 1000);
    return () => clearTimeout(timer);
  }, [status, problem, update]);

  const digest = status?.digest;
  const busy = status?.state === "running";
  const action = problem
    ? <KButton label="Check status" disabled={sending} onClick={() => void update()} />
    : digest && !busy ? <KButton label="Capture screens" disabled={sending} busy={sending && "Starting…"} onClick={() => void update(digest)} /> : null;
  return (
    <KSettingsSection id="canvas" title="Canvas" right={action}>
      <div aria-live="polite">
        {problem || status?.error ? <KNotice>{problem ?? status?.error}</KNotice> :
          <KNote>{!status ? "Checking…" : !digest ? "Set up capture in Canvas on your Mac."
            : busy ? status.progress : status.state === "done" ? "Screens saved in Canvas on your Mac."
            : "Capture desktop and phone screens of your app."}</KNote>}
      </div>
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={full} disabled={busy || sending} onChange={event => {
          setFull(event.target.checked);
          try { localStorage.setItem("toolroll.fullResolution", event.target.checked ? "1" : "0"); } catch { /* page only */ }
        }} />
        Keep images at full resolution
      </label>
      {href && <KLinkButton href={href} variant="ghost" label="Open Canvas" />}
    </KSettingsSection>
  );
}
