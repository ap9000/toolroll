import React, { useCallback, useContext, useEffect, useState } from "react";
import { keyed } from "../mutation-key.js";
import { KButton, KNote, KNotice } from "../ui/kit/index.js";
import { FormToken } from "../ui/post-form.js";
import { KSettingsSection } from "./settings-form.js";

interface Status {
  digest: string | null;
  state: "idle" | "running" | "done" | "failed";
  progress: string | null;
  error: string | null;
}

export function CanvasCaptureSection({ repo }: { repo: string }): React.ReactElement {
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
            body: JSON.stringify({ repo, digest, csrf }),
          })
        : await fetch("/engine/canvas/status?repo=" + encodeURIComponent(repo), { headers: { accept: "application/json" } });
      const result = await response.json() as Status;
      if (!response.ok || !result.state) throw new Error(result.error ?? "Reopen this project to check capture access.");
      setStatus(result);
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof Error && !(error instanceof SyntaxError) && !(error instanceof TypeError)
        ? error.message : "Couldn’t reach Canvas. Check your Mac’s connection.");
    } finally {
      setSending(false);
    }
  }, [repo, csrf]);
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
          <KNote>{!status ? "Checking capture access…" : !digest ? "On your Mac, open Canvas → Set up capture and approve a dev server or HTML files."
            : busy ? status.progress : status.state === "done" ? "Screens saved in Canvas on your Mac."
            : "Capture desktop and phone screens using the target approved on your Mac."}</KNote>}
      </div>
    </KSettingsSection>
  );
}
