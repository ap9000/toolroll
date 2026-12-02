import { useEffect, useState } from "react";
import { WORKSPACE_NUDGE } from "../live-task.js";
import { usePasswordAsked } from "./kit/index.js";
import { cn } from "./utils.js";

export interface WebOverviewNowDoing {
  readonly phase: string;
  readonly label: string;
  readonly detail: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly startedAt: string | null;
  readonly elapsedSec: number | null;
  readonly filesEdited: number;
  readonly activeStep: string | null;
}

export interface WebOverviewChecklistItem {
  readonly text: string;
  readonly status: "done" | "active" | "todo" | string;
}

export interface WebOverviewChecklist {
  readonly done: number;
  readonly total: number;
  readonly items: readonly WebOverviewChecklistItem[];
}

export interface WebOverviewSummary {
  readonly headline: string;
  readonly shippedBullets: readonly string[];
  readonly verificationLine: string | null;
  readonly sourceFilesCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly hiddenBloatCount: number;
}

export interface WebOverviewSnag {
  readonly kind: string;
  readonly title: string;
  readonly detail: string;
  readonly rawRequirement: string | null;
}

export interface WebOverviewNextStep {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: string;
  readonly primary: boolean;
  readonly prefill: string | null;
}

export interface WebTaskOverview {
  readonly ok?: boolean;
  readonly version: number;
  readonly taskId: string;
  readonly title: string;
  readonly project: string | null;
  readonly state: string;
  readonly runId: number | null;
  readonly nowDoing: WebOverviewNowDoing | null;
  readonly checklist: WebOverviewChecklist | null;
  readonly summary: WebOverviewSummary | null;
  readonly snags: readonly WebOverviewSnag[];
  readonly nextSteps: readonly WebOverviewNextStep[];
}

export interface TaskOverviewCardProps {
  readonly taskId: string;
  readonly initialOverview?: WebTaskOverview | null;
  readonly onAction?: (step: WebOverviewNextStep) => void;
  readonly className?: string;
}

function formatElapsed(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  if (clamped < 60) return `${clamped}s`;
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function hasOverviewContent(overview: WebTaskOverview): boolean {
  if (overview.nowDoing !== null) return true;
  if (overview.checklist !== null && overview.checklist.items.length > 0) return true;
  if (overview.summary !== null && overview.nowDoing === null) return true;
  if (overview.snags.length > 0) return true;
  if (overview.nextSteps.length > 0) return true;
  return false;
}

function ChecklistIcon({ status }: { status: string }) {
  if (status === "done") {
    return (
      <svg className="so-overview-check-icon is-done" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="7" cy="7" r="5.5" />
        <path d="M4.5 7.2 6.2 9 9.6 5.2" />
      </svg>
    );
  }
  if (status === "active") {
    return <span className="so-overview-check-spinner" aria-hidden="true" />;
  }
  return (
    <svg className="so-overview-check-icon is-todo" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="7" cy="7" r="5.5" />
    </svg>
  );
}

export function TaskOverviewCardBody({
  overview,
  onAction,
  className,
}: {
  readonly overview: WebTaskOverview;
  readonly onAction?: ((step: WebOverviewNextStep) => void) | undefined;
  readonly className?: string | undefined;
}) {
  if (!hasOverviewContent(overview)) return null;

  const { nowDoing, checklist, summary, snags, nextSteps } = overview;
  const blocked = nowDoing?.phase === "worktree-blocked";
  const agentPill = [nowDoing?.agent, nowDoing?.model].filter((part): part is string => Boolean(part && part.trim())).join(" · ");
  const nowLabel = nowDoing ? (nowDoing.label || nowDoing.activeStep || "Working") : "";
  const nowDetail = nowDoing?.detail && nowDoing.detail.trim() !== "" && nowDoing.detail.trim() !== nowLabel ? nowDoing.detail.trim() : null;
  const showSummary = summary !== null && nowDoing === null;
  const showChecklist = checklist !== null && checklist.items.length > 0;
  const bullets = summary ? summary.shippedBullets.slice(0, 3) : [];

  return (
    <section
      className={cn("so-overview-card", className)}
      data-task-overview={overview.taskId}
      aria-label="Task overview"
    >
      {nowDoing !== null && (
        <div className={cn("so-overview-now", blocked && "is-blocked")} data-overview-now={nowDoing.phase} role="status" aria-live="polite">
          <span className="so-overview-now-dot" aria-hidden="true" />
          <div className="so-overview-now-copy">
            <div className="so-overview-now-row">
              <strong className="so-overview-now-label">{nowLabel}</strong>
              {agentPill !== "" && <span className="so-overview-pill k-mono">{agentPill}</span>}
            </div>
            {nowDetail !== null && <p className="so-overview-now-detail">{nowDetail}</p>}
          </div>
          <div className="so-overview-now-meta">
            {nowDoing.filesEdited > 0 && (
              <span className="so-overview-pill k-mono">
                {nowDoing.filesEdited} {nowDoing.filesEdited === 1 ? "file" : "files"}
              </span>
            )}
            {nowDoing.elapsedSec !== null && (
              <span className="so-overview-elapsed k-mono">{formatElapsed(nowDoing.elapsedSec)}</span>
            )}
          </div>
        </div>
      )}

      {(showChecklist || showSummary || snags.length > 0 || nextSteps.length > 0) && (
        <div className="so-overview-body">
          {showChecklist && checklist !== null && (
            <div className="so-overview-section" data-overview-checklist="">
              <div className="so-overview-section-head">
                <span className="so-overview-heading">Progress</span>
                <span className="so-overview-count k-mono">{checklist.done}/{checklist.total}</span>
              </div>
              <ul className="so-overview-checklist">
                {checklist.items.map((item, idx) => (
                  <li key={`${idx}-${item.text}`} className={cn("so-overview-check-row", `is-${item.status}`)}>
                    <ChecklistIcon status={item.status} />
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {showSummary && summary !== null && (
            <div className="so-overview-section" data-overview-summary="">
              <div className="so-overview-section-head">
                <span className="so-overview-heading">What landed</span>
                <div className="so-overview-badges">
                  {(summary.sourceFilesCount > 0 || summary.additions > 0 || summary.deletions > 0) && (
                    <span className="so-overview-pill k-mono" data-overview-diff-stat="">
                      <span>{summary.sourceFilesCount} {summary.sourceFilesCount === 1 ? "file" : "files"}</span>
                      <span className="so-overview-sep">·</span>
                      <span className="so-overview-add">+{summary.additions}</span>
                      <span className="so-overview-sep">/</span>
                      <span className="so-overview-del">−{summary.deletions}</span>
                    </span>
                  )}
                  {summary.hiddenBloatCount > 0 && (
                    <span className="so-overview-pill" data-overview-bloat-hidden="">
                      {summary.hiddenBloatCount} temp {summary.hiddenBloatCount === 1 ? "file" : "files"} hidden
                    </span>
                  )}
                </div>
              </div>
              {summary.headline !== "" && <p className="so-overview-headline">{summary.headline}</p>}
              {bullets.length > 0 && (
                <ul className="so-overview-bullets">
                  {bullets.map((bullet, idx) => <li key={idx}>{bullet}</li>)}
                </ul>
              )}
              {summary.verificationLine !== null && summary.verificationLine.trim() !== "" && (
                <p className="so-overview-verify">{summary.verificationLine}</p>
              )}
            </div>
          )}

          {snags.length > 0 && (
            <div className="so-overview-section" data-overview-snags="">
              <span className="so-overview-heading is-danger">Snags hit</span>
              <ul className="so-overview-snag-list">
                {snags.map((snag, idx) => (
                  <li key={`${idx}-${snag.title}`} className="so-overview-snag" data-snag-kind={snag.kind}>
                    <strong className="so-overview-snag-title">{snag.title}</strong>
                    {snag.detail.trim() !== "" && <p className="so-overview-snag-detail">{snag.detail}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {nextSteps.length > 0 && (
            <div className="so-overview-section" data-overview-next-steps="">
              <span className="so-overview-heading">Next steps</span>
              <div className="so-overview-actions">
                {nextSteps.map(step => (
                  <button
                    key={step.id}
                    type="button"
                    className={cn("so-overview-btn", step.primary ? "is-primary" : "is-secondary")}
                    title={step.description}
                    data-overview-step={step.id}
                    data-overview-step-kind={step.kind}
                    onClick={() => onAction?.(step)}
                  >
                    {step.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function TaskOverviewCard({ taskId, initialOverview = null, onAction, className }: TaskOverviewCardProps) {
  const [overview, setOverview] = useState<WebTaskOverview | null>(initialOverview);
  const passwordAsked = usePasswordAsked();

  useEffect(() => {
    setOverview(initialOverview);
  }, [taskId, initialOverview]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || typeof fetch !== "function") return;
    if (!document.querySelector("[data-workspace-shell]")) return;
    if (passwordAsked) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();

    const load = async () => {
      if (!active || document.querySelector('input[type="password"]')) return;
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/overview`, {
          credentials: "same-origin",
          headers: { accept: "application/json", "x-toolroll-read": "prefetch" },
          signal: controller.signal,
        });
        if (!active) return;
        if (!res.ok) {
          setOverview(null);
          return;
        }
        const data = (await res.json()) as Partial<WebTaskOverview> | null;
        if (!active) return;
        if (data && typeof data.taskId === "string") {
          const parsed: WebTaskOverview = {
            version: typeof data.version === "number" ? data.version : 1,
            taskId: data.taskId,
            title: typeof data.title === "string" ? data.title : taskId,
            project: typeof data.project === "string" ? data.project : null,
            state: typeof data.state === "string" ? data.state : "",
            runId: typeof data.runId === "number" ? data.runId : null,
            nowDoing: data.nowDoing ?? null,
            checklist: data.checklist ?? null,
            summary: data.summary ?? null,
            snags: Array.isArray(data.snags) ? data.snags : [],
            nextSteps: Array.isArray(data.nextSteps) ? data.nextSteps : [],
          };
          setOverview(parsed);
          if (parsed.nowDoing !== null) {
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(() => { void load(); }, 4000);
          }
        } else {
          setOverview(null);
        }
      } catch {
        if (active) setOverview(null);
      }
    };

    const onNudge = () => { void load(); };
    void load();
    window.addEventListener(WORKSPACE_NUDGE, onNudge);
    return () => {
      active = false;
      controller.abort();
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener(WORKSPACE_NUDGE, onNudge);
    };
  }, [taskId, passwordAsked]);

  if (overview === null || overview.taskId !== taskId) return null;
  return <TaskOverviewCardBody overview={overview} onAction={onAction} className={className} />;
}
