/**
 * Roadmap item detail body (side sheet + `/roadmap/:id` standalone page).
 * Split into its own lazy chunk ("roadmap-item") so `/roadmap` never downloads detail/Markdown code on initial load.
 * Uses only kit components from `../ui/kit/index.js` and safe AST Markdown via `../ui/reply-blocks.js` (zero `dangerouslySetInnerHTML`).
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { BrowserRoadmapItemView } from "../../browser-workspace.js";
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction } from "../../keymap-global.js";
import type {
  RoadmapEventView,
  RoadmapItemDetailRead,
  RoadmapMutatedRead,
} from "../../roadmap-types.js";
import { useLiveRoom } from "../live.js";
import { toast } from "../toast.js";
import { ReplyBlocks } from "../ui/reply-blocks.js";
import {
  KButton,
  KChip,
  KCount,
  KDock,
  KField,
  KInfoLine,
  KInput,
  KLinkButton,
  KNote,
  KNotice,
  KPageHeader,
  KSelect,
  KTextarea,
} from "../ui/kit/index.js";
import type { RoadmapQuickActionKind, RoadmapQuickActionTarget } from "./roadmap-overlays.js";
import { actorText, apiFetch, ColumnGlyph, isoDateInput, PRIORITY_LABELS, shortDate } from "./roadmap-shared.js";
export { ensureRoadmapStyles as ensureStyles } from "./roadmap-shared.js";

const LazyRoadmapOverlays = lazy(() => import("./roadmap-overlays.js"));

function eventSummary(ev: RoadmapEventView, colNames: ReadonlyMap<string, string>): string {
  const who = actorText(ev.actor);
  const d = ev.detail;
  switch (ev.kind) {
    case "created": return `${who} created this item`;
    case "updated": return `${who} edited ${d["fields"] ?? "details"}`;
    case "moved": {
      const toId = d["toColumnId"] ?? d["to"] ?? "";
      const toName = d["toColumnName"] || colNames.get(toId) || toId || "another column";
      return `${who} moved to ${toName}`;
    }
    case "labeled": {
      const parts = [d["added"] ? `+${d["added"]}` : "", d["removed"] ? `-${d["removed"]}` : ""].filter(Boolean);
      return parts.length > 0 ? `${who} updated labels (${parts.join(" ")})` : `${who} updated labels`;
    }
    case "dep_changed": return `${who} ${d["action"] === "remove" ? "removed" : "added"} ${d["kind"] ?? "dependency"} ${d["targetItemId"] ?? d["target"] ?? ""}`.trim();
    case "commented": return `${who} commented`;
    case "linked":
      if (d["action"] === "moved-from") return `${who} moved task ${d["taskId"] ?? ""} to this item`.trim();
      if (d["action"] === "unmoved") return `${who} restored task ${d["taskId"] ?? ""} to Work`.trim();
      return `${who} ${d["action"] === "unlink" ? "unlinked" : "linked"} task ${d["taskId"] ?? ""}`.trim();
    case "promoted": return `${who} turned this into task ${d["taskId"] ?? ""}`.trim();
    case "synced": {
      const toId = d["toColumnId"] ?? "";
      const toName = d["toColumnName"] || colNames.get(toId) || toId;
      return toName ? `${who} synced to ${toName}` : `${who} synced status`;
    }
    case "archived": return `${who} archived this item`;
    case "restored": return `${who} restored this item`;
  }
}

export function ItemDetailBody({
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
  const [editBase, setEditBase] = useState(() => ({ version: item.version, title: item.title, body: item.body }));
  const [remoteChanged, setRemoteChanged] = useState(false);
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
  const assigneeBaseRef = useRef(item.assignee ?? "");
  const itemIdRef = useRef(item.id);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const editBaseVersionRef = useRef(editBase.version);
  editBaseVersionRef.current = editBase.version;

  const colNames = useMemo(() => new Map(detail.columns.map(c => [c.id, c.name])), [detail.columns]);

  // Reset every per-item draft when navigating to a different item (never carry drafts across items).
  useEffect(() => {
    itemIdRef.current = item.id;
    setEditing(false);
    setEditTitle(item.title);
    setEditBody(item.body);
    setEditBase({ version: item.version, title: item.title, body: item.body });
    setRemoteChanged(false);
    setAssigneeDraft(item.assignee ?? "");
    assigneeBaseRef.current = item.assignee ?? "";
    setCommentBody("");
    setNewLabel("");
    setNewSubTitle("");
    setNewDepTarget("");
    setProblem(null);
  }, [item.id]);

  // Preserve dirty drafts on live refreshes; only sync untouched fields and expose concurrent edits.
  useEffect(() => {
    if (itemIdRef.current !== item.id) return;
    const nextAssignee = item.assignee ?? "";
    setAssigneeDraft(prev => (prev === assigneeBaseRef.current ? nextAssignee : prev));
    assigneeBaseRef.current = nextAssignee;
    if (!editingRef.current) {
      setEditTitle(item.title);
      setEditBody(item.body);
      setEditBase({ version: item.version, title: item.title, body: item.body });
      setRemoteChanged(false);
    } else if (item.version !== editBaseVersionRef.current) {
      setRemoteChanged(true);
    }
  }, [item.id, item.version, item.title, item.body, item.assignee]);

  const startEditing = useCallback(() => {
    setEditTitle(item.title);
    setEditBody(item.body);
    setEditBase({ version: item.version, title: item.title, body: item.body });
    setRemoteChanged(false);
    setProblem(null);
    setEditing(true);
  }, [item.title, item.body, item.version]);

  const loadLatestDraft = () => {
    setEditTitle(item.title);
    setEditBody(item.body);
    setEditBase({ version: item.version, title: item.title, body: item.body });
    setRemoteChanged(false);
    setProblem(null);
  };

  useEffect(() => {
    if (focusCommentSignal > 0) commentRef.current?.focus();
  }, [focusCommentSignal]);

  useEffect(() => {
    if (editSignal > 0 && detail.canEdit && !editingRef.current) startEditing();
  }, [editSignal, detail.canEdit, startEditing]);

  const patchItem = async (payload: Record<string, unknown>, versionOverride?: number) => {
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "PATCH",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}`,
      csrf,
      { version: versionOverride ?? item.version, ...payload },
    );
    if (!res.ok || !res.data?.ok) {
      if (res.status === 409) setRemoteChanged(true);
      setProblem(res.error || "Could not save change.");
      return false;
    }
    await onRefresh();
    return true;
  };

  const saveEdit = async (forceLatest = false) => {
    setEditBusy(true);
    const ok = await patchItem({ title: editTitle.trim(), body: editBody }, forceLatest ? item.version : editBase.version);
    setEditBusy(false);
    if (ok) {
      setEditing(false);
      setRemoteChanged(false);
    }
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
    const targetItemId = item.id;
    setCommentBusy(true);
    setProblem(null);
    const res = await apiFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(targetItemId)}/comments`,
      csrf,
      { body: clean },
    );
    setCommentBusy(false);
    if (itemIdRef.current !== targetItemId) return;
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not post comment.");
      return;
    }
    setCommentBody("");
    await onRefresh();
  };

  const currentCol = detail.columns.find(c => c.id === item.columnId);
  const fieldEntries = Object.entries(item.fields);
  const retiredEntries = Object.entries(item.retiredFieldValues ?? {});

  return (
    <div data-roadmap-detail={item.id}>
      <div className="rm-detail-header">
        {currentCol && (
          <>
            <ColumnGlyph role={currentCol.role} />
            <span className="rm-col-name">{currentCol.name}</span>
          </>
        )}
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
              onSubmit={(e: FormEvent) => { e.preventDefault(); if (!editBusy) void saveEdit(false); }}
              onKeyDown={(e: ReactKeyboardEvent) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); if (!editBusy) void saveEdit(false); }
              }}
            >
              {remoteChanged && (
                <div data-roadmap-edit-conflict="">
                  <KNotice>
                    {item.title !== editBase.title || item.body !== editBase.body
                      ? "Updated elsewhere while you were editing. Your draft is kept."
                      : "Activity updated elsewhere. Your draft is kept."}
                  </KNotice>
                  <div className="rm-form-actions">
                    <KButton variant="ghost" sm label="Load latest" onClick={loadLatestDraft} />
                    <KButton variant="outline" sm label="Save my draft" busy={editBusy ? "Saving…" : false} disabled={editBusy} onClick={() => { void saveEdit(true); }} />
                  </div>
                </div>
              )}
              <KField label="Title">
                {ids => <KInput id={ids.id} value={editTitle} onChange={e => setEditTitle(e.target.value)} maxLength={200} autoFocus />}
              </KField>
              <KField label="Description">
                {ids => <KTextarea id={ids.id} value={editBody} onChange={e => setEditBody(e.target.value)} rows={6} />}
              </KField>
              <div className="rm-form-actions">
                <KButton variant="ghost" sm label="Cancel" onClick={() => { setEditing(false); setRemoteChanged(false); }} />
                <KButton variant="outline" sm type="submit" label="Save" busy={editBusy ? "Saving…" : false} disabled={editBusy} />
              </div>
            </form>
          ) : (
            <div className="rm-form-stack">
              <div className="rm-section-h">
                <h2 className="rm-detail-title">{item.title}</h2>
                {detail.canEdit && <KButton variant="ghost" sm label="Edit" onClick={startEditing} />}
              </div>
              {item.bodyBlocks.length > 0 ? (
                <div className="rm-body-prose">
                  <ReplyBlocks blocks={item.bodyBlocks} />
                </div>
              ) : (
                detail.canEdit
                  ? <div><KButton variant="ghost" sm label="Add description…" onClick={startEditing} /></div>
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
                    {task.relation === "moved-from" && <span className="rm-pill">Moved from</span>}
                    {task.relation === "promoted" && <span className="rm-pill">Promoted</span>}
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
                  <span>{eventSummary(ev, colNames)}</span>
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
              <span className="rm-prop-label">Type</span>
              <span className="rm-id">{item.schemaId}</span>
            </div>

            {(fieldEntries.length > 0 || retiredEntries.length > 0) && (
              <div className="rm-prop-row" data-roadmap-item-fields="">
                <span className="rm-prop-label">Fields</span>
                {fieldEntries.map(([k, v]) => (
                  <div key={k} className="rm-field-kv">
                    <span className="rm-prop-label">{k}</span>
                    <span>{v}</span>
                  </div>
                ))}
                {retiredEntries.map(([k, v]) => (
                  <div key={`retired-${k}`} className="rm-field-kv">
                    <span className="rm-prop-label">{k} (retired)</span>
                    <span>{v}</span>
                  </div>
                ))}
              </div>
            )}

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

export function RoadmapItemView({ view, csrf }: { view: BrowserRoadmapItemView; csrf: string }) {
  const [detail, setDetail] = useState<RoadmapItemDetailRead>(view.detail);
  const [showProps, setShowProps] = useState(true);
  const [focusCommentSignal, setFocusCommentSignal] = useState(0);
  const [editSignal, setEditSignal] = useState(0);
  const [overlay, setOverlay] = useState<
    | { kind: "promote"; itemId: string; trigger: HTMLElement | null }
    | { kind: "quick-action"; action: RoadmapQuickActionKind; item: RoadmapQuickActionTarget; trigger: HTMLElement | null }
    | null
  >(null);

  useEffect(() => { setDetail(view.detail); }, [view.detail]);

  const refresh = useCallback(async () => {
    const res = await apiFetch<RoadmapItemDetailRead>("GET", `/engine/roadmap/items/${encodeURIComponent(detail.item.id)}`, csrf);
    if (res.ok && res.data) setDetail(res.data);
  }, [detail.item.id, csrf]);

  useLiveRoom(view.room, event => {
    if (event === "change" || event === "reload") void refresh();
  });

  useEffect(() => {
    const quickTarget = (): RoadmapQuickActionTarget => ({
      id: detail.item.id,
      version: detail.item.version,
      title: detail.item.title,
      columnId: detail.item.columnId,
      priority: detail.item.priority,
      assignee: detail.item.assignee,
      dueAt: detail.item.dueAt,
      repo: detail.item.repo,
      labels: detail.item.allLabels,
    });
    const onKey = (ev: Event) => {
      const action = (ev as CustomEvent<{ action: RoadmapShortcutAction }>).detail?.action;
      if (!action) return;
      switch (action) {
        case "toggle-inspector": setShowProps(v => !v); return;
        case "promote":
          if (detail.canPromote) setOverlay({ kind: "promote", itemId: detail.item.id, trigger: null });
          return;
        case "edit": setEditSignal(n => n + 1); return;
        case "comment": setFocusCommentSignal(n => n + 1); return;
        case "copy-id":
          if (navigator.clipboard) {
            void navigator.clipboard.writeText(detail.item.id).then(() => toast.success(`Copied ${detail.item.id}`), () => {});
          }
          return;
        case "copy-url":
          if (navigator.clipboard) {
            void navigator.clipboard.writeText(window.location.href).then(() => toast.success(`Copied link to ${detail.item.id}`), () => {});
          }
          return;
        case "go-inbox":
        case "go-next":
        case "go-done":
        case "go-project":
        case "go-views":
          window.location.assign("/roadmap");
          return;
        case "go-mine": {
          const me = view.viewer?.trim();
          window.location.assign(me ? `/roadmap?actor=${encodeURIComponent(me)}` : "/roadmap");
          return;
        }
        case "assign-me": {
          if (!detail.canEdit) return;
          const me = view.viewer?.trim();
          if (!me) {
            setOverlay({ kind: "quick-action", action: "assign", item: quickTarget(), trigger: null });
            return;
          }
          void apiFetch<RoadmapMutatedRead>(
            "PATCH",
            `/engine/roadmap/items/${encodeURIComponent(detail.item.id)}`,
            csrf,
            { version: detail.item.version, assignee: me },
          ).then(res => {
            if (!res.ok || !res.data?.ok) {
              toast.error(res.error || "Could not assign item.");
              return;
            }
            toast.success(`Assigned ${detail.item.id} to ${me}`);
            void refresh();
          });
          return;
        }
        case "status":
        case "priority":
        case "label-add":
        case "label-remove":
        case "assign":
        case "rename":
        case "due":
        case "project":
        case "dep-relates":
        case "dep-blocks":
        case "dep-blocked-by":
          if (detail.canEdit) {
            setOverlay({ kind: "quick-action", action: action as RoadmapQuickActionKind, item: quickTarget(), trigger: null });
          }
          break;
        case "create":
        case "escape":
        case "filter":
        case "filter-clear-all":
        case "filter-clear-last":
        case "move-down":
        case "move-up":
        case "open":
        case "peek":
        case "search":
        case "select":
        case "submit":
        case "toggle-layout":
          break;
      }
    };
    window.addEventListener(ROADMAP_KEY_EVENT, onKey);
    return () => window.removeEventListener(ROADMAP_KEY_EVENT, onKey);
  }, [csrf, detail, refresh, view.viewer]);

  return (
    <div className="rm-detail-page" data-roadmap-item={detail.item.id}>
      <KPageHeader
        title={detail.item.id}
        back="/roadmap"
        phoneTitle={detail.item.id}
        right={<KLinkButton variant="ghost" sm href="/roadmap" lead="back" label="All items" />}
      />
      <ItemDetailBody
        key={detail.item.id}
        detail={detail}
        csrf={csrf}
        inSheet={false}
        showProps={showProps}
        onToggleProps={() => setShowProps(v => !v)}
        onRefresh={refresh}
        onPromote={trigger => setOverlay({ kind: "promote", itemId: detail.item.id, trigger })}
        focusCommentSignal={focusCommentSignal}
        editSignal={editSignal}
      />
      {overlay && (
        <Suspense fallback={null}>
          {overlay.kind === "promote" ? (
            <LazyRoadmapOverlays
              overlay={overlay}
              csrf={csrf}
              onClose={() => setOverlay(null)}
            />
          ) : (
            <LazyRoadmapOverlays
              overlay={overlay}
              columns={detail.columns}
              projects={detail.projects}
              csrf={csrf}
              onClose={() => setOverlay(null)}
              onMutated={() => { void refresh(); }}
            />
          )}
        </Suspense>
      )}
    </div>
  );
}
