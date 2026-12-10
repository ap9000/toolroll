/**
 * Roadmap web views (`/roadmap` and `/roadmap/:id`) — Signal design, Linear UX & keyboard shortcuts.
 * Lazy-loaded in its own browser chunk ("roadmap"). Uses only kit components from `../ui/kit/index.js`
 * and safe AST Markdown rendering via `../ui/reply-blocks.js` (zero `dangerouslySetInnerHTML`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { BrowserRoadmapItemView, BrowserRoadmapView } from "../../browser-workspace.js";
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction } from "../../keymap.js";
import type {
  RoadmapActor,
  RoadmapBoardRead,
  RoadmapCard,
  RoadmapColumnPageRead,
  RoadmapColumnRole,
  RoadmapEventView,
  RoadmapItemDetailRead,
  RoadmapMutatedRead,
  RoadmapPriority,
  RoadmapPromotedRead,
  RoadmapPromotePreviewRead,
} from "../../roadmap-types.js";
import { useLiveRoom } from "../live.js";
import { keyed } from "../mutation-key.js";
import { toast } from "../toast.js";
import { ReplyBlocks } from "../ui/reply-blocks.js";
import {
  KButton,
  KChip,
  KCount,
  KDock,
  KEmpty,
  KField,
  KInfoLine,
  KInput,
  KLinkButton,
  KNote,
  KNotice,
  KOverlay,
  KPageHeader,
  KSeg,
  KSelect,
  KTextarea,
  useKMenu,
} from "../ui/kit/index.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const PRIORITY_LABELS: Readonly<Record<RoadmapPriority, string>> = { 0: "None", 1: "Low", 2: "Medium", 3: "High" };

/** Hydration-safe UTC short date ("Dec 1") from an ISO timestamp. */
function shortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return "";
  const m = Number(match[2]) - 1;
  const d = Number(match[3]);
  return `${MONTHS[m] ?? ""} ${d}`;
}

function isoDateInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match ? match[1]! : "";
}

function actorText(actor: RoadmapActor): string {
  return actor.agent ? `${actor.agent} via ${actor.person}` : actor.person;
}

function eventSummary(ev: RoadmapEventView): string {
  const who = actorText(ev.actor);
  const d = ev.detail;
  switch (ev.kind) {
    case "created": return `${who} created this item`;
    case "updated": return `${who} edited ${d["fields"] ?? "details"}`;
    case "moved": return `${who} moved to ${d["toColumnId"] ?? d["to"] ?? "another column"}`;
    case "labeled": {
      const parts = [d["added"] ? `+${d["added"]}` : "", d["removed"] ? `-${d["removed"]}` : ""].filter(Boolean);
      return parts.length > 0 ? `${who} updated labels (${parts.join(" ")})` : `${who} updated labels`;
    }
    case "dep_changed": return `${who} ${d["action"] === "remove" ? "removed" : "added"} ${d["kind"] ?? "dependency"} ${d["targetItemId"] ?? d["target"] ?? ""}`.trim();
    case "commented": return `${who} commented`;
    case "linked": return `${who} ${d["action"] === "unlink" ? "unlinked" : "linked"} task ${d["taskId"] ?? ""}`.trim();
    case "promoted": return `${who} turned this into task ${d["taskId"] ?? ""}`.trim();
    case "synced": return `${who} synced status`;
    case "archived": return `${who} archived this item`;
    case "restored": return `${who} restored this item`;
  }
}

async function apiFetch<T>(
  method: "GET" | "POST" | "PATCH" | "PUT",
  url: string,
  csrf: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: T | null; error: string }> {
  try {
    const headers = method === "GET"
      ? { accept: "application/json" }
      : keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" });
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => null)) as T | null;
    const errRecord = data as { message?: string | null; error?: string | null } | null;
    const error = errRecord?.message || errRecord?.error || (res.ok ? "" : `Request failed (${res.status}).`);
    return { ok: res.ok, status: res.status, data, error };
  } catch {
    return { ok: false, status: 0, data: null, error: "Could not reach Toolroll. Check your connection and try again." };
  }
}

/** Geometric column status icon (pure monochrome / semantic currentColor; no decorative fills). */
function ColumnGlyph({ role }: { role: RoadmapColumnRole }) {
  return (
    <span className="rm-glyph" data-role={role} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        {role === "inbox" && <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.5 2" />}
        {role === "next_up" && <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />}
        {role === "in_progress" && (
          <>
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M8 2.5A5.5 5.5 0 0 1 8 13.5Z" fill="currentColor" />
          </>
        )}
        {role === "done" && (
          <>
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5.5 8.1 7.2 9.8 10.6 6.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {role === "custom" && <rect x="3" y="3" width="10" height="10" rx="2" stroke="currentColor" strokeWidth="1.4" />}
      </svg>
    </span>
  );
}

/** Three-bar hairline priority indicator (0 hides bars, 1-3 lights bars; High uses danger token, never warning). */
function PriorityBars({ priority }: { priority: RoadmapPriority }) {
  if (priority === 0) return null;
  return (
    <span className="rm-prio" data-prio={priority} title={`Priority: ${PRIORITY_LABELS[priority]}`} aria-label={`Priority ${PRIORITY_LABELS[priority]}`}>
      <span className={priority >= 1 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 4 }} />
      <span className={priority >= 2 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 7 }} />
      <span className={priority >= 3 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 10 }} />
    </span>
  );
}

// ---- Create Item Modal ----------------------------------------------------------------------------------------------

function CreateItemSheet({
  board,
  defaultColumnId,
  defaultRepo,
  csrf,
  trigger,
  onClose,
  onCreated,
}: {
  board: RoadmapBoardRead;
  defaultColumnId: string;
  defaultRepo: string | null;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onCreated: (itemId: string | null) => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [columnId, setColumnId] = useState(defaultColumnId);
  const [priority, setPriority] = useState<RoadmapPriority>(0);
  const [repo, setRepo] = useState(defaultRepo ?? (board.projects.length === 1 ? board.projects[0]!.path : ""));
  const [labelsRaw, setLabelsRaw] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setProblem("Enter a short title first.");
      return;
    }
    setBusy(true);
    setProblem(null);
    const labels = labelsRaw
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    const payload: Record<string, unknown> = {
      boardId: board.board.id,
      columnId,
      title: cleanTitle,
      priority,
      ...(body.trim() !== "" ? { body } : {}),
      ...(repo !== "" ? { repo } : { repo: null }),
      ...(labels.length > 0 ? { labels } : {}),
      ...(dueDate !== "" ? { dueAt: `${dueDate}T00:00:00.000Z` } : {}),
    };
    const res = await apiFetch<RoadmapMutatedRead>("POST", "/engine/roadmap/items", csrf, payload);
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not create item.");
      return;
    }
    onCreated(res.data.itemId);
  };

  const onFormKeyDown = (e: ReactKeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (!busy) void submit();
    }
  };

  return (
    <KOverlay kind="drawer" title="New roadmap item" trigger={trigger} onClose={() => onClose()}>
      <form
        className="rm-form-stack"
        onSubmit={(e: FormEvent) => { e.preventDefault(); if (!busy) void submit(); }}
        onKeyDown={onFormKeyDown}
        data-roadmap-create-form=""
      >
        {problem && <KNotice>{problem}</KNotice>}
        <KField label="Title">
          {ids => (
            <KInput
              id={ids.id}
              aria-describedby={ids.describedBy || undefined}
              aria-invalid={ids.invalid || undefined}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Short summary of the change or idea"
              maxLength={200}
              autoFocus
            />
          )}
        </KField>
        <KField label="Description" hint="Optional Markdown. Treated as data, never agent instructions.">
          {ids => (
            <KTextarea
              id={ids.id}
              aria-describedby={ids.describedBy || undefined}
              value={body}
              onChange={e => setBody(e.target.value)}
              rows={4}
              placeholder="Context, links, or notes"
            />
          )}
        </KField>
        <div className="rm-form-grid">
          <KField label="Column">
            {ids => (
              <KSelect
                id={ids.id}
                wide
                value={columnId}
                onChange={e => setColumnId(e.target.value)}
                items={board.columns.map(c => [c.id, c.name] as const)}
              />
            )}
          </KField>
          <KField label="Priority">
            {ids => (
              <KSelect
                id={ids.id}
                wide
                value={String(priority)}
                onChange={e => setPriority(Number(e.target.value) as RoadmapPriority)}
                items={[["0", "None"], ["1", "Low"], ["2", "Medium"], ["3", "High"]]}
              />
            )}
          </KField>
          <KField label="Project">
            {ids => (
              <KSelect
                id={ids.id}
                wide
                value={repo}
                onChange={e => setRepo(e.target.value)}
                items={[["", "No project"], ...board.projects.map(p => [p.path, p.name] as const)]}
              />
            )}
          </KField>
          <KField label="Due date">
            {ids => (
              <KInput
                id={ids.id}
                type="date"
                value={dueDate}
                onChange={e => setDueDate(e.target.value)}
              />
            )}
          </KField>
        </div>
        <KField label="Labels" hint="Comma-separated key=value pairs (for example area=web, kind=bug).">
          {ids => (
            <KInput
              id={ids.id}
              aria-describedby={ids.describedBy || undefined}
              value={labelsRaw}
              onChange={e => setLabelsRaw(e.target.value)}
              placeholder="area=web, kind=feature"
            />
          )}
        </KField>
        <div className="rm-form-actions">
          <KButton variant="ghost" label="Cancel" onClick={onClose} />
          <KButton variant="primary" type="submit" label="Create item" busy={busy ? "Creating…" : false} disabled={busy} />
        </div>
      </form>
    </KOverlay>
  );
}

// ---- Stale-Safe "Turn into task" Sheet ------------------------------------------------------------------------------

function PromoteItemSheet({
  itemId,
  csrf,
  trigger,
  onClose,
}: {
  itemId: string;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<RoadmapPromotePreviewRead | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState(false);

  const [repo, setRepo] = useState("");
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [acceptanceText, setAcceptanceText] = useState("");
  const [planning, setPlanning] = useState<"auto" | "required" | "skip">("auto");
  const [deliverable, setDeliverable] = useState<"branch" | "report">("branch");
  const [checks, setChecks] = useState<"" | "full" | "quick" | "off">("");
  const [allowAdditionalTask, setAllowAdditionalTask] = useState(false);

  const loadPreview = useCallback(async (overrides?: Record<string, unknown>) => {
    setLoading(true);
    setProblem(null);
    setStale(false);
    const res = await apiFetch<RoadmapPromotePreviewRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(itemId)}/promote-preview`,
      csrf,
      overrides ?? {},
    );
    setLoading(false);
    if (!res.ok || !res.data) {
      setProblem(res.error || "Could not load task preview.");
      return null;
    }
    const p = res.data;
    setPreview(p);
    setRepo(p.repo ?? p.projects[0]?.path ?? "");
    setTitle(p.title);
    setGoal(p.goal);
    setAcceptanceText(p.acceptance.map(a => a.statement).join("\n"));
    setPlanning(p.planning);
    setDeliverable(p.deliverable);
    setChecks(p.checks ?? "");
    setAllowAdditionalTask(p.allowAdditionalTask);
    return p;
  }, [itemId, csrf]);

  useEffect(() => { void loadPreview(); }, [loadPreview]);

  const buildAcceptance = () => {
    const lines = acceptanceText
      .split("\n")
      .map(s => s.trim())
      .filter(Boolean);
    if (
      preview &&
      lines.length === preview.acceptance.length &&
      lines.every((statement, idx) => statement === preview.acceptance[idx]!.statement)
    ) {
      return preview.acceptance;
    }
    return lines.map((statement, idx) => {
      const existing = preview?.acceptance[idx];
      return {
        id: existing?.id ?? `a${idx + 1}`,
        statement,
        how: existing?.how ?? null,
        evidence: existing && existing.evidence.length > 0 ? existing.evidence : ["check"],
      };
    });
  };

  const commit = async () => {
    if (!preview) return;
    if (!repo) {
      setProblem("Pick a project before creating a task.");
      return;
    }
    const acceptance = buildAcceptance();
    if (acceptance.length === 0) {
      setProblem("Add at least one acceptance check.");
      return;
    }
    setBusy(true);
    setProblem(null);
    setStale(false);

    // If the user edited any field from the last fetched preview, refresh the digest for their exact edits first
    // while keeping the exact itemVersion they originally opened so concurrent item edits still fail closed with 409.
    const edited =
      repo !== (preview.repo ?? "") ||
      title !== preview.title ||
      goal !== preview.goal ||
      acceptanceText !== preview.acceptance.map(a => a.statement).join("\n") ||
      planning !== preview.planning ||
      deliverable !== preview.deliverable ||
      (checks === "" ? null : checks) !== preview.checks ||
      allowAdditionalTask !== preview.allowAdditionalTask;

    let commitDigest = preview.proposalDigest;
    const openedVersion = preview.itemVersion;
    if (edited) {
      const re = await apiFetch<RoadmapPromotePreviewRead>(
        "POST",
        `/engine/roadmap/items/${encodeURIComponent(itemId)}/promote-preview`,
        csrf,
        {
          repo,
          title,
          goal,
          acceptance,
          planning,
          deliverable,
          checks: checks === "" ? null : checks,
          allowAdditionalTask,
        },
      );
      if (!re.ok || !re.data) {
        setBusy(false);
        setProblem(re.error || "Could not refresh preview.");
        return;
      }
      if (re.data.itemVersion !== openedVersion) {
        setBusy(false);
        setStale(true);
        setProblem("This roadmap item changed while you were reviewing. Reload the preview to confirm the latest text.");
        return;
      }
      commitDigest = re.data.proposalDigest;
    }

    const res = await apiFetch<RoadmapPromotedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(itemId)}/promote`,
      csrf,
      {
        itemVersion: openedVersion,
        proposalDigest: commitDigest,
        repo,
        title,
        goal,
        acceptance,
        planning,
        deliverable,
        checks: checks === "" ? null : checks,
        allowAdditionalTask,
      },
    );
    setBusy(false);
    if (!res.ok || !res.data?.ok || !res.data.taskHref) {
      if (res.status === 409 || res.data?.error === "stale-proposal") {
        setStale(true);
      }
      setProblem(res.error || "Could not create task.");
      return;
    }
    window.location.assign(res.data.taskHref);
  };

  return (
    <KOverlay kind="drawer" title="Turn into task" sub={`Creates a task linked to ${itemId}`} trigger={trigger} onClose={() => onClose()}>
      <div className="rm-form-stack" data-roadmap-promote-sheet="">
        {loading && <KNote>Preparing task preview…</KNote>}
        {problem && (
          <KNotice>
            {problem}
            {stale && (
              <>
                {" "}
                <KButton variant="outline" sm label="Reload preview" onClick={() => { void loadPreview(); }} />
              </>
            )}
          </KNotice>
        )}
        {preview && !loading && (
          <form
            className="rm-form-stack"
            onSubmit={(e: FormEvent) => { e.preventDefault(); if (!busy) void commit(); }}
          >
            {preview.quarantined && (
              <KInfoLine>
                This item includes agent or external text. Toolroll will always ask for your approval before code runs.
              </KInfoLine>
            )}
            <KField label="Project">
              {ids => (
                <KSelect
                  id={ids.id}
                  wide
                  value={repo}
                  onChange={e => setRepo(e.target.value)}
                  items={preview.projects.length > 0 ? preview.projects.map(p => [p.path, p.name] as const) : [["", "No project available"]]}
                />
              )}
            </KField>
            <KField label="Task title">
              {ids => <KInput id={ids.id} value={title} onChange={e => setTitle(e.target.value)} maxLength={200} />}
            </KField>
            <KField label="Goal">
              {ids => <KTextarea id={ids.id} value={goal} onChange={e => setGoal(e.target.value)} rows={4} />}
            </KField>
            <KField label="Acceptance checks" hint="One verifiable check per line.">
              {ids => <KTextarea id={ids.id} aria-describedby={ids.describedBy || undefined} value={acceptanceText} onChange={e => setAcceptanceText(e.target.value)} rows={3} />}
            </KField>
            <div className="rm-form-grid">
              <KField label="Planning">
                {ids => (
                  <KSelect
                    id={ids.id}
                    wide
                    value={planning}
                    onChange={e => setPlanning(e.target.value as "auto" | "required" | "skip")}
                    items={[["auto", "Auto"], ["required", "Always plan first"], ["skip", "Skip plan"]]}
                  />
                )}
              </KField>
              <KField label="Deliverable">
                {ids => (
                  <KSelect
                    id={ids.id}
                    wide
                    value={deliverable}
                    onChange={e => setDeliverable(e.target.value as "branch" | "report")}
                    items={[["branch", "Code changes"], ["report", "Report only"]]}
                  />
                )}
              </KField>
              <KField label="Checks">
                {ids => (
                  <KSelect
                    id={ids.id}
                    wide
                    value={checks}
                    onChange={e => setChecks(e.target.value as "" | "full" | "quick" | "off")}
                    items={[["", "Project default"], ["quick", "Quick"], ["full", "Full"], ["off", "Off"]]}
                  />
                )}
              </KField>
            </div>
            {preview.requiresAdditionalAck && (
              <label className="rm-check-line">
                <input
                  type="checkbox"
                  className="rm-check"
                  checked={allowAdditionalTask}
                  onChange={e => setAllowAdditionalTask(e.target.checked)}
                />
                <span>
                  Create an additional task (already linked to {preview.existingTaskIds.join(", ")})
                </span>
              </label>
            )}
            <div className="rm-form-actions">
              <KButton variant="ghost" label="Cancel" onClick={onClose} />
              <KButton
                variant="primary"
                type="submit"
                label="Create task"
                busy={busy ? "Creating…" : false}
                disabled={busy || (preview.requiresAdditionalAck && !allowAdditionalTask)}
              />
            </div>
          </form>
        )}
      </div>
    </KOverlay>
  );
}

// ---- Item Detail Content (shared between Side Sheet and `/roadmap/:id` full page) -----------------------------------

function ItemDetailBody({
  detail,
  csrf,
  inSheet,
  stepInfo,
  showProps,
  onToggleProps,
  onRefresh,
  onOpenItem,
  onPromote,
  focusCommentSignal,
  editSignal,
}: {
  detail: RoadmapItemDetailRead;
  csrf: string;
  inSheet: boolean;
  stepInfo?: { index: number; total: number; onPrev: () => void; onNext: () => void };
  showProps: boolean;
  onToggleProps: () => void;
  onRefresh: () => Promise<void>;
  onOpenItem?: (itemId: string) => void;
  onPromote: (trigger: HTMLElement | null) => void;
  focusCommentSignal: number;
  editSignal: number;
}) {
  const { item } = detail;
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(item.title);
  const [editBody, setEditBody] = useState(item.body);
  const [editBusy, setEditBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const [commentBody, setCommentBody] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  const [newLabel, setNewLabel] = useState("");
  const [newSubTitle, setNewSubTitle] = useState("");
  const [newDepTarget, setNewDepTarget] = useState("");
  const [newDepKind, setNewDepKind] = useState<"blocks" | "relates">("blocks");
  const [assigneeDraft, setAssigneeDraft] = useState(item.assignee ?? "");

  useEffect(() => {
    setEditTitle(item.title);
    setEditBody(item.body);
    setAssigneeDraft(item.assignee ?? "");
    setEditing(false);
    setProblem(null);
  }, [item.id, item.version, item.title, item.body, item.assignee]);

  useEffect(() => {
    if (focusCommentSignal > 0) commentRef.current?.focus();
  }, [focusCommentSignal]);

  useEffect(() => {
    if (editSignal > 0 && detail.canEdit) setEditing(true);
  }, [editSignal, detail.canEdit]);

  const patchItem = async (payload: Record<string, unknown>) => {
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "PATCH",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}`,
      csrf,
      { version: item.version, ...payload },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not save change.");
      return false;
    }
    await onRefresh();
    return true;
  };

  const saveEdit = async () => {
    setEditBusy(true);
    const ok = await patchItem({ title: editTitle.trim(), body: editBody });
    setEditBusy(false);
    if (ok) setEditing(false);
  };

  const moveColumn = async (columnId: string) => {
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/move`,
      csrf,
      { columnId, version: item.version },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not move item.");
      return;
    }
    await onRefresh();
  };

  const addLabel = async (e: FormEvent) => {
    e.preventDefault();
    const raw = newLabel.trim();
    if (!raw) return;
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/labels`,
      csrf,
      { add: [raw] },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not add label.");
      return;
    }
    setNewLabel("");
    await onRefresh();
  };

  const removeLabel = async (k: string, v: string) => {
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/labels`,
      csrf,
      { remove: [`${k}=${v}`] },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not remove label.");
      return;
    }
    await onRefresh();
  };

  const addSubItem = async (e: FormEvent) => {
    e.preventDefault();
    const clean = newSubTitle.trim();
    if (!clean) return;
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>("POST", "/engine/roadmap/items", csrf, {
      boardId: item.boardId,
      columnId: item.columnId,
      parentItemId: item.id,
      repo: item.repo,
      title: clean,
    });
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not add sub-item.");
      return;
    }
    setNewSubTitle("");
    await onRefresh();
  };

  const addDep = async (e: FormEvent) => {
    e.preventDefault();
    const target = newDepTarget.trim();
    if (!target) return;
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/deps`,
      csrf,
      { action: "add", kind: newDepKind, targetItemId: target },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not add dependency.");
      return;
    }
    setNewDepTarget("");
    await onRefresh();
  };

  const removeDep = async (targetItemId: string, kind: "blocks" | "relates") => {
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/deps`,
      csrf,
      { action: "remove", kind, targetItemId },
    );
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not remove dependency.");
      return;
    }
    await onRefresh();
  };

  const submitComment = async () => {
    const clean = commentBody.trim();
    if (!clean) return;
    setCommentBusy(true);
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/comments`,
      csrf,
      { body: clean },
    );
    setCommentBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not post comment.");
      return;
    }
    setCommentBody("");
    await onRefresh();
  };

  const currentCol = detail.columns.find(c => c.id === item.columnId);

  return (
    <div data-roadmap-detail={item.id}>
      <div className="rm-detail-header">
        <span className="rm-id">{item.id}</span>
        {currentCol && <ColumnGlyph role={currentCol.role} />}
        {item.archivedAt && <KChip word="Archived" tone="" dot={false} />}
        {stepInfo && stepInfo.total > 1 && (
          <>
            <KButton variant="ghost" sm label="↑" aria-label="Previous item" onClick={stepInfo.onPrev} />
            <span className="rm-col-count">{stepInfo.index + 1} / {stepInfo.total}</span>
            <KButton variant="ghost" sm label="↓" aria-label="Next item" onClick={stepInfo.onNext} />
          </>
        )}
        <span className="rm-toolbar-spacer" />
        {inSheet && <KLinkButton variant="ghost" sm href={`/roadmap/${item.id}`} label="Full page" />}
        <KButton
          variant="ghost"
          sm
          iconOnly="panel"
          label={showProps ? "Hide properties" : "Show properties"}
          onClick={onToggleProps}
        />
        {detail.canPromote && (
          <KButton
            variant="primary"
            sm={inSheet}
            docked={!inSheet}
            label="Turn into task"
            onClick={e => onPromote(e.currentTarget)}
          />
        )}
      </div>

      {problem && <KNotice>{problem}</KNotice>}

      <div className={inSheet ? "rm-detail-grid rm-in-sheet" : showProps ? "rm-detail-grid" : "rm-detail-grid rm-no-props"}>
        <div className="rm-detail-main">
          {item.parentItemId && (
            <KNote>
              Sub-item of{" "}
              <a
                href={`/roadmap/${item.parentItemId}`}
                onClick={e => { if (onOpenItem) { e.preventDefault(); onOpenItem(item.parentItemId!); } }}
              >
                {item.parentItemId}{item.parentTitle ? ` · ${item.parentTitle}` : ""}
              </a>
            </KNote>
          )}

          {editing ? (
            <form
              className="rm-form-stack"
              onSubmit={(e: FormEvent) => { e.preventDefault(); if (!editBusy) void saveEdit(); }}
              onKeyDown={(e: ReactKeyboardEvent) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); if (!editBusy) void saveEdit(); }
              }}
            >
              <KField label="Title">
                {ids => <KInput id={ids.id} value={editTitle} onChange={e => setEditTitle(e.target.value)} maxLength={200} autoFocus />}
              </KField>
              <KField label="Description">
                {ids => <KTextarea id={ids.id} value={editBody} onChange={e => setEditBody(e.target.value)} rows={6} />}
              </KField>
              <div className="rm-form-actions">
                <KButton variant="ghost" sm label="Cancel" onClick={() => setEditing(false)} />
                <KButton variant="outline" sm type="submit" label="Save" busy={editBusy ? "Saving…" : false} disabled={editBusy} />
              </div>
            </form>
          ) : (
            <div className="rm-form-stack">
              <div className="rm-section-h">
                <h2 className="rm-detail-title">{item.title}</h2>
                {detail.canEdit && <KButton variant="ghost" sm label="Edit" onClick={() => setEditing(true)} />}
              </div>
              {item.bodyBlocks.length > 0 ? (
                <div className="rm-body-prose">
                  <ReplyBlocks blocks={item.bodyBlocks} />
                </div>
              ) : (
                detail.canEdit
                  ? <div><KButton variant="ghost" sm label="Add description…" onClick={() => setEditing(true)} /></div>
                  : <KNote>No description.</KNote>
              )}
            </div>
          )}

          {item.allLinkedTasks.length > 0 && (
            <section className="rm-section" aria-label="Linked tasks">
              <div className="rm-section-h">
                <h3 className="rm-section-title">Linked tasks</h3>
                <KCount n={item.allLinkedTasks.length} />
              </div>
              <div className="rm-sublist">
                {item.allLinkedTasks.map(task => (
                  <a key={task.taskId} className="rm-subitem" href={task.href}>
                    <span className="rm-id">{task.taskId}</span>
                    <span className="rm-row-link">{task.title}</span>
                    <span className="rm-toolbar-spacer" />
                    <KChip word={task.statusWord} tone={task.needsYou ? "needs" : task.statusTone} />
                  </a>
                ))}
              </div>
            </section>
          )}

          {item.parentItemId === null && (
            <section className="rm-section" aria-label="Sub-items">
              <div className="rm-section-h">
                <h3 className="rm-section-title">Sub-items</h3>
                <span className="rm-col-count">{item.subItemsDone}/{item.subItemsTotal}</span>
              </div>
              {detail.subItems.length > 0 && (
                <div className="rm-sublist">
                  {detail.subItems.map(sub => {
                    const col = detail.columns.find(c => c.id === sub.columnId);
                    return (
                      <a
                        key={sub.id}
                        className="rm-subitem"
                        href={`/roadmap/${sub.id}`}
                        onClick={e => { if (onOpenItem) { e.preventDefault(); onOpenItem(sub.id); } }}
                      >
                        <ColumnGlyph role={col?.role ?? "inbox"} />
                        <span className="rm-id">{sub.id}</span>
                        <span className="rm-row-link">{sub.title}</span>
                      </a>
                    );
                  })}
                </div>
              )}
              {detail.canEdit && (
                <form className="rm-inline-form" onSubmit={e => { void addSubItem(e); }}>
                  <KInput
                    aria-label="New sub-item title"
                    placeholder="Add a sub-item…"
                    value={newSubTitle}
                    onChange={e => setNewSubTitle(e.target.value)}
                    maxLength={200}
                  />
                  <KButton variant="outline" sm type="submit" label="Add" />
                </form>
              )}
            </section>
          )}

          <section className="rm-section" aria-label="Dependencies">
            <div className="rm-section-h">
              <h3 className="rm-section-title">Dependencies</h3>
              <KCount n={detail.deps.length} />
            </div>
            {detail.deps.length > 0 && (
              <div className="rm-sublist">
                {detail.deps.map(dep => (
                  <div key={`${dep.direction}:${dep.kind}:${dep.itemId}`} className="rm-subitem">
                    <span className="rm-pill">
                      {dep.kind === "relates" ? "Relates to" : dep.direction === "outbound" ? "Blocks" : "Blocked by"}
                    </span>
                    <a
                      className="rm-row-link"
                      href={`/roadmap/${dep.itemId}`}
                      onClick={e => { if (onOpenItem) { e.preventDefault(); onOpenItem(dep.itemId); } }}
                    >
                      {dep.itemId} · {dep.title}
                    </a>
                    <span className="rm-toolbar-spacer" />
                    {detail.canEdit && dep.direction === "outbound" && (
                      <KButton variant="ghost" sm iconOnly="x" label={`Remove ${dep.itemId}`} onClick={() => { void removeDep(dep.itemId, dep.kind); }} />
                    )}
                  </div>
                ))}
              </div>
            )}
            {detail.canEdit && (
              <form className="rm-inline-form" onSubmit={e => { void addDep(e); }}>
                <KSelect
                  sm
                  aria-label="Dependency type"
                  value={newDepKind}
                  onChange={e => setNewDepKind(e.target.value as "blocks" | "relates")}
                  items={[["blocks", "Blocks"], ["relates", "Relates to"]]}
                />
                <KInput
                  aria-label="Target item ID"
                  placeholder="rm-2"
                  value={newDepTarget}
                  onChange={e => setNewDepTarget(e.target.value)}
                />
                <KButton variant="outline" sm type="submit" label="Link" />
              </form>
            )}
          </section>

          <section className="rm-section" aria-label="Activity">
            <div className="rm-section-h">
              <h3 className="rm-section-title">Activity</h3>
              <KCount n={detail.comments.length + detail.activity.length} />
            </div>
            <div className="rm-activity-list">
              {detail.comments.map(c => (
                <article key={c.id} className="rm-comment">
                  <div className="rm-comment-h">
                    <span className="rm-comment-author">{actorText(c.actor)}</span>
                    <span>{shortDate(c.createdAt)}</span>
                  </div>
                  <div className="rm-body-prose">
                    <ReplyBlocks blocks={c.blocks} />
                  </div>
                </article>
              ))}
              {detail.activity.slice(0, 20).map(ev => (
                <div key={ev.seq} className="rm-event-row">
                  <span>{eventSummary(ev)}</span>
                  <span>·</span>
                  <span>{shortDate(ev.createdAt)}</span>
                </div>
              ))}
            </div>
            {detail.canEdit && (
              <form
                className="rm-form-stack"
                onSubmit={(e: FormEvent) => { e.preventDefault(); if (!commentBusy) void submitComment(); }}
                onKeyDown={(e: ReactKeyboardEvent) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); if (!commentBusy) void submitComment(); }
                }}
              >
                <KTextarea
                  ref={commentRef}
                  aria-label="Add a comment"
                  placeholder="Leave a comment… (Cmd+Enter to post)"
                  rows={2}
                  value={commentBody}
                  onChange={e => setCommentBody(e.target.value)}
                />
                <div className="rm-form-actions">
                  <KButton variant="outline" sm type="submit" label="Comment" busy={commentBusy ? "Posting…" : false} disabled={commentBusy || commentBody.trim() === ""} />
                </div>
              </form>
            )}
          </section>
        </div>

        {showProps && (
          <aside className="rm-props" aria-label="Properties">
            <div className="rm-prop-row">
              <span className="rm-prop-label">Column</span>
              {detail.canEdit ? (
                <KSelect
                  sm
                  wide
                  aria-label="Column"
                  value={item.columnId}
                  onChange={e => { void moveColumn(e.target.value); }}
                  items={detail.columns.map(c => [c.id, c.name] as const)}
                />
              ) : (
                <span>{currentCol?.name ?? item.columnId}</span>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Priority</span>
              {detail.canEdit ? (
                <KSelect
                  sm
                  wide
                  aria-label="Priority"
                  value={String(item.priority)}
                  onChange={e => { void patchItem({ priority: Number(e.target.value) }); }}
                  items={[["0", "None"], ["1", "Low"], ["2", "Medium"], ["3", "High"]]}
                />
              ) : (
                <span>{PRIORITY_LABELS[item.priority]}</span>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Project</span>
              {detail.canEdit ? (
                <KSelect
                  sm
                  wide
                  aria-label="Project"
                  value={item.repo ?? ""}
                  onChange={e => { void patchItem({ repo: e.target.value === "" ? null : e.target.value }); }}
                  items={[["", "No project"], ...detail.projects.map(p => [p.path, p.name] as const)]}
                />
              ) : (
                <span>{item.projectName ?? "No project"}</span>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Assignee</span>
              {detail.canEdit ? (
                <form
                  className="rm-inline-form"
                  onSubmit={e => { e.preventDefault(); void patchItem({ assignee: assigneeDraft.trim() || null }); }}
                >
                  <KInput
                    aria-label="Assignee"
                    placeholder="Unassigned"
                    value={assigneeDraft}
                    onChange={e => setAssigneeDraft(e.target.value)}
                  />
                  <KButton variant="ghost" sm type="submit" label="Set" />
                </form>
              ) : (
                <span>{item.assignee ?? "Unassigned"}</span>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Due date</span>
              {detail.canEdit ? (
                <KInput
                  type="date"
                  aria-label="Due date"
                  value={isoDateInput(item.dueAt)}
                  onChange={e => { void patchItem({ dueAt: e.target.value ? `${e.target.value}T00:00:00.000Z` : null }); }}
                />
              ) : (
                <span>{item.dueAt ? shortDate(item.dueAt) : "None"}</span>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Labels</span>
              <div className="rm-chips">
                {item.allLabels.map(l => (
                  <span key={`${l.k}=${l.v}`} className="rm-pill">
                    <span className="rm-pill-dot" aria-hidden="true" />
                    <span>{l.k}={l.v}</span>
                    {detail.canEdit && (
                      <KButton variant="ghost" sm iconOnly="x" label={`Remove ${l.k}=${l.v}`} onClick={() => { void removeLabel(l.k, l.v); }} />
                    )}
                  </span>
                ))}
                {item.allLabels.length === 0 && <KNote>None</KNote>}
              </div>
              {detail.canEdit && (
                <form className="rm-inline-form" onSubmit={e => { void addLabel(e); }}>
                  <KInput
                    aria-label="Add label"
                    placeholder="area=web"
                    value={newLabel}
                    onChange={e => setNewLabel(e.target.value)}
                  />
                  <KButton variant="outline" sm type="submit" label="Add" />
                </form>
              )}
            </div>

            <div className="rm-prop-row">
              <span className="rm-prop-label">Origin</span>
              <KNote>{actorText(item.actor)} · {item.createdVia}</KNote>
              {item.contentProvenance !== "person" && (
                <KInfoLine>Agent or external text — always requires your approval before running.</KInfoLine>
              )}
            </div>

            {detail.canEdit && (
              <div className="rm-prop-row">
                <KButton
                  variant="outline"
                  sm
                  label={item.archivedAt ? "Restore item" : "Archive item"}
                  onClick={() => { void patchItem({ archived: !item.archivedAt }); }}
                />
              </div>
            )}
          </aside>
        )}
      </div>

      {!inSheet && detail.canPromote && (
        <KDock>
          <KButton variant="primary" label="Turn into task" onClick={e => onPromote(e.currentTarget)} />
        </KDock>
      )}
    </div>
  );
}

// ---- Main Board / Grouped List View (`/roadmap`) --------------------------------------------------------------------

export function RoadmapView({ view, csrf }: { view: BrowserRoadmapView; csrf: string }) {
  const [board, setBoard] = useState<RoadmapBoardRead>(view.board);
  const [layout, setLayout] = useState<"board" | "list">(view.layout);
  const [queryText, setQueryText] = useState(view.query.q);
  const [repoFilter, setRepoFilter] = useState<string>(view.query.repo ?? "");
  const [phoneColId, setPhoneColId] = useState<string>(view.board.columns[0]?.id ?? "inbox");
  const [hiddenCols, setHiddenCols] = useState<string[]>([]);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [peekCard, setPeekCard] = useState<RoadmapCard | null>(null);

  const [dragItem, setDragItem] = useState<{ id: string; fromColumnId: string; fromPosition: number; version: number } | null>(null);
  const [dropColId, setDropColId] = useState<string | null>(null);
  const [undoMove, setUndoMove] = useState<{ itemId: string; toName: string; fromColumnId: string; fromPosition: number } | null>(null);

  const [createOpen, setCreateOpen] = useState<{ columnId: string; trigger: HTMLElement | null } | null>(null);
  const [sheetDetail, setSheetDetail] = useState<RoadmapItemDetailRead | null>(view.selectedItem);
  const [sheetTrigger, setSheetTrigger] = useState<HTMLElement | null>(null);
  const [showProps, setShowProps] = useState(true);
  const [focusCommentSignal, setFocusCommentSignal] = useState(0);
  const [editSignal, setEditSignal] = useState(0);
  const [promoteOpen, setPromoteOpen] = useState<{ itemId: string; trigger: HTMLElement | null } | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [loadingCol, setLoadingCol] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const openMenu = useKMenu();

  useEffect(() => {
    setBoard(view.board);
    setLayout(view.layout);
    setQueryText(view.query.q);
    setRepoFilter(view.query.repo ?? "");
    if (view.selectedItem) setSheetDetail(view.selectedItem);
  }, [view]);

  // Support `?new=1` entry from Cmd+K
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("new") === "1" && board.canEdit) {
      setCreateOpen({ columnId: board.columns[0]?.id ?? "inbox", trigger: null });
      params.delete("new");
      const next = params.toString();
      window.history.replaceState(window.history.state, "", `/roadmap${next ? `?${next}` : ""}`);
    }
  }, [board.canEdit, board.columns]);

  const syncUrl = useCallback((nextLayout: "board" | "list", nextQ: string, nextRepo: string) => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams();
    if (nextLayout === "list") params.set("view", "list");
    if (nextQ.trim() !== "") params.set("q", nextQ.trim());
    if (nextRepo !== "") params.set("project", nextRepo);
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `/roadmap${qs ? `?${qs}` : ""}`);
  }, []);

  const reloadBoard = useCallback(async (opts?: { q?: string; repo?: string }) => {
    const q = opts?.q ?? queryText;
    const repo = opts?.repo ?? repoFilter;
    const params = new URLSearchParams({ board: board.board.id });
    if (q.trim() !== "") params.set("q", q.trim());
    if (repo !== "") params.set("project", repo);
    const res = await apiFetch<RoadmapBoardRead>("GET", `/engine/roadmap?${params.toString()}`, csrf);
    if (res.ok && res.data) {
      setBoard(res.data);
      setBannerError(null);
    } else if (!res.ok) {
      setBannerError(res.error);
    }
  }, [board.board.id, csrf, queryText, repoFilter]);

  const openDetail = useCallback(async (itemId: string, trigger: HTMLElement | null = null) => {
    setSheetTrigger(trigger);
    setPeekCard(null);
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(itemId)}`, csrf);
    if (res.ok && res.data) {
      setSheetDetail(res.data);
      setBannerError(null);
    } else {
      setBannerError(res.error || "Could not open item.");
    }
  }, [csrf]);

  const refreshDetail = useCallback(async () => {
    if (!sheetDetail) return;
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(sheetDetail.item.id)}`, csrf);
    if (res.ok && res.data) setSheetDetail(res.data);
    await reloadBoard();
  }, [sheetDetail, csrf, reloadBoard]);

  // Live updates via SSE `room=roadmap[:<boardId>]`
  useLiveRoom(view.room, event => {
    if (event === "change" || event === "reload") {
      void reloadBoard();
      if (sheetDetail) void openDetail(sheetDetail.item.id, sheetTrigger);
    }
  });

  const visibleColumns = useMemo(
    () => board.columns.filter(c => !hiddenCols.includes(c.id)),
    [board.columns, hiddenCols],
  );
  const hiddenColumnList = useMemo(
    () => board.columns.filter(c => hiddenCols.includes(c.id)),
    [board.columns, hiddenCols],
  );
  const flatItems = useMemo(
    () => visibleColumns.flatMap(c => c.items),
    [visibleColumns],
  );
  const colRoleMap = useMemo(
    () => new Map<string, RoadmapColumnRole>(board.columns.map(c => [c.id, c.role])),
    [board.columns],
  );

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }, []);

  const moveItemTo = useCallback(async (
    item: Pick<RoadmapCard, "id" | "columnId" | "position" | "version">,
    toColumnId: string,
    opts?: { position?: number; recordUndo?: boolean },
  ) => {
    const targetCol = board.columns.find(c => c.id === toColumnId);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/move`,
      csrf,
      {
        columnId: toColumnId,
        ...(opts?.position !== undefined ? { position: opts.position } : {}),
        version: item.version,
      },
    );
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not move item.");
      return;
    }
    if (opts?.recordUndo !== false && targetCol && item.columnId !== toColumnId) {
      setUndoMove({ itemId: item.id, toName: targetCol.name, fromColumnId: item.columnId, fromPosition: item.position });
    }
    await reloadBoard();
  }, [board.columns, csrf, reloadBoard]);

  const performUndoMove = async () => {
    if (!undoMove) return;
    const u = undoMove;
    setUndoMove(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(u.itemId)}/move`,
      csrf,
      { columnId: u.fromColumnId, position: u.fromPosition },
    );
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Could not undo move.");
      return;
    }
    await reloadBoard();
  };

  const runBulk = async (payload: Record<string, unknown>, doneLabel: string) => {
    if (selectedIds.length === 0) return;
    const res = await apiFetch<RoadmapMutatedRead>("POST", "/engine/roadmap/items/bulk", csrf, {
      itemIds: selectedIds,
      ...payload,
    });
    if (!res.ok || !res.data?.ok) {
      setBannerError(res.error || "Bulk update failed.");
      return;
    }
    setSelectedIds([]);
    toast.success(doneLabel);
    await reloadBoard();
  };

  const loadMoreColumn = async (columnId: string, cursor: string) => {
    setLoadingCol(columnId);
    const params = new URLSearchParams({ board: board.board.id, cursor });
    if (repoFilter) params.set("project", repoFilter);
    const res = await apiFetch<RoadmapColumnPageRead>(
      "GET",
      `/engine/roadmap/column/${encodeURIComponent(columnId)}?${params.toString()}`,
      csrf,
    );
    setLoadingCol(null);
    if (!res.ok || !res.data) {
      setBannerError(res.error || "Could not load more items.");
      return;
    }
    const page = res.data;
    setBoard(prev => ({
      ...prev,
      columns: prev.columns.map(col => col.id !== columnId ? col : {
        ...col,
        items: [...col.items, ...page.items.filter(n => !col.items.some(e => e.id === n.id))],
        shownCount: col.shownCount + page.items.length,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      }),
    }));
  };

  const openCardActionsMenu = (trigger: HTMLElement, item: RoadmapCard) => {
    const items: Array<{ label: string; current?: boolean; act: () => void }> = [];
    for (const col of board.columns) {
      items.push({
        label: `Move to ${col.name}`,
        current: col.id === item.columnId,
        act: () => { if (col.id !== item.columnId) void moveItemTo(item, col.id); },
      });
    }
    if (board.canEdit) {
      items.push({ label: "Turn into task", act: () => setPromoteOpen({ itemId: item.id, trigger }) });
      items.push({
        label: "Archive",
        act: () => {
          void apiFetch<RoadmapMutatedRead>("PATCH", `/engine/roadmap/items/${encodeURIComponent(item.id)}`, csrf, { version: item.version, archived: true })
            .then(r => { if (!r.ok) setBannerError(r.error); else void reloadBoard(); });
        },
      });
    }
    openMenu(trigger, `${item.id} actions`, items);
  };

  // Wire Linear keyboard shortcuts dispatched by `src/browser/shortcuts.ts`
  useEffect(() => {
    const onRoadmapKey = (ev: Event) => {
      const action = (ev as CustomEvent<{ action: RoadmapShortcutAction }>).detail?.action;
      if (!action) return;
      const focused = flatItems.find(i => i.id === focusedId) ?? null;

      switch (action) {
        case "move-down": {
          if (flatItems.length === 0) return;
          const idx = focused ? flatItems.findIndex(i => i.id === focused.id) : -1;
          const next = flatItems[Math.min(flatItems.length - 1, idx + 1)]!;
          setFocusedId(next.id);
          if (peekCard) setPeekCard(next);
          return;
        }
        case "move-up": {
          if (flatItems.length === 0) return;
          const idx = focused ? flatItems.findIndex(i => i.id === focused.id) : flatItems.length;
          const prev = flatItems[Math.max(0, idx - 1)]!;
          setFocusedId(prev.id);
          if (peekCard) setPeekCard(prev);
          return;
        }
        case "open":
          if (focused) void openDetail(focused.id);
          return;
        case "peek":
          if (peekCard) setPeekCard(null);
          else if (focused) setPeekCard(focused);
          return;
        case "escape":
          if (peekCard) { setPeekCard(null); return; }
          if (selectedIds.length > 0) { setSelectedIds([]); return; }
          if (focusedId) setFocusedId(null);
          return;
        case "toggle-layout": {
          const next = layout === "board" ? "list" : "board";
          setLayout(next);
          syncUrl(next, queryText, repoFilter);
          return;
        }
        case "toggle-inspector":
          setShowProps(v => !v);
          return;
        case "search":
        case "filter":
          searchRef.current?.focus();
          return;
        case "filter-clear-last":
        case "filter-clear-all":
          setQueryText("");
          setRepoFilter("");
          syncUrl(layout, "", "");
          void reloadBoard({ q: "", repo: "" });
          return;
        case "select":
          if (focused) toggleSelect(focused.id);
          return;
        case "create":
          if (board.canEdit) setCreateOpen({ columnId: phoneColId || board.columns[0]?.id || "inbox", trigger: null });
          return;
        case "promote": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && board.canEdit) setPromoteOpen({ itemId: targetId, trigger: null });
          return;
        }
        case "edit":
        case "rename":
          if (sheetDetail) setEditSignal(n => n + 1);
          else if (focused) { void openDetail(focused.id).then(() => setEditSignal(n => n + 1)); }
          return;
        case "comment":
          if (sheetDetail) setFocusCommentSignal(n => n + 1);
          else if (focused) { void openDetail(focused.id).then(() => setFocusCommentSignal(n => n + 1)); }
          return;
        case "copy-id": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && navigator.clipboard) {
            void navigator.clipboard.writeText(targetId).then(() => toast.success(`Copied ${targetId}`), () => {});
          }
          return;
        }
        case "copy-url": {
          const targetId = sheetDetail?.item.id ?? focused?.id;
          if (targetId && navigator.clipboard) {
            const href = `${window.location.origin}/roadmap/${targetId}`;
            void navigator.clipboard.writeText(href).then(() => toast.success(`Copied link to ${targetId}`), () => {});
          }
          return;
        }
        case "go-inbox":
          setPhoneColId(board.columns.find(c => c.role === "inbox")?.id ?? board.columns[0]?.id ?? "inbox");
          return;
        case "go-next":
          setPhoneColId(board.columns.find(c => c.role === "next_up")?.id ?? board.columns[0]?.id ?? "inbox");
          return;
        case "go-done":
          setPhoneColId(board.columns.find(c => c.role === "done")?.id ?? board.columns[0]?.id ?? "inbox");
          return;
        case "status":
        case "priority":
        case "label-add":
        case "label-remove":
        case "assign":
        case "assign-me":
        case "due":
        case "project":
        case "dep-relates":
        case "dep-blocks":
        case "dep-blocked-by":
          if (focused && !sheetDetail) {
            setShowProps(true);
            void openDetail(focused.id);
          } else if (sheetDetail) {
            setShowProps(true);
          }
          break;
        case "go-mine":
        case "go-project":
        case "go-views":
        case "submit":
          break;
      }
    };
    window.addEventListener(ROADMAP_KEY_EVENT, onRoadmapKey);
    return () => window.removeEventListener(ROADMAP_KEY_EVENT, onRoadmapKey);
  }, [flatItems, focusedId, peekCard, selectedIds, layout, queryText, repoFilter, board, phoneColId, sheetDetail, openDetail, reloadBoard, syncUrl, toggleSelect]);

  const sheetIndex = sheetDetail ? flatItems.findIndex(i => i.id === sheetDetail.item.id) : -1;
  const isFiltered = queryText.trim() !== "" || repoFilter !== "";
  const modalPrimaryActive = createOpen !== null || promoteOpen !== null || sheetDetail !== null;

  return (
    <div className="rm-page" data-roadmap-board={board.board.id} data-roadmap-layout={layout}>
      <KPageHeader
        title={board.board.name}
        ctx={`${board.totalCount} ${board.totalCount === 1 ? "item" : "items"}`}
        right={
          board.canEdit ? (
            <KButton
              variant={modalPrimaryActive ? "outline" : "primary"}
              lead="plus"
              label="New item"
              docked
              onClick={e => setCreateOpen({ columnId: board.columns[0]?.id ?? "inbox", trigger: e.currentTarget })}
            />
          ) : undefined
        }
      />

      <div className="rm-toolbar">
        <form
          className="rm-search-wrap"
          onSubmit={e => {
            e.preventDefault();
            syncUrl(layout, queryText, repoFilter);
            void reloadBoard({ q: queryText, repo: repoFilter });
          }}
        >
          <KInput
            ref={searchRef}
            type="search"
            aria-label="Filter roadmap items"
            placeholder="Filter items… (/)"
            value={queryText}
            onChange={e => setQueryText(e.target.value)}
          />
        </form>
        {board.projects.length > 0 && (
          <KSelect
            sm
            aria-label="Filter by project"
            value={repoFilter}
            onChange={e => {
              const nextRepo = e.target.value;
              setRepoFilter(nextRepo);
              syncUrl(layout, queryText, nextRepo);
              void reloadBoard({ q: queryText, repo: nextRepo });
            }}
            items={[["", "All projects"], ...board.projects.map(p => [p.path, p.name] as const)]}
          />
        )}
        {isFiltered && (
          <KButton
            variant="ghost"
            sm
            label="Clear filters"
            onClick={() => {
              setQueryText("");
              setRepoFilter("");
              syncUrl(layout, "", "");
              void reloadBoard({ q: "", repo: "" });
            }}
          />
        )}
        <span className="rm-toolbar-spacer" />
        <KSeg
          label="Layout"
          current={layout}
          items={[
            { key: "board", label: "Board" },
            { key: "list", label: "List" },
          ]}
          onChange={key => {
            const next = key === "list" ? "list" : "board";
            setLayout(next);
            syncUrl(next, queryText, repoFilter);
          }}
        />
      </div>

      {bannerError && <KNotice>{bannerError}</KNotice>}

      {layout === "board" && (
        <>
          <div className="rm-phone-pager">
            <KSeg
              label="Columns"
              current={phoneColId}
              items={visibleColumns.map(c => ({
                key: c.id,
                label: c.name,
                count: <KCount n={c.totalCount} />,
              }))}
              onChange={setPhoneColId}
            />
          </div>

          <div className="rm-board-wrap">
            <div className="rm-board">
              {visibleColumns.map(col => {
                const overWip = col.wipLimit !== null && col.totalCount > col.wipLimit;
                const countLabel = col.wipLimit !== null
                  ? `${col.totalCount} / ${col.wipLimit}`
                  : col.shownCount < col.totalCount
                    ? `${col.shownCount} / ${col.totalCount}`
                    : `${col.totalCount}`;
                return (
                  <section
                    key={col.id}
                    className={dropColId === col.id ? "rm-col rm-col-drop" : "rm-col"}
                    data-column-id={col.id}
                    data-phone-inactive={col.id !== phoneColId ? "true" : undefined}
                    aria-label={col.name}
                    onDragOver={(e: DragEvent) => {
                      if (!dragItem || !board.canEdit) return;
                      e.preventDefault();
                      if (dropColId !== col.id) setDropColId(col.id);
                    }}
                    onDragLeave={() => { if (dropColId === col.id) setDropColId(null); }}
                    onDrop={(e: DragEvent) => {
                      e.preventDefault();
                      setDropColId(null);
                      if (!dragItem || !board.canEdit) return;
                      const dropped = dragItem;
                      setDragItem(null);
                      if (dropped.fromColumnId !== col.id) {
                        void moveItemTo(
                          { id: dropped.id, columnId: dropped.fromColumnId, position: dropped.fromPosition, version: dropped.version },
                          col.id,
                        );
                      }
                    }}
                  >
                    <header className="rm-col-h">
                      <ColumnGlyph role={col.role} />
                      <span className="rm-col-name">{col.name}</span>
                      <span className={overWip ? "rm-col-count rm-wip-over" : "rm-col-count"}>{countLabel}</span>
                      <div className="rm-col-actions">
                        <KButton
                          variant="ghost"
                          sm
                          iconOnly="more"
                          label={`${col.name} options`}
                          onClick={e => {
                            openMenu(e.currentTarget, col.name, [
                              { label: "Hide column", act: () => setHiddenCols(prev => [...prev, col.id]) },
                            ]);
                          }}
                        />
                        {board.canEdit && (
                          <KButton
                            variant="ghost"
                            sm
                            iconOnly="plus"
                            label={`Add to ${col.name}`}
                            onClick={e => setCreateOpen({ columnId: col.id, trigger: e.currentTarget })}
                          />
                        )}
                      </div>
                    </header>

                    <div className="rm-col-body">
                      {col.items.length === 0 ? (
                        <p className="rm-col-empty">No items in {col.name}</p>
                      ) : (
                        col.items.map(card => {
                          const isSelected = selectedIds.includes(card.id);
                          const isFocused = focusedId === card.id;
                          const isDragging = dragItem?.id === card.id;
                          const cls = [
                            "rm-card",
                            card.needsYou ? "rm-needs" : "",
                            isSelected ? "rm-selected" : "",
                            isFocused ? "rm-focused" : "",
                            isDragging ? "rm-dragging" : "",
                          ].filter(Boolean).join(" ");
                          return (
                            <article
                              key={card.id}
                              className={cls}
                              data-roadmap-card={card.id}
                              draggable={board.canEdit}
                              onDragStart={() => {
                                setDragItem({ id: card.id, fromColumnId: card.columnId, fromPosition: card.position, version: card.version });
                              }}
                              onDragEnd={() => { setDragItem(null); setDropColId(null); }}
                              onClick={e => {
                                setFocusedId(card.id);
                                if (e.metaKey || e.ctrlKey) { toggleSelect(card.id); return; }
                                void openDetail(card.id, e.currentTarget);
                              }}
                            >
                              <div className="rm-card-top">
                                <span className="rm-id">{card.id}</span>
                                <span className="rm-actor" title={actorText(card.actor)}>{actorText(card.actor)}</span>
                                <span className="rm-card-menu" onClick={e => e.stopPropagation()}>
                                  <KButton
                                    variant="ghost"
                                    sm
                                    iconOnly="more"
                                    label={`${card.id} menu`}
                                    onClick={e => openCardActionsMenu(e.currentTarget, card)}
                                  />
                                </span>
                              </div>
                              <div className="rm-card-title-row">
                                <ColumnGlyph role={col.role} />
                                <a
                                  className="rm-card-link"
                                  href={`/roadmap/${card.id}`}
                                  onClick={e => {
                                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setFocusedId(card.id);
                                      void openDetail(card.id, e.currentTarget);
                                    }
                                  }}
                                >
                                  {card.title}
                                </a>
                              </div>
                              {(card.priority > 0 || card.dueAt || card.labels.length > 0 || card.subItemsTotal > 0 || card.blockedByCount > 0 || card.linkedTasks.length > 0 || card.projectName) && (
                                <div className="rm-chips">
                                  <PriorityBars priority={card.priority} />
                                  {card.projectName && <span className="rm-pill">{card.projectName}</span>}
                                  {card.dueAt && <span className="rm-pill">{shortDate(card.dueAt)}</span>}
                                  {card.labels.map(l => (
                                    <span key={`${l.k}=${l.v}`} className="rm-pill">
                                      <span className="rm-pill-dot" aria-hidden="true" />
                                      <span>{l.k}={l.v}</span>
                                    </span>
                                  ))}
                                  {card.extraLabelsCount > 0 && <span className="rm-pill">+{card.extraLabelsCount}</span>}
                                  {card.subItemsTotal > 0 && (
                                    <span className="rm-pill">{card.subItemsDone}/{card.subItemsTotal}</span>
                                  )}
                                  {card.blockedByCount > 0 && (
                                    <span className="rm-pill rm-pill-strong">Blocked ({card.blockedByCount})</span>
                                  )}
                                  {card.linkedTasks.map(t => (
                                    <KChip key={t.taskId} word={t.statusWord} tone={t.needsYou ? "needs" : t.statusTone} />
                                  ))}
                                  {card.extraTasksCount > 0 && <span className="rm-pill">+{card.extraTasksCount}</span>}
                                </div>
                              )}
                              <div className="rm-card-foot">Created {shortDate(card.createdAt)}</div>
                            </article>
                          );
                        })
                      )}
                      {col.hasMore && col.nextCursor && (
                        <KButton
                          variant="outline"
                          sm
                          label="Load more"
                          busy={loadingCol === col.id ? "Loading…" : false}
                          disabled={loadingCol === col.id}
                          onClick={() => { void loadMoreColumn(col.id, col.nextCursor!); }}
                        />
                      )}
                    </div>
                  </section>
                );
              })}
            </div>

            {hiddenColumnList.length > 0 && (
              <aside className="rm-hidden-rail" aria-label="Hidden columns">
                <p className="rm-hidden-title">Hidden columns</p>
                {hiddenColumnList.map(col => (
                  <KButton
                    key={col.id}
                    variant="ghost"
                    sm
                    label={`${col.name} (${col.totalCount})`}
                    onClick={() => setHiddenCols(prev => prev.filter(id => id !== col.id))}
                  />
                ))}
              </aside>
            )}
          </div>
        </>
      )}

      {layout === "list" && (
        <div className="rm-list" data-roadmap-list="">
          {board.totalCount === 0 ? (
            <KEmpty
              title="No roadmap items yet"
              text={isFiltered ? "Try clearing your filters to see all items." : "Create an item to plan upcoming work across your projects."}
            />
          ) : (
            visibleColumns.map(col => {
              const collapsed = collapsedGroups[col.id] === true;
              return (
                <section key={col.id} className="rm-group" data-group-id={col.id} aria-label={col.name}>
                  <header className="rm-group-h">
                    <KButton
                      variant="ghost"
                      sm
                      iconOnly="chevron"
                      label={collapsed ? `Expand ${col.name}` : `Collapse ${col.name}`}
                      onClick={() => setCollapsedGroups(prev => ({ ...prev, [col.id]: !collapsed }))}
                    />
                    <ColumnGlyph role={col.role} />
                    <span className="rm-col-name">{col.name}</span>
                    <KCount n={col.totalCount} />
                    <span className="rm-toolbar-spacer" />
                    {board.canEdit && (
                      <KButton
                        variant="ghost"
                        sm
                        iconOnly="plus"
                        label={`Add to ${col.name}`}
                        onClick={e => setCreateOpen({ columnId: col.id, trigger: e.currentTarget })}
                      />
                    )}
                  </header>
                  {!collapsed && (
                    <div className="rm-group-rows">
                      {col.items.length === 0 ? (
                        <p className="rm-col-empty">No items in {col.name}</p>
                      ) : (
                        col.items.map(card => {
                          const isSelected = selectedIds.includes(card.id);
                          const isFocused = focusedId === card.id;
                          const cls = [
                            "rm-row",
                            card.needsYou ? "rm-needs" : "",
                            isSelected ? "rm-selected" : "",
                            isFocused ? "rm-focused" : "",
                          ].filter(Boolean).join(" ");
                          return (
                            <div
                              key={card.id}
                              className={cls}
                              data-roadmap-row={card.id}
                              onClick={e => {
                                setFocusedId(card.id);
                                void openDetail(card.id, e.currentTarget);
                              }}
                            >
                              {board.canEdit && (
                                <input
                                  type="checkbox"
                                  className="rm-check"
                                  aria-label={`Select ${card.id}`}
                                  checked={isSelected}
                                  onClick={e => e.stopPropagation()}
                                  onChange={() => toggleSelect(card.id)}
                                />
                              )}
                              <PriorityBars priority={card.priority} />
                              <span className="rm-id">{card.id}</span>
                              <ColumnGlyph role={col.role} />
                              <div className="rm-row-title-wrap">
                                <a
                                  className="rm-row-link"
                                  href={`/roadmap/${card.id}`}
                                  onClick={e => {
                                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setFocusedId(card.id);
                                      void openDetail(card.id, e.currentTarget);
                                    }
                                  }}
                                >
                                  {card.title}
                                </a>
                                {card.subItemsTotal > 0 && <span className="rm-row-sub">{card.subItemsDone}/{card.subItemsTotal}</span>}
                                {card.parentTitle && <span className="rm-row-sub">in {card.parentTitle}</span>}
                              </div>
                              <div className="rm-row-meta" onClick={e => e.stopPropagation()}>
                                {card.labels.map(l => (
                                  <span key={`${l.k}=${l.v}`} className="rm-pill">
                                    <span className="rm-pill-dot" aria-hidden="true" />
                                    <span>{l.k}={l.v}</span>
                                  </span>
                                ))}
                                {card.extraLabelsCount > 0 && <span className="rm-pill">+{card.extraLabelsCount}</span>}
                                {card.linkedTasks.slice(0, 1).map(t => (
                                  <KChip key={t.taskId} word={t.statusWord} tone={t.needsYou ? "needs" : t.statusTone} />
                                ))}
                                <span className="rm-actor">{actorText(card.actor)}</span>
                                <span className="rm-row-sub">{shortDate(card.createdAt)}</span>
                                <KButton
                                  variant="ghost"
                                  sm
                                  iconOnly="more"
                                  label={`${card.id} menu`}
                                  onClick={e => openCardActionsMenu(e.currentTarget, card)}
                                />
                              </div>
                            </div>
                          );
                        })
                      )}
                      {col.hasMore && col.nextCursor && (
                        <div className="rm-toolbar" style={{ padding: "8px 12px" }}>
                          <KButton
                            variant="outline"
                            sm
                            label="Load more"
                            busy={loadingCol === col.id ? "Loading…" : false}
                            onClick={() => { void loadMoreColumn(col.id, col.nextCursor!); }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      )}

      {selectedIds.length > 0 && board.canEdit && (
        <div className="rm-float-bar" role="region" aria-label="Bulk actions" data-roadmap-bulk-bar="">
          <span className="rm-float-label">{selectedIds.length} selected</span>
          <KButton variant="ghost" sm iconOnly="x" label="Clear selection" onClick={() => setSelectedIds([])} />
          <KButton
            variant="outline"
            sm
            label="Move"
            onClick={e => {
              openMenu(
                e.currentTarget,
                "Move selected items",
                board.columns.map(c => ({
                  label: c.name,
                  act: () => { void runBulk({ columnId: c.id }, `Moved ${selectedIds.length} items to ${c.name}`); },
                })),
              );
            }}
          />
          <KButton
            variant="outline"
            sm
            label="Priority"
            onClick={e => {
              openMenu(e.currentTarget, "Set priority", ([0, 1, 2, 3] as const).map(p => ({
                label: PRIORITY_LABELS[p],
                act: () => { void runBulk({ priority: p }, `Updated priority for ${selectedIds.length} items`); },
              })));
            }}
          />
          <KButton
            variant="outline"
            sm
            label="Archive"
            onClick={() => { void runBulk({ archive: true }, `Archived ${selectedIds.length} items`); }}
          />
        </div>
      )}

      {undoMove && selectedIds.length === 0 && (
        <div className="rm-float-bar" role="status" data-roadmap-undo-bar="">
          <span className="rm-float-label">Moved {undoMove.itemId} to {undoMove.toName}</span>
          <KButton variant="outline" sm label="Undo" onClick={() => { void performUndoMove(); }} />
          <KButton variant="ghost" sm iconOnly="x" label="Dismiss" onClick={() => setUndoMove(null)} />
        </div>
      )}

      {peekCard && !sheetDetail && (
        <aside className="rm-peek-card" aria-label={`Peek ${peekCard.id}`} data-roadmap-peek="">
          <div className="rm-card-top">
            <span className="rm-id">{peekCard.id}</span>
            <ColumnGlyph role={colRoleMap.get(peekCard.columnId) ?? "inbox"} />
            <span className="rm-actor">{actorText(peekCard.actor)}</span>
            <KButton variant="ghost" sm iconOnly="x" label="Close peek" onClick={() => setPeekCard(null)} />
          </div>
          <p className="rm-detail-title">{peekCard.title}</p>
          <div className="rm-chips">
            <PriorityBars priority={peekCard.priority} />
            {peekCard.projectName && <span className="rm-pill">{peekCard.projectName}</span>}
            {peekCard.labels.map(l => (
              <span key={`${l.k}=${l.v}`} className="rm-pill">{l.k}={l.v}</span>
            ))}
          </div>
          <div className="rm-form-actions">
            <KButton variant="outline" sm label="Open (Enter)" onClick={() => { void openDetail(peekCard.id); }} />
          </div>
        </aside>
      )}

      {createOpen && (
        <CreateItemSheet
          board={board}
          defaultColumnId={createOpen.columnId}
          defaultRepo={repoFilter || null}
          csrf={csrf}
          trigger={createOpen.trigger}
          onClose={() => setCreateOpen(null)}
          onCreated={() => {
            setCreateOpen(null);
            void reloadBoard();
          }}
        />
      )}

      {sheetDetail && (
        <KOverlay
          kind="drawer"
          title={sheetDetail.item.id}
          trigger={sheetTrigger}
          onClose={() => setSheetDetail(null)}
        >
          <ItemDetailBody
            detail={sheetDetail}
            csrf={csrf}
            inSheet
            {...(sheetIndex >= 0 ? {
              stepInfo: {
                index: sheetIndex,
                total: flatItems.length,
                onPrev: () => {
                  const prev = flatItems[Math.max(0, sheetIndex - 1)];
                  if (prev) void openDetail(prev.id, sheetTrigger);
                },
                onNext: () => {
                  const next = flatItems[Math.min(flatItems.length - 1, sheetIndex + 1)];
                  if (next) void openDetail(next.id, sheetTrigger);
                },
              },
            } : {})}
            showProps={showProps}
            onToggleProps={() => setShowProps(v => !v)}
            onRefresh={refreshDetail}
            onOpenItem={id => { void openDetail(id, sheetTrigger); }}
            onPromote={trigger => setPromoteOpen({ itemId: sheetDetail.item.id, trigger })}
            focusCommentSignal={focusCommentSignal}
            editSignal={editSignal}
          />
        </KOverlay>
      )}

      {promoteOpen && (
        <PromoteItemSheet
          itemId={promoteOpen.itemId}
          csrf={csrf}
          trigger={promoteOpen.trigger}
          onClose={() => setPromoteOpen(null)}
        />
      )}

      {board.canEdit && !modalPrimaryActive && (
        <KDock>
          <KButton
            variant="primary"
            lead="plus"
            label="New item"
            onClick={e => setCreateOpen({ columnId: phoneColId || board.columns[0]?.id || "inbox", trigger: e.currentTarget })}
          />
        </KDock>
      )}
    </div>
  );
}

// ---- Standalone Item Detail Page (`/roadmap/:id`) -------------------------------------------------------------------

export function RoadmapItemView({ view, csrf }: { view: BrowserRoadmapItemView; csrf: string }) {
  const [detail, setDetail] = useState<RoadmapItemDetailRead>(view.detail);
  const [showProps, setShowProps] = useState(true);
  const [focusCommentSignal, setFocusCommentSignal] = useState(0);
  const [editSignal, setEditSignal] = useState(0);
  const [promoteOpen, setPromoteOpen] = useState<{ itemId: string; trigger: HTMLElement | null } | null>(null);

  useEffect(() => { setDetail(view.detail); }, [view.detail]);

  const refresh = useCallback(async () => {
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(detail.item.id)}`, csrf);
    if (res.ok && res.data) setDetail(res.data);
  }, [detail.item.id, csrf]);

  useLiveRoom(view.room, event => {
    if (event === "change" || event === "reload") void refresh();
  });

  useEffect(() => {
    const onKey = (ev: Event) => {
      const action = (ev as CustomEvent<{ action: RoadmapShortcutAction }>).detail?.action;
      if (!action) return;
      if (action === "toggle-inspector") setShowProps(v => !v);
      else if (action === "promote" && detail.canPromote) setPromoteOpen({ itemId: detail.item.id, trigger: null });
      else if (action === "edit" || action === "rename") setEditSignal(n => n + 1);
      else if (action === "comment") setFocusCommentSignal(n => n + 1);
      else if (action === "copy-id" && navigator.clipboard) {
        void navigator.clipboard.writeText(detail.item.id).then(() => toast.success(`Copied ${detail.item.id}`), () => {});
      } else if (action === "copy-url" && navigator.clipboard) {
        void navigator.clipboard.writeText(window.location.href).then(() => toast.success(`Copied link to ${detail.item.id}`), () => {});
      }
    };
    window.addEventListener(ROADMAP_KEY_EVENT, onKey);
    return () => window.removeEventListener(ROADMAP_KEY_EVENT, onKey);
  }, [detail.item.id, detail.canPromote]);

  return (
    <div className="rm-detail-page" data-roadmap-item={detail.item.id}>
      <KPageHeader
        title={detail.item.id}
        back="/roadmap"
        phoneTitle={detail.item.id}
        right={<KLinkButton variant="ghost" sm href="/roadmap" lead="back" label="All items" />}
      />
      <ItemDetailBody
        detail={detail}
        csrf={csrf}
        inSheet={false}
        showProps={showProps}
        onToggleProps={() => setShowProps(v => !v)}
        onRefresh={refresh}
        onPromote={trigger => setPromoteOpen({ itemId: detail.item.id, trigger })}
        focusCommentSignal={focusCommentSignal}
        editSignal={editSignal}
      />
      {promoteOpen && (
        <PromoteItemSheet
          itemId={promoteOpen.itemId}
          csrf={csrf}
          trigger={promoteOpen.trigger}
          onClose={() => setPromoteOpen(null)}
        />
      )}
    </div>
  );
}
