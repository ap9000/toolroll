/**
 * Task-level multiplayer collaboration bar:
 * 1. "Hand off to teammate" control (shown only on multi-user workspaces) calling
 *    `POST /api/handoff/task/:task/assign-person` with CSRF + mutation key.
 * 2. Local code handoff candidate banner (shown only when `toolroll handoff push`
 *    candidates exist for the task) with a 1-click "Queue central check" promotion action.
 */
import { useEffect, useState } from "react";
import { KButton, KChip } from "./ui/kit/index.js";
import { WORKSPACE_NUDGE } from "./live-task.js";
import { keyed } from "./mutation-key.js";
import type { WorkspacePresence } from "./presence.js";

type Candidate = {
  id: string;
  author: string;
  createdAt: string;
  baseCommit?: string | null;
  stale?: boolean;
  files: string[];
  note: string;
  patchSha256: string;
  trust: "unverified";
  promotedAt: string | null;
  promotedBy: string | null;
  runId?: number | null;
  branch?: string | null;
  headCommit?: string | null;
  checkStatus?: "queued" | "not-configured" | "refused" | null;
  checkRequestId?: number | null;
  liveCheckState?: "waiting" | "running" | "passed" | "failed" | "not-run" | null;
  publication?: {
    id: number;
    state: string;
    prNumber: number | null;
    prUrl: string | null;
  } | null;
  canOpenPr?: boolean;
};

export function TaskMultiplayerBar({
  taskId,
  csrf,
  presence,
}: {
  taskId: string;
  csrf: string;
  presence: WorkspacePresence | null;
}) {
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [assignee, setAssignee] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || typeof fetch !== "function") return;
    if (!document.querySelector("[data-workspace-shell]")) return;
    let alive = true;
    const load = () => {
      const req = fetch(`/api/handoff/task/${encodeURIComponent(taskId)}/candidates`, {
        credentials: "same-origin",
        headers: { accept: "application/json", "x-toolroll-read": "prefetch" },
      });
      if (!req || typeof req.then !== "function") return;
      void req
        .then(res => (res && res.ok ? res.json() : null))
        .then((data: unknown) => {
          if (!alive || !data || typeof data !== "object") return;
          const obj = data as { ok?: boolean; candidates?: Candidate[] };
          if (obj.ok === true && Array.isArray(obj.candidates)) setCandidates(obj.candidates);
        })
        .catch(() => { /* observational */ });
    };
    load();
    window.addEventListener(WORKSPACE_NUDGE, load);
    return () => {
      alive = false;
      window.removeEventListener(WORKSPACE_NUDGE, load);
    };
  }, [taskId]);

  const teammates = presence ? presence.accounts.filter(name => name !== presence.me) : [];
  const currentOwner = presence?.owners[taskId] ?? null;

  useEffect(() => {
    if (assignee === "" && teammates.length > 0) setAssignee(teammates[0]!);
  }, [teammates.join(",")]);

  if (teammates.length === 0 && candidates.length === 0) return null;

  const handOff = async () => {
    if (busy !== null || assignee === "") return;
    setBusy("handoff");
    setNotice(null);
    try {
      const res = await fetch(`/api/handoff/task/${encodeURIComponent(taskId)}/assign-person`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({
          "content-type": "application/json",
          "x-csrf-token": csrf,
          accept: "application/json",
        }),
        body: JSON.stringify({ person: assignee }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; message?: string; warning?: string } | null;
      if (!res.ok || !json?.ok) {
        setNotice(json?.message ?? "Could not hand off this task.");
      } else {
        setNotice(json.warning ? `Handed off to ${assignee}. Note: ${json.warning}` : `Handed off to ${assignee}.`);
        window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
      }
    } catch {
      setNotice("Could not reach Toolroll.");
    } finally {
      setBusy(null);
    }
  };

  const promote = async (candidateId: string) => {
    if (busy !== null) return;
    setBusy(candidateId);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/handoff/task/${encodeURIComponent(taskId)}/candidate/${encodeURIComponent(candidateId)}/promote`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({
            "content-type": "application/json",
            "x-csrf-token": csrf,
            accept: "application/json",
          }),
          body: "{}",
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        runId?: number | null;
        checks?: { status?: string; level?: string } | null;
      } | null;
      if (!res.ok || !json?.ok) {
        setNotice(json?.message ?? "Could not promote local candidate.");
      } else {
        const runPart = json.runId ? ` → Run #${json.runId}` : "";
        const checkPart = json.checks?.status === "queued"
          ? ` (${json.checks.level ?? "full"} checks queued)`
          : json.checks?.status === "not-configured"
            ? " (no project check configured)"
            : "";
        setNotice(`Promoted Candidate ${candidateId}${runPart}${checkPart}.`);
        window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
      }
    } catch {
      setNotice("Could not reach Toolroll.");
    } finally {
      setBusy(null);
    }
  };

  const openPr = async (candidateId: string) => {
    if (busy !== null) return;
    setBusy(`pr:${candidateId}`);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/handoff/task/${encodeURIComponent(taskId)}/candidate/${encodeURIComponent(candidateId)}/open-pr`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({
            "content-type": "application/json",
            "x-csrf-token": csrf,
            accept: "application/json",
          }),
          body: "{}",
        },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        publication?: { githubRepo?: string; head?: string; base?: string; prNumber?: number | null } | null;
      } | null;
      if (!res.ok || !json?.ok) {
        setNotice(json?.message ?? "Could not queue pull request.");
      } else {
        const pub = json.publication;
        setNotice(
          pub?.prNumber
            ? `Pull request #${pub.prNumber} already open for ${candidateId}.`
            : `Queued pull request for ${candidateId} (${pub?.head ?? "candidate"} → ${pub?.base ?? "main"}).`,
        );
        window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
      }
    } catch {
      setNotice("Could not reach Toolroll.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="so-task-multiplayer"
      data-task-multiplayer=""
      style={{ display: "flex", flexDirection: "column", gap: "8px", margin: "8px 0 12px" }}
    >
      {teammates.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
            fontSize: "13px",
          }}
        >
          <span>
            Owner: <strong>{currentOwner ?? "Unassigned"}</strong>
          </span>
          <label htmlFor={`handoff-${taskId}`} style={{ marginLeft: "4px" }}>
            Hand off to:
          </label>
          <select
            id={`handoff-${taskId}`}
            value={assignee}
            onChange={e => setAssignee(e.target.value)}
            disabled={busy !== null}
            style={{
              padding: "3px 8px",
              borderRadius: "6px",
              border: "1px solid var(--tr-separator)",
              background: "transparent",
              color: "inherit",
              fontSize: "13px",
            }}
          >
            {teammates.map(name => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <KButton
            sm
            variant="ghost"
            label="Hand off"
            busy={busy === "handoff" ? "Handing off…" : false}
            onClick={() => {
              void handOff();
            }}
          />
        </div>
      )}
      {candidates.map(cand => (
        <div
          key={cand.id}
          data-handoff-candidate={cand.id}
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--tr-separator)",
            fontSize: "13px",
          }}
        >
          <KChip
            word={
              cand.promotedAt
                ? cand.liveCheckState === "passed"
                  ? "Central checks passed"
                  : cand.liveCheckState === "failed"
                    ? "Central checks failed"
                    : cand.liveCheckState === "running"
                      ? "Central checks running"
                      : cand.liveCheckState === "waiting" || cand.checkStatus === "queued"
                        ? "Central checks queued"
                        : "Promoted to central Run"
                : cand.stale
                  ? "Stale — re-pull & rebase"
                  : "Unverified Candidate"
            }
            tone={
              cand.promotedAt
                ? cand.liveCheckState === "failed"
                  ? "failed"
                  : cand.liveCheckState === "passed"
                    ? "done"
                    : "live"
                : "needs"
            }
          />
          <span>
            <strong>{cand.author}</strong> submitted <code>{cand.id}</code> ({cand.files.length} file
            {cand.files.length === 1 ? "" : "s"}
            {cand.note ? ` · ${cand.note}` : ""})
            {cand.stale && !cand.promotedAt ? (
              <>
                {" · run "}
                <code>{`toolroll handoff rebase ${taskId}`}</code>
              </>
            ) : null}
            {cand.runId ? (
              <>
                {" · "}
                <a className="k-link" href={`/r/${cand.runId}`}>
                  Run #{cand.runId}
                </a>
              </>
            ) : null}
            {cand.publication?.prUrl ? (
              <>
                {" · "}
                <a className="k-link" href={cand.publication.prUrl} target="_blank" rel="noreferrer">
                  {cand.publication.prNumber ? `PR #${cand.publication.prNumber}` : "Open PR"}
                </a>
              </>
            ) : cand.publication ? (
              <>
                {" · "}
                <KChip word="PR queued" tone="live" />
              </>
            ) : null}
          </span>
          {!cand.promotedAt && !cand.stale && (
            <KButton
              sm
              variant="tinted"
              label="Promote to central Run"
              busy={busy === cand.id ? "Promoting…" : false}
              onClick={() => {
                void promote(cand.id);
              }}
            />
          )}
          {cand.promotedAt && cand.canOpenPr && !cand.publication && (
            <KButton
              sm
              variant="tinted"
              label="Open PR"
              busy={busy === `pr:${cand.id}` ? "Opening PR…" : false}
              onClick={() => {
                void openPr(cand.id);
              }}
            />
          )}
        </div>
      ))}
      {notice && (
        <p role="status" style={{ margin: 0, fontSize: "13px", opacity: 0.9 }}>
          {notice}
        </p>
      )}
    </div>
  );
}
