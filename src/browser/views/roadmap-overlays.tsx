/**
 * Lazy-loaded Roadmap overlays (drawers & popovers) split into their own chunk so
 * `chunk-roadmap-view.js` stays well under its wire gzip ceiling:
 * - CreateItemSheet (with versioned typed schema fields)
 * - PromoteItemSheet (stale-safe digest-bound "Turn into task")
 * - DisplayOptionsPopover (List|Board, grouping, swimlanes, ordering, switches, display properties, Reset / Set default)
 * - FilterMenuPopover (Lead "describe what you want" AI filter preview + typed filter fields)
 * - SaveViewSheet (Personal / Everyone saved views)
 * - ImportMarkdownSheet (preview-first Markdown import -> external provenance)
 * - BoardManageSheet (board name, agent inbox, opt-in status sync, project-board split)
 */
import { useCallback, useEffect, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ROADMAP_CREATED_VIA,
  ROADMAP_DEFAULT_DISPLAY_OPTIONS,
  ROADMAP_DISPLAY_PROPERTIES,
  ROADMAP_PROVENANCE,
  type RoadmapBoardRead,
  type RoadmapCard,
  type RoadmapColumnSummary,
  type RoadmapCreatedVia,
  type RoadmapDisplayOptions,
  type RoadmapDisplayProperty,
  type RoadmapFilterPreviewRead,
  type RoadmapFilterSpec,
  type RoadmapGrouping,
  type RoadmapImportPreviewRead,
  type RoadmapLabel,
  type RoadmapMutatedRead,
  type RoadmapOrdering,
  type RoadmapPriority,
  type RoadmapProjectOption,
  type RoadmapPromotedRead,
  type RoadmapPromotePreviewRead,
  type RoadmapProvenance,
  type RoadmapSavedViewRead,
  type RoadmapSchemaDef,
  type RoadmapSplitBoardRead,
  type RoadmapSubGrouping,
} from "../../roadmap-types.js";
import { keyed } from "../mutation-key.js";
import {
  KButton,
  KField,
  KInfoLine,
  KInput,
  KNote,
  KNotice,
  KOverlay,
  KSeg,
  KSelect,
  KSwitchInput,
  KTextarea,
} from "../ui/kit/index.js";

const PROPERTY_LABELS: Readonly<Record<RoadmapDisplayProperty, string>> = {
  id: "ID",
  status: "Status",
  actor: "Actor",
  priority: "Priority",
  due: "Due date",
  labels: "Labels",
  links: "Links",
  source: "Source",
  created: "Created",
  updated: "Updated",
  linked_task: "Linked task",
};

const PROVENANCE_LABELS: Readonly<Record<RoadmapProvenance, string>> = {
  person: "Person",
  lead: "Lead",
  agent: "Agent",
  external: "External",
};

const CREATED_VIA_LABELS: Readonly<Record<RoadmapCreatedVia, string>> = {
  console: "Web console",
  cli: "CLI",
  mac: "Mac app",
  companion: "iOS / iPadOS",
  tui: "Terminal UI",
  lead: "Lead",
  "mcp-person": "Person MCP",
  "mcp-coordinator": "Coordinator MCP",
  "auto-review": "Auto review",
  "auto-handoff": "Auto handoff",
  import: "Markdown import",
};

async function overlayFetch<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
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

export type RoadmapQuickActionKind =
  | "status"
  | "priority"
  | "label-add"
  | "label-remove"
  | "assign"
  | "rename"
  | "due"
  | "project"
  | "dep-relates"
  | "dep-blocks"
  | "dep-blocked-by"
  | "go-project"
  | "go-views";

export type RoadmapQuickActionTarget = {
  id: string;
  version: number;
  title: string;
  columnId: string;
  priority: RoadmapPriority;
  assignee: string | null;
  dueAt: string | null;
  repo: string | null;
  labels: RoadmapLabel[];
};

export type RoadmapOverlayState =
  | { kind: "create"; columnId: string; trigger: HTMLElement | null }
  | { kind: "promote"; itemId: string; trigger: HTMLElement | null }
  | { kind: "display"; trigger: HTMLElement | null }
  | { kind: "filter"; trigger: HTMLElement | null }
  | { kind: "save-view"; trigger: HTMLElement | null; initialName?: string; initialShared?: boolean; editingViewId?: string | null }
  | { kind: "import"; trigger: HTMLElement | null }
  | { kind: "board-settings"; trigger: HTMLElement | null }
  | {
      kind: "quick-action";
      action: RoadmapQuickActionKind;
      item: RoadmapQuickActionTarget | null;
      trigger: HTMLElement | null;
    };

export type RoadmapOverlayHostProps =
  | {
      overlay: Extract<RoadmapOverlayState, { kind: "promote" }>;
      csrf: string;
      onClose: () => void;
    }
  | {
      overlay: Extract<RoadmapOverlayState, { kind: "quick-action" }>;
      columns: readonly RoadmapColumnSummary[];
      projects: readonly RoadmapProjectOption[];
      csrf: string;
      onClose: () => void;
      onMutated: (note?: string) => void;
    }
  | {
      overlay: RoadmapOverlayState;
      board: RoadmapBoardRead;
      schemas: readonly RoadmapSchemaDef[];
      views?: readonly RoadmapSavedViewRead[];
      activeViewId?: string | null;
      display: RoadmapDisplayOptions;
      defaultDisplay: RoadmapDisplayOptions | null;
      filter: RoadmapFilterSpec;
      defaultRepo: string | null;
      csrf: string;
      onClose: () => void;
      onDisplayChange: (next: RoadmapDisplayOptions) => void;
      onFilterChange: (next: RoadmapFilterSpec) => void;
      onSelectView?: (view: RoadmapSavedViewRead | null) => void;
      onRequestSaveView?: () => void;
      onMoved?: (item: Pick<RoadmapCard, "id" | "columnId" | "position" | "version">, toColumnId: string) => void;
      onCreated: (itemId: string | null) => void;
      onViewsChanged: (selectViewId?: string | null) => void;
      onBoardChanged: (nextBoardId?: string) => void;
    };

// ---- Create Item Drawer (with typed schema fields) ------------------------------------------------------------------

function CreateItemSheet({
  board,
  schemas,
  defaultColumnId,
  defaultRepo,
  csrf,
  trigger,
  onClose,
  onCreated,
}: {
  board: RoadmapBoardRead;
  schemas: readonly RoadmapSchemaDef[];
  defaultColumnId: string;
  defaultRepo: string | null;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onCreated: (itemId: string | null) => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [schemaId, setSchemaId] = useState(schemas[0]?.id ?? "item@1");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [columnId, setColumnId] = useState(defaultColumnId);
  const [priority, setPriority] = useState<RoadmapPriority>(0);
  const [repo, setRepo] = useState(defaultRepo ?? (board.projects.length === 1 ? board.projects[0]!.path : ""));
  const [labelsRaw, setLabelsRaw] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const activeSchema = schemas.find(s => s.id === schemaId) ?? null;

  const submit = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setProblem("Enter a short title first.");
      return;
    }
    const fields: Record<string, string | number> = {};
    if (activeSchema) {
      for (const f of activeSchema.fields) {
        const raw = (fieldValues[f.name] ?? "").trim();
        if (raw === "") continue;
        if (f.kind === "number") {
          const n = Number(raw);
          if (!Number.isFinite(n)) {
            setProblem(`${f.name} must be a number.`);
            return;
          }
          fields[f.name] = n;
        } else {
          fields[f.name] = raw;
        }
      }
    }
    setBusy(true);
    setProblem(null);
    const labels = labelsRaw.split(",").map(s => s.trim()).filter(Boolean);
    const payload: Record<string, unknown> = {
      boardId: board.board.id,
      columnId,
      schemaId,
      title: cleanTitle,
      priority,
      ...(body.trim() !== "" ? { body } : {}),
      ...(repo !== "" ? { repo } : { repo: null }),
      ...(labels.length > 0 ? { labels } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
      ...(dueDate !== "" ? { dueAt: `${dueDate}T00:00:00.000Z` } : {}),
    };
    const res = await overlayFetch<RoadmapMutatedRead>("POST", "/engine/roadmap/items", csrf, payload);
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
          <KField label="Type">
            {ids => (
              <KSelect
                id={ids.id}
                wide
                value={schemaId}
                onChange={e => { setSchemaId(e.target.value); setFieldValues({}); }}
                items={schemas.length > 0 ? schemas.map(s => [s.id, `${s.title} (${s.id})`] as const) : [["item@1", "Item (item@1)"]]}
              />
            )}
          </KField>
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

        {activeSchema && activeSchema.fields.length > 0 && (
          <div className="rm-form-grid" data-roadmap-schema-fields={activeSchema.id}>
            {activeSchema.fields.map(f => (
              <KField key={f.name} label={`${f.name}${f.required ? " *" : ""}`}>
                {ids => f.kind === "enum" && f.values && f.values.length > 0 ? (
                  <KSelect
                    id={ids.id}
                    wide
                    value={fieldValues[f.name] ?? ""}
                    onChange={e => setFieldValues(prev => ({ ...prev, [f.name]: e.target.value }))}
                    items={[["", "Select…"], ...f.values.map(v => [v, v] as const)]}
                  />
                ) : (
                  <KInput
                    id={ids.id}
                    type={f.kind === "date" ? "date" : f.kind === "number" ? "number" : "text"}
                    value={fieldValues[f.name] ?? ""}
                    onChange={e => setFieldValues(prev => ({ ...prev, [f.name]: e.target.value }))}
                    placeholder={f.kind === "person" ? "username" : f.name}
                  />
                )}
              </KField>
            ))}
          </div>
        )}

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

// ---- Stale-Safe "Turn into task" Drawer -----------------------------------------------------------------------------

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
    const res = await overlayFetch<RoadmapPromotePreviewRead>(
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
    const lines = acceptanceText.split("\n").map(s => s.trim()).filter(Boolean);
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
    if (!repo) { setProblem("Pick a project before creating a task."); return; }
    const acceptance = buildAcceptance();
    if (acceptance.length === 0) { setProblem("Add at least one acceptance check."); return; }
    setBusy(true);
    setProblem(null);
    setStale(false);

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
      const re = await overlayFetch<RoadmapPromotePreviewRead>(
        "POST",
        `/engine/roadmap/items/${encodeURIComponent(itemId)}/promote-preview`,
        csrf,
        { repo, title, goal, acceptance, planning, deliverable, checks: checks === "" ? null : checks, allowAdditionalTask },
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

    const res = await overlayFetch<RoadmapPromotedRead>(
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
      if (res.status === 409 || res.data?.error === "stale-proposal") setStale(true);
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
            onKeyDown={(e: ReactKeyboardEvent) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                if (!busy && (!preview.requiresAdditionalAck || allowAdditionalTask)) void commit();
              }
            }}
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
                <span>Create an additional task (already linked to {preview.existingTaskIds.join(", ")})</span>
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

// ---- Display Options Popover (refs/linear-display-options.webp in Toolroll Signal) ----------------------------------

function DisplayOptionsPopover({
  board,
  display,
  defaultDisplay,
  csrf,
  trigger,
  onClose,
  onChange,
  onDefaultSaved,
}: {
  board: RoadmapBoardRead;
  display: RoadmapDisplayOptions;
  defaultDisplay: RoadmapDisplayOptions | null;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onChange: (next: RoadmapDisplayOptions) => void;
  onDefaultSaved: () => void;
}) {
  const [savingDefault, setSavingDefault] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const toggleProp = (prop: RoadmapDisplayProperty) => {
    const has = display.properties.includes(prop);
    const nextProps = has
      ? display.properties.filter(p => p !== prop)
      : [...display.properties, prop];
    onChange({ ...display, properties: nextProps });
  };

  const resetDisplay = () => {
    const base = defaultDisplay ?? ROADMAP_DEFAULT_DISPLAY_OPTIONS;
    onChange({ ...base, properties: [...base.properties] });
    setNote(null);
  };

  const saveDefaultForEveryone = async () => {
    setSavingDefault(true);
    setNote(null);
    const res = await overlayFetch<RoadmapMutatedRead>("PATCH", "/engine/roadmap/config", csrf, {
      boardId: board.board.id,
      defaultDisplay: display,
    });
    setSavingDefault(false);
    if (!res.ok || !res.data?.ok) {
      setNote(res.error || "Could not save board default.");
      return;
    }
    setNote("Saved as default for everyone on this board.");
    onDefaultSaved();
  };

  return (
    <KOverlay kind="popover" title="Display" trigger={trigger} onClose={() => onClose()}>
      <div className="rm-pop-body" data-roadmap-display-popover="">
        {note && <KInfoLine>{note}</KInfoLine>}
        <div className="rm-pop-grid">
          <span className="rm-prop-label">Layout</span>
          <KSeg
            label="Layout"
            current={display.layout}
            items={[{ key: "list", label: "List" }, { key: "board", label: "Board" }]}
            onChange={key => onChange({ ...display, layout: key === "list" ? "list" : "board" })}
          />
          <span className="rm-prop-label">Grouping</span>
          <KSelect
            sm
            wide
            aria-label="Grouping"
            value={display.grouping}
            onChange={e => onChange({ ...display, grouping: e.target.value as RoadmapGrouping })}
            items={[
              ["column", "Column"],
              ["priority", "Priority"],
              ["project", "Project"],
              ["label", "Label key"],
              ["actor", "Actor"],
            ]}
          />
          {display.grouping === "label" && (
            <>
              <span className="rm-prop-label">Label key</span>
              <KInput
                aria-label="Label key for grouping"
                value={display.groupLabelKey}
                onChange={e => onChange({ ...display, groupLabelKey: e.target.value.trim().toLowerCase() })}
                placeholder="area"
              />
            </>
          )}
          <span className="rm-prop-label">Sub-grouping</span>
          <KSelect
            sm
            wide
            aria-label="Sub-grouping"
            value={display.subGrouping}
            onChange={e => onChange({ ...display, subGrouping: e.target.value as RoadmapSubGrouping })}
            items={[
              ["none", "None"],
              ["column", "Column"],
              ["priority", "Priority"],
              ["project", "Project"],
              ["actor", "Actor"],
            ]}
          />
          <span className="rm-prop-label">Ordering</span>
          <KSelect
            sm
            wide
            aria-label="Ordering"
            value={display.ordering}
            onChange={e => onChange({ ...display, ordering: e.target.value as RoadmapOrdering })}
            items={[
              ["manual", "Manual"],
              ["priority", "Priority"],
              ["updated", "Updated"],
              ["created", "Created"],
              ["due", "Due date"],
            ]}
          />
        </div>

        <div className="rm-pop-switches">
          <KSwitchInput
            label="Order completed by recency"
            checked={display.orderCompletedByRecency}
            onChange={e => onChange({ ...display, orderCompletedByRecency: e.target.checked })}
          />
          <KSwitchInput
            label="Show completed items"
            checked={display.showCompleted === "all"}
            onChange={e => onChange({ ...display, showCompleted: e.target.checked ? "all" : "hide" })}
          />
          <KSwitchInput
            label="Show sub-items"
            checked={display.showSubItems}
            onChange={e => onChange({ ...display, showSubItems: e.target.checked })}
          />
          <KSwitchInput
            label="Show empty groups"
            checked={display.showEmptyGroups}
            onChange={e => onChange({ ...display, showEmptyGroups: e.target.checked })}
          />
        </div>

        <div className="rm-pop-section">
          <span className="rm-prop-label">Display properties</span>
          <div className="rm-chips">
            {ROADMAP_DISPLAY_PROPERTIES.map(prop => {
              const active = display.properties.includes(prop);
              return (
                <KButton
                  key={prop}
                  sm
                  variant={active ? "outline" : "ghost"}
                  aria-pressed={active}
                  label={PROPERTY_LABELS[prop]}
                  onClick={() => toggleProp(prop)}
                />
              );
            })}
          </div>
        </div>

        <div className="rm-pop-foot">
          <KButton variant="ghost" sm label="Reset" onClick={resetDisplay} />
          {board.canEdit && (
            <KButton
              variant="outline"
              sm
              label="Set default for everyone"
              busy={savingDefault ? "Saving…" : false}
              disabled={savingDefault}
              onClick={() => { void saveDefaultForEveryone(); }}
            />
          )}
        </div>
      </div>
    </KOverlay>
  );
}

// ---- + Filter Menu Popover & Lead AI Filter Preview (refs/linear-filter-menu.webp) ----------------------------------

function FilterMenuPopover({
  board,
  schemas,
  filter,
  csrf,
  trigger,
  onClose,
  onChange,
}: {
  board: RoadmapBoardRead;
  schemas: readonly RoadmapSchemaDef[];
  filter: RoadmapFilterSpec;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onChange: (next: RoadmapFilterSpec) => void;
}) {
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPreview, setAiPreview] = useState<RoadmapFilterPreviewRead | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState("");
  const [actorDraft, setActorDraft] = useState(filter.actor ?? "");

  const runAiPreview = async (e: FormEvent) => {
    e.preventDefault();
    const prompt = aiPrompt.trim();
    if (!prompt) return;
    setAiBusy(true);
    setAiError(null);
    const res = await overlayFetch<RoadmapFilterPreviewRead>("POST", "/engine/roadmap/filter-preview", csrf, {
      prompt,
      boardId: board.board.id,
    });
    setAiBusy(false);
    if (!res.ok || !res.data) {
      setAiError(res.error || "Could not preview filter.");
      return;
    }
    setAiPreview(res.data);
  };

  const applyAiPreview = () => {
    if (!aiPreview) return;
    onChange({ ...aiPreview.filter });
    onClose();
  };

  const addLabelFilter = (e: FormEvent) => {
    e.preventDefault();
    const raw = labelDraft.trim().toLowerCase();
    if (!raw) return;
    const token = raw.includes("=") ? raw : `tag=${raw}`;
    const next = [...new Set([...(filter.labels ?? []), token])];
    onChange({ ...filter, labels: next });
    setLabelDraft("");
  };

  const setSingleOrClear = <K extends keyof RoadmapFilterSpec>(key: K, val: RoadmapFilterSpec[K] | undefined) => {
    const next: RoadmapFilterSpec = { ...filter };
    if (val === undefined) delete next[key];
    else next[key] = val;
    onChange(next);
  };

  return (
    <KOverlay kind="popover" title="Filter" trigger={trigger} onClose={() => onClose()}>
      <div className="rm-pop-body" data-roadmap-filter-popover="">
        <form className="rm-form-stack" onSubmit={e => { void runAiPreview(e); }}>
          <span className="rm-prop-label">Describe what you want</span>
          <div className="rm-inline-form">
            <KInput
              aria-label="Describe what you want to filter"
              data-roadmap-ai-filter-input=""
              placeholder="e.g. high priority bugs in Inbox"
              value={aiPrompt}
              onChange={e => setAiPrompt(e.target.value)}
            />
            <KButton variant="outline" sm type="submit" label="Preview" busy={aiBusy ? "…" : false} disabled={aiBusy || aiPrompt.trim() === ""} />
          </div>
          {aiError && <KNotice>{aiError}</KNotice>}
          {aiPreview && (
            <div className="rm-ai-preview" data-roadmap-ai-preview="">
              <KNote>{aiPreview.explanation}</KNote>
              <div className="rm-form-actions">
                <KButton variant="ghost" sm label="Dismiss" onClick={() => setAiPreview(null)} />
                <KButton variant="outline" sm label="Apply preview" onClick={applyAiPreview} />
              </div>
            </div>
          )}
        </form>

        <div className="rm-pop-grid">
          <span className="rm-prop-label">Column</span>
          <KSelect
            sm
            wide
            aria-label="Filter column"
            value={filter.columns?.[0] ?? ""}
            onChange={e => setSingleOrClear("columns", e.target.value ? [e.target.value] : undefined)}
            items={[["", "Any column"], ...board.columns.map(c => [c.id, c.name] as const)]}
          />

          <span className="rm-prop-label">Priority</span>
          <KSelect
            sm
            wide
            aria-label="Filter priority"
            value={filter.priorities?.[0] !== undefined ? String(filter.priorities[0]) : ""}
            onChange={e => setSingleOrClear("priorities", e.target.value !== "" ? [Number(e.target.value) as RoadmapPriority] : undefined)}
            items={[["", "Any priority"], ["3", "High"], ["2", "Medium"], ["1", "Low"], ["0", "None"]]}
          />

          <span className="rm-prop-label">Type</span>
          <KSelect
            sm
            wide
            aria-label="Filter schema"
            value={filter.schemas?.[0] ?? ""}
            onChange={e => setSingleOrClear("schemas", e.target.value ? [e.target.value] : undefined)}
            items={[["", "Any type"], ...schemas.map(s => [s.id, `${s.title} (${s.id})`] as const)]}
          />

          <span className="rm-prop-label">Origin</span>
          <KSelect
            sm
            wide
            aria-label="Filter provenance"
            value={filter.provenances?.[0] ?? ""}
            onChange={e => setSingleOrClear("provenances", e.target.value ? [e.target.value as RoadmapProvenance] : undefined)}
            items={[["", "Any origin"], ...ROADMAP_PROVENANCE.map(p => [p, PROVENANCE_LABELS[p]] as const)]}
          />

          <span className="rm-prop-label">Created via</span>
          <KSelect
            sm
            wide
            aria-label="Filter creator surface"
            value={filter.createdVia?.[0] ?? ""}
            onChange={e => setSingleOrClear("createdVia", e.target.value ? [e.target.value as RoadmapCreatedVia] : undefined)}
            items={[["", "Any surface"], ...ROADMAP_CREATED_VIA.map(v => [v, CREATED_VIA_LABELS[v]] as const)]}
          />

          <span className="rm-prop-label">Project</span>
          <KSelect
            sm
            wide
            aria-label="Filter project"
            value={filter.repo ?? ""}
            onChange={e => setSingleOrClear("repo", e.target.value || undefined)}
            items={[["", "All projects"], ...board.projects.map(p => [p.path, p.name] as const)]}
          />

          <span className="rm-prop-label">Relations</span>
          <KSelect
            sm
            wide
            aria-label="Filter blocked state"
            value={filter.blocked ?? ""}
            onChange={e => setSingleOrClear("blocked", e.target.value ? (e.target.value as "only" | "unblocked") : undefined)}
            items={[["", "Any"], ["only", "Blocked only"], ["unblocked", "Not blocked"]]}
          />

          <span className="rm-prop-label">Due date</span>
          <KSelect
            sm
            wide
            aria-label="Filter due date"
            value={filter.due ?? ""}
            onChange={e => setSingleOrClear("due", e.target.value ? (e.target.value as "overdue" | "week" | "has" | "none") : undefined)}
            items={[["", "Any"], ["overdue", "Overdue"], ["week", "Due within 7 days"], ["has", "Has due date"], ["none", "No due date"]]}
          />

          <span className="rm-prop-label">Linked tasks</span>
          <KSelect
            sm
            wide
            aria-label="Filter linked tasks"
            value={filter.hasLinks ?? ""}
            onChange={e => setSingleOrClear("hasLinks", e.target.value ? (e.target.value as "any" | "needs-you" | "none") : undefined)}
            items={[["", "Any"], ["any", "Has linked task"], ["needs-you", "Waiting on you"], ["none", "No linked task"]]}
          />
        </div>

        <form className="rm-inline-form" onSubmit={addLabelFilter}>
          <KInput
            aria-label="Filter by label"
            placeholder="Label (e.g. area=web)"
            value={labelDraft}
            onChange={e => setLabelDraft(e.target.value)}
          />
          <KButton variant="outline" sm type="submit" label="Add" />
        </form>

        <form
          className="rm-inline-form"
          onSubmit={e => { e.preventDefault(); setSingleOrClear("actor", actorDraft.trim() || undefined); }}
        >
          <KInput
            aria-label="Filter by actor"
            placeholder="Actor (person or agent)"
            value={actorDraft}
            onChange={e => setActorDraft(e.target.value)}
          />
          <KButton variant="outline" sm type="submit" label="Set" />
        </form>

        <div className="rm-pop-switches">
          <KSwitchInput
            label="Has sub-items only"
            checked={filter.hasSubItems === true}
            onChange={e => setSingleOrClear("hasSubItems", e.target.checked ? true : undefined)}
          />
          <KSwitchInput
            label="Include archived"
            checked={filter.includeArchived === true}
            onChange={e => setSingleOrClear("includeArchived", e.target.checked ? true : undefined)}
          />
        </div>

        <div className="rm-pop-foot">
          <KButton variant="ghost" sm label="Clear all" onClick={() => onChange({})} />
          <KButton variant="outline" sm label="Done" onClick={onClose} />
        </div>
      </div>
    </KOverlay>
  );
}

// ---- Save View Popover (Personal / Everyone) ------------------------------------------------------------------------

function SaveViewSheet({
  board,
  display,
  filter,
  initialName,
  initialShared,
  editingViewId,
  csrf,
  trigger,
  onClose,
  onSaved,
}: {
  board: RoadmapBoardRead;
  display: RoadmapDisplayOptions;
  filter: RoadmapFilterSpec;
  initialName?: string;
  initialShared?: boolean;
  editingViewId?: string | null;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onSaved: (viewId: string | null) => void;
}) {
  const [name, setName] = useState(initialName ?? "");
  const [shared, setShared] = useState(initialShared === true && board.canEdit);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) { setProblem("Enter a short view name."); return; }
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapMutatedRead>("PUT", "/engine/roadmap/views", csrf, {
      ...(editingViewId ? { id: editingViewId } : {}),
      boardId: board.board.id,
      name: clean,
      shared,
      spec: { display, filter },
    });
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not save view.");
      return;
    }
    onSaved(res.data.itemId);
  };

  return (
    <KOverlay kind="popover" title={editingViewId ? "Update view" : "Save view"} trigger={trigger} onClose={() => onClose()}>
      <form
        className="rm-pop-body"
        onSubmit={e => { void submit(e); }}
        onKeyDown={(e: ReactKeyboardEvent) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            if (!busy) void submit(e);
          }
        }}
        data-roadmap-save-view=""
      >
        {problem && <KNotice>{problem}</KNotice>}
        <KField label="View name">
          {ids => (
            <KInput
              id={ids.id}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="e.g. High priority bugs"
              maxLength={60}
              autoFocus
            />
          )}
        </KField>
        {board.canEdit && (
          <KField label="Visibility">
            {() => (
              <KSeg
                label="View visibility"
                current={shared ? "everyone" : "personal"}
                items={[
                  { key: "personal", label: "Personal" },
                  { key: "everyone", label: "Everyone" },
                ]}
                onChange={key => setShared(key === "everyone")}
              />
            )}
          </KField>
        )}
        <div className="rm-form-actions">
          <KButton variant="ghost" sm label="Cancel" onClick={onClose} />
          <KButton variant="primary" sm type="submit" label="Save view" busy={busy ? "Saving…" : false} disabled={busy} />
        </div>
      </form>
    </KOverlay>
  );
}

// ---- Preview-first Markdown Import Drawer ---------------------------------------------------------------------------

function ImportMarkdownSheet({
  board,
  schemas,
  defaultRepo,
  csrf,
  trigger,
  onClose,
  onImported,
}: {
  board: RoadmapBoardRead;
  schemas: readonly RoadmapSchemaDef[];
  defaultRepo: string | null;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onImported: () => void;
}) {
  const [markdown, setMarkdown] = useState("");
  const [repo, setRepo] = useState(defaultRepo ?? (board.projects.length === 1 ? board.projects[0]!.path : ""));
  const [columnId, setColumnId] = useState(board.columns[0]?.id ?? "inbox");
  const [schemaId, setSchemaId] = useState(schemas[0]?.id ?? "item@1");
  const [preview, setPreview] = useState<RoadmapImportPreviewRead | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const runPreview = async (e: FormEvent) => {
    e.preventDefault();
    if (!markdown.trim()) { setProblem("Paste Markdown headings or bullet items first."); return; }
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapImportPreviewRead>("POST", "/engine/roadmap/import", csrf, {
      markdown,
      boardId: board.board.id,
      repo: repo || null,
      columnId,
      schemaId,
      apply: false,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      setProblem(res.error || "Could not preview Markdown import.");
      return;
    }
    setPreview(res.data);
  };

  const applyImport = async () => {
    if (!preview || preview.validCount === 0 || preview.invalidCount > 0) return;
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapImportPreviewRead>("POST", "/engine/roadmap/import", csrf, {
      markdown,
      boardId: board.board.id,
      repo: repo || null,
      columnId,
      schemaId,
      apply: true,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      setProblem(res.error || "Could not import items.");
      return;
    }
    onImported();
  };

  return (
    <KOverlay kind="drawer" title="Import Markdown" sub="Preview parsed items before creating them" trigger={trigger} onClose={() => onClose()}>
      <div className="rm-form-stack" data-roadmap-import-sheet="">
        {problem && <KNotice>{problem}</KNotice>}
        <KInfoLine>Imported items are stamped as external text and always require your approval before running.</KInfoLine>
        <form className="rm-form-stack" onSubmit={e => { void runPreview(e); }}>
          <KField label="Markdown" hint="Headings map to column names (e.g. ## Next up); bullet items become cards with #key=value labels and [high] priority.">
            {ids => (
              <KTextarea
                id={ids.id}
                aria-describedby={ids.describedBy || undefined}
                rows={7}
                value={markdown}
                onChange={e => { setMarkdown(e.target.value); setPreview(null); }}
                placeholder={"## Next up\n- Tighten webhook signature TTL #area=security [high]\n- Document backup verify steps #area=docs"}
              />
            )}
          </KField>
          <div className="rm-form-grid">
            <KField label="Project">
              {ids => (
                <KSelect
                  id={ids.id}
                  wide
                  value={repo}
                  onChange={e => { setRepo(e.target.value); setPreview(null); }}
                  items={[["", "No project"], ...board.projects.map(p => [p.path, p.name] as const)]}
                />
              )}
            </KField>
            <KField label="Default column">
              {ids => (
                <KSelect
                  id={ids.id}
                  wide
                  value={columnId}
                  onChange={e => { setColumnId(e.target.value); setPreview(null); }}
                  items={board.columns.map(c => [c.id, c.name] as const)}
                />
              )}
            </KField>
            <KField label="Schema">
              {ids => (
                <KSelect
                  id={ids.id}
                  wide
                  value={schemaId}
                  onChange={e => { setSchemaId(e.target.value); setPreview(null); }}
                  items={schemas.length > 0 ? schemas.map(s => [s.id, `${s.title} (${s.id})`] as const) : [["item@1", "Item (item@1)"]]}
                />
              )}
            </KField>
          </div>
          <div className="rm-form-actions">
            <KButton variant="ghost" label="Cancel" onClick={onClose} />
            <KButton variant="outline" type="submit" label="Preview import" busy={busy && !preview ? "Checking…" : false} disabled={busy} />
            {preview && (
              <KButton
                variant="primary"
                label={`Import ${preview.validCount} ${preview.validCount === 1 ? "item" : "items"}`}
                busy={busy ? "Importing…" : false}
                disabled={busy || preview.validCount === 0 || preview.invalidCount > 0}
                onClick={() => { void applyImport(); }}
              />
            )}
          </div>
        </form>

        {preview && (
          <section className="rm-section" aria-label="Import preview" data-roadmap-import-preview="">
            <div className="rm-section-h">
              <h3 className="rm-section-title">Preview ({preview.validCount} valid, {preview.invalidCount} invalid)</h3>
            </div>
            {preview.warnings.map((w, idx) => <KInfoLine key={idx}>{w}</KInfoLine>)}
            <div className="rm-sublist">
              {preview.items.map(it => (
                <div key={it.index} className="rm-subitem">
                  <span className="rm-id">#{it.index}</span>
                  <span className="rm-pill">{it.columnName}</span>
                  <span className="rm-row-link">{it.title}</span>
                  {it.problem && <span className="rm-pill rm-pill-strong">{it.problem}</span>}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </KOverlay>
  );
}

// ---- Board Settings & Project-Board Split Drawer --------------------------------------------------------------------

function BoardManageSheet({
  board,
  csrf,
  trigger,
  onClose,
  onChanged,
}: {
  board: RoadmapBoardRead;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onChanged: (nextBoardId?: string) => void;
}) {
  const [name, setName] = useState(board.board.name);
  const [inboxId, setInboxId] = useState(board.board.agentInboxColumnId);
  const [statusSync, setStatusSync] = useState(board.board.statusSync);
  const [splitRepo, setSplitRepo] = useState(board.projects[0]?.path ?? "");
  const [splitName, setSplitName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const saveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapMutatedRead>("PATCH", "/engine/roadmap/config", csrf, {
      boardId: board.board.id,
      name: name.trim() || board.board.name,
      agentInboxColumnId: inboxId,
      statusSync,
    });
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not update board settings.");
      return;
    }
    onChanged();
  };

  const runSplit = async (e: FormEvent) => {
    e.preventDefault();
    if (!splitRepo) { setProblem("Choose a project to split."); return; }
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapSplitBoardRead>("POST", "/engine/roadmap/split", csrf, {
      repo: splitRepo,
      ...(splitName.trim() !== "" ? { name: splitName.trim() } : {}),
    });
    setBusy(false);
    if (!res.ok || !res.data?.ok || !res.data.boardId) {
      setProblem(res.error || "Could not split project board.");
      return;
    }
    onChanged(res.data.boardId);
  };

  return (
    <KOverlay kind="drawer" title="Board settings" trigger={trigger} onClose={() => onClose()}>
      <div className="rm-form-stack" data-roadmap-board-settings="">
        {problem && <KNotice>{problem}</KNotice>}
        <form
          className="rm-form-stack"
          onSubmit={e => { void saveSettings(e); }}
          onKeyDown={(e: ReactKeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              if (!busy) void saveSettings(e);
            }
          }}
        >
          <KField label="Board name">
            {ids => <KInput id={ids.id} value={name} onChange={e => setName(e.target.value)} maxLength={80} />}
          </KField>
          <KField label="Agent inbox column" hint="Where Lead, MCP, and automatic review items land.">
            {ids => (
              <KSelect
                id={ids.id}
                wide
                value={inboxId}
                onChange={e => setInboxId(e.target.value)}
                items={board.columns.map(c => [c.id, c.name] as const)}
              />
            )}
          </KField>
          <KSwitchInput
            label="Sync item column with linked task status"
            checked={statusSync}
            onChange={e => setStatusSync(e.target.checked)}
          />
          <div className="rm-form-actions">
            <KButton variant="ghost" label="Cancel" onClick={onClose} />
            <KButton variant="primary" type="submit" label="Save settings" busy={busy ? "Saving…" : false} disabled={busy} />
          </div>
        </form>

        {board.board.id === "global" && board.projects.length > 0 && (
          <section className="rm-section" aria-label="Split project board">
            <h3 className="rm-section-title">Split project into its own board</h3>
            <KNote>Moves one project's items onto a dedicated board without losing history or task links.</KNote>
            <form className="rm-form-stack" onSubmit={e => { void runSplit(e); }}>
              <KField label="Project">
                {ids => (
                  <KSelect
                    id={ids.id}
                    wide
                    value={splitRepo}
                    onChange={e => setSplitRepo(e.target.value)}
                    items={board.projects.map(p => [p.path, p.name] as const)}
                  />
                )}
              </KField>
              <KField label="Board name (optional)">
                {ids => <KInput id={ids.id} value={splitName} onChange={e => setSplitName(e.target.value)} placeholder="Defaults to project name" maxLength={80} />}
              </KField>
              <div className="rm-form-actions">
                <KButton variant="outline" type="submit" label="Split project board" busy={busy ? "Splitting…" : false} disabled={busy || !splitRepo} />
              </div>
            </form>
          </section>
        )}
      </div>
    </KOverlay>
  );
}

// ---- Linear Keyboard Quick-Action Popover ---------------------------------------------------------------------------

const QUICK_PRIORITY_ITEMS: readonly (readonly [RoadmapPriority, string])[] = [
  [3, "High"],
  [2, "Medium"],
  [1, "Low"],
  [0, "None"],
];

function quickActionTitle(action: RoadmapQuickActionKind, itemId: string | null): string {
  const suffix = itemId ? ` · ${itemId}` : "";
  switch (action) {
    case "status": return `Change status${suffix}`;
    case "priority": return `Change priority${suffix}`;
    case "label-add": return `Add label${suffix}`;
    case "label-remove": return `Remove label${suffix}`;
    case "assign": return `Assign${suffix}`;
    case "rename": return `Rename${suffix}`;
    case "due": return `Set due date${suffix}`;
    case "project": return `Set project${suffix}`;
    case "dep-relates": return `Relate item${suffix}`;
    case "dep-blocks": return `Mark blocking${suffix}`;
    case "dep-blocked-by": return `Mark blocked by${suffix}`;
    case "go-project": return "Filter by project";
    case "go-views": return "Saved views";
  }
}

function QuickActionPopover({
  action,
  item,
  columns,
  projects,
  views,
  activeViewId,
  filter,
  csrf,
  trigger,
  onClose,
  onDone,
  onSelectFilterRepo,
  onSelectView,
  onRequestSaveView,
  onMoveColumn,
}: {
  action: RoadmapQuickActionKind;
  item: RoadmapQuickActionTarget | null;
  columns: readonly RoadmapColumnSummary[];
  projects: readonly RoadmapProjectOption[];
  views?: readonly RoadmapSavedViewRead[];
  activeViewId?: string | null;
  filter?: RoadmapFilterSpec;
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onDone: () => void;
  onSelectFilterRepo?: (repo: string | undefined) => void;
  onSelectView?: (view: RoadmapSavedViewRead | null) => void;
  onRequestSaveView?: () => void;
  onMoveColumn?: (columnId: string) => boolean;
}) {
  const [text, setText] = useState(() => {
    if (action === "assign") return item?.assignee ?? "";
    if (action === "rename") return item?.title ?? "";
    if (action === "due") return item?.dueAt ? item.dueAt.slice(0, 10) : "";
    return "";
  });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const patchItem = async (payload: Record<string, unknown>) => {
    if (!item) return;
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapMutatedRead>(
      "PATCH",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}`,
      csrf,
      { version: item.version, ...payload },
    );
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not update item.");
      return;
    }
    onDone();
  };

  const moveItem = async (columnId: string) => {
    if (!item) return;
    if (onMoveColumn && onMoveColumn(columnId)) {
      onClose();
      return;
    }
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/move`,
      csrf,
      { columnId, version: item.version },
    );
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not move item.");
      return;
    }
    onDone();
  };

  const mutateLabels = async (payload: { add?: string[]; remove?: string[] }) => {
    if (!item) return;
    setBusy(true);
    setProblem(null);
    const res = await overlayFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(item.id)}/labels`,
      csrf,
      payload,
    );
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not update labels.");
      return;
    }
    onDone();
  };

  const addDep = async () => {
    if (!item) return;
    const target = text.trim();
    if (!target) { setProblem("Enter a target item ID (for example rm-2)."); return; }
    setBusy(true);
    setProblem(null);
    // For "blocked by" (`m b`), the target item blocks `item.id`, so post on target with targetItemId = item.id.
    const urlItemId = action === "dep-blocked-by" ? target : item.id;
    const bodyTargetId = action === "dep-blocked-by" ? item.id : target;
    const kind = action === "dep-relates" ? "relates" : "blocks";
    const res = await overlayFetch<RoadmapMutatedRead>(
      "POST",
      `/engine/roadmap/items/${encodeURIComponent(urlItemId)}/deps`,
      csrf,
      { action: "add", kind, targetItemId: bodyTargetId },
    );
    setBusy(false);
    if (!res.ok || !res.data?.ok) {
      setProblem(res.error || "Could not add dependency.");
      return;
    }
    onDone();
  };

  const onFormKeyDown = (e: ReactKeyboardEvent, submitFn: () => void) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (!busy) submitFn();
    }
  };

  return (
    <KOverlay kind="popover" title={quickActionTitle(action, item?.id ?? null)} trigger={trigger} onClose={onClose}>
      <div className="rm-pop-body" data-roadmap-quick-action={action}>
        {problem && <KNotice>{problem}</KNotice>}

        {action === "status" && item && (
          <div className="rm-form-stack">
            {columns.map(col => (
              <KButton
                key={col.id}
                variant={col.id === item.columnId ? "outline" : "ghost"}
                sm
                label={col.name}
                disabled={busy}
                onClick={() => { void moveItem(col.id); }}
              />
            ))}
          </div>
        )}

        {action === "priority" && item && (
          <div className="rm-form-stack">
            {QUICK_PRIORITY_ITEMS.map(([p, label]) => (
              <KButton
                key={p}
                variant={item.priority === p ? "outline" : "ghost"}
                sm
                label={label}
                disabled={busy}
                onClick={() => { void patchItem({ priority: p }); }}
              />
            ))}
          </div>
        )}

        {action === "label-add" && item && (
          <form
            className="rm-form-stack"
            onSubmit={e => {
              e.preventDefault();
              const vals = text.split(",").map(s => s.trim()).filter(Boolean);
              if (vals.length === 0) { setProblem("Enter a label (for example area=web)."); return; }
              void mutateLabels({ add: vals });
            }}
            onKeyDown={e => onFormKeyDown(e, () => {
              const vals = text.split(",").map(s => s.trim()).filter(Boolean);
              if (vals.length > 0) void mutateLabels({ add: vals });
            })}
          >
            <KInput
              aria-label="Label to add"
              placeholder="area=web"
              value={text}
              onChange={e => setText(e.target.value)}
              autoFocus
            />
            <div className="rm-form-actions">
              <KButton variant="ghost" sm label="Cancel" onClick={onClose} />
              <KButton variant="primary" sm type="submit" label="Add label" busy={busy ? "Adding…" : false} disabled={busy} />
            </div>
          </form>
        )}

        {action === "label-remove" && item && (
          <div className="rm-form-stack">
            {item.labels.length > 0 ? (
              <div className="rm-chips">
                {item.labels.map(l => (
                  <KButton
                    key={`${l.k}=${l.v}`}
                    variant="outline"
                    sm
                    label={`Remove ${l.k}=${l.v}`}
                    disabled={busy}
                    onClick={() => { void mutateLabels({ remove: [`${l.k}=${l.v}`] }); }}
                  />
                ))}
              </div>
            ) : (
              <KNote>No labels on {item.id}.</KNote>
            )}
            <form
              className="rm-inline-form"
              onSubmit={e => {
                e.preventDefault();
                const raw = text.trim();
                if (!raw) return;
                void mutateLabels({ remove: [raw] });
              }}
            >
              <KInput
                aria-label="Label to remove"
                placeholder="key=value"
                value={text}
                onChange={e => setText(e.target.value)}
              />
              <KButton variant="outline" sm type="submit" label="Remove" disabled={busy || text.trim() === ""} />
            </form>
          </div>
        )}

        {action === "assign" && item && (
          <form
            className="rm-form-stack"
            onSubmit={e => { e.preventDefault(); void patchItem({ assignee: text.trim() || null }); }}
            onKeyDown={e => onFormKeyDown(e, () => { void patchItem({ assignee: text.trim() || null }); })}
          >
            <KInput
              aria-label="Assignee name"
              placeholder="username"
              value={text}
              onChange={e => setText(e.target.value)}
              autoFocus
            />
            <div className="rm-form-actions">
              {item.assignee && (
                <KButton variant="ghost" sm label="Unassign" disabled={busy} onClick={() => { void patchItem({ assignee: null }); }} />
              )}
              <KButton variant="primary" sm type="submit" label="Assign" busy={busy ? "Saving…" : false} disabled={busy} />
            </div>
          </form>
        )}

        {action === "rename" && item && (
          <form
            className="rm-form-stack"
            onSubmit={e => {
              e.preventDefault();
              const clean = text.trim();
              if (!clean) { setProblem("Enter a title."); return; }
              void patchItem({ title: clean });
            }}
            onKeyDown={e => onFormKeyDown(e, () => {
              const clean = text.trim();
              if (clean) void patchItem({ title: clean });
            })}
          >
            <KInput
              aria-label="New title"
              value={text}
              onChange={e => setText(e.target.value)}
              maxLength={200}
              autoFocus
            />
            <div className="rm-form-actions">
              <KButton variant="ghost" sm label="Cancel" onClick={onClose} />
              <KButton variant="primary" sm type="submit" label="Rename" busy={busy ? "Saving…" : false} disabled={busy} />
            </div>
          </form>
        )}

        {action === "due" && item && (
          <form
            className="rm-form-stack"
            onSubmit={e => {
              e.preventDefault();
              void patchItem({ dueAt: text ? `${text}T00:00:00.000Z` : null });
            }}
          >
            <KInput
              type="date"
              aria-label="Due date"
              value={text}
              onChange={e => setText(e.target.value)}
              autoFocus
            />
            <div className="rm-form-actions">
              {item.dueAt && (
                <KButton variant="ghost" sm label="Clear date" disabled={busy} onClick={() => { void patchItem({ dueAt: null }); }} />
              )}
              <KButton variant="primary" sm type="submit" label="Set date" busy={busy ? "Saving…" : false} disabled={busy} />
            </div>
          </form>
        )}

        {action === "project" && item && (
          <div className="rm-form-stack">
            <KButton
              variant={item.repo === null ? "outline" : "ghost"}
              sm
              label="No project"
              disabled={busy}
              onClick={() => { void patchItem({ repo: null }); }}
            />
            {projects.map(p => (
              <KButton
                key={p.path}
                variant={item.repo === p.path ? "outline" : "ghost"}
                sm
                label={p.name}
                disabled={busy}
                onClick={() => { void patchItem({ repo: p.path }); }}
              />
            ))}
          </div>
        )}

        {(action === "dep-relates" || action === "dep-blocks" || action === "dep-blocked-by") && item && (
          <form
            className="rm-form-stack"
            onSubmit={e => { e.preventDefault(); void addDep(); }}
            onKeyDown={e => onFormKeyDown(e, () => { void addDep(); })}
          >
            <KInput
              aria-label="Target item ID"
              placeholder="rm-2"
              value={text}
              onChange={e => setText(e.target.value)}
              autoFocus
            />
            <div className="rm-form-actions">
              <KButton variant="ghost" sm label="Cancel" onClick={onClose} />
              <KButton variant="primary" sm type="submit" label="Link" busy={busy ? "Linking…" : false} disabled={busy} />
            </div>
          </form>
        )}

        {action === "go-project" && (
          <div className="rm-form-stack">
            <KButton
              variant={!filter?.repo ? "outline" : "ghost"}
              sm
              label="All projects"
              onClick={() => { onSelectFilterRepo?.(undefined); onClose(); }}
            />
            {projects.map(p => (
              <KButton
                key={p.path}
                variant={filter?.repo === p.path ? "outline" : "ghost"}
                sm
                label={p.name}
                onClick={() => { onSelectFilterRepo?.(p.path); onClose(); }}
              />
            ))}
          </div>
        )}

        {action === "go-views" && (
          <div className="rm-form-stack">
            <KButton
              variant={!activeViewId ? "outline" : "ghost"}
              sm
              label="All items"
              onClick={() => { onSelectView?.(null); onClose(); }}
            />
            {(views ?? []).map(v => (
              <KButton
                key={v.id}
                variant={activeViewId === v.id ? "outline" : "ghost"}
                sm
                label={v.name}
                onClick={() => { onSelectView?.(v); onClose(); }}
              />
            ))}
            {onRequestSaveView && (
              <KButton
                variant="outline"
                sm
                label="Save current view…"
                onClick={onRequestSaveView}
              />
            )}
          </div>
        )}
      </div>
    </KOverlay>
  );
}

// ---- Lazy Host Entry Point ------------------------------------------------------------------------------------------

export default function RoadmapOverlayHost(props: RoadmapOverlayHostProps) {
  const { overlay } = props;
  if (overlay.kind === "promote") {
    return (
      <PromoteItemSheet
        itemId={overlay.itemId}
        csrf={props.csrf}
        trigger={overlay.trigger}
        onClose={props.onClose}
      />
    );
  }
  if (overlay.kind === "quick-action" && "columns" in props) {
    return (
      <QuickActionPopover
        action={overlay.action}
        item={overlay.item}
        columns={props.columns}
        projects={props.projects}
        csrf={props.csrf}
        trigger={overlay.trigger}
        onClose={props.onClose}
        onDone={() => { props.onClose(); props.onMutated(); }}
      />
    );
  }
  if (!("board" in props)) return null;
  switch (overlay.kind) {
    case "quick-action":
      return (
        <QuickActionPopover
          action={overlay.action}
          item={overlay.item}
          columns={props.board.columns}
          projects={props.board.projects}
          {...(props.views ? { views: props.views } : {})}
          {...(props.activeViewId !== undefined ? { activeViewId: props.activeViewId } : {})}
          filter={props.filter}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onDone={() => { props.onClose(); props.onBoardChanged(); }}
          onSelectFilterRepo={repo => {
            const next = { ...props.filter };
            if (repo) next.repo = repo;
            else delete next.repo;
            props.onFilterChange(next);
          }}
          {...(props.onSelectView ? { onSelectView: props.onSelectView } : {})}
          {...(props.onRequestSaveView ? { onRequestSaveView: props.onRequestSaveView } : {})}
          {...(overlay.item && props.onMoved ? {
            onMoveColumn: toColumnId => {
              const found = (props.board.groups ?? props.board.columns).flatMap(g => g.items).find(c => c.id === overlay.item!.id);
              if (!found) return false;
              if (found.columnId !== toColumnId) props.onMoved!(found, toColumnId);
              return true;
            },
          } : {})}
        />
      );
    case "create":
      return (
        <CreateItemSheet
          board={props.board}
          schemas={props.schemas}
          defaultColumnId={overlay.columnId}
          defaultRepo={props.defaultRepo}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onCreated={props.onCreated}
        />
      );
    case "display":
      return (
        <DisplayOptionsPopover
          board={props.board}
          display={props.display}
          defaultDisplay={props.defaultDisplay}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onChange={props.onDisplayChange}
          onDefaultSaved={() => props.onViewsChanged()}
        />
      );
    case "filter":
      return (
        <FilterMenuPopover
          board={props.board}
          schemas={props.schemas}
          filter={props.filter}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onChange={props.onFilterChange}
        />
      );
    case "save-view":
      return (
        <SaveViewSheet
          board={props.board}
          display={props.display}
          filter={props.filter}
          {...(overlay.initialName !== undefined ? { initialName: overlay.initialName } : {})}
          {...(overlay.initialShared !== undefined ? { initialShared: overlay.initialShared } : {})}
          {...(overlay.editingViewId !== undefined ? { editingViewId: overlay.editingViewId } : {})}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onSaved={id => { props.onClose(); props.onViewsChanged(id); }}
        />
      );
    case "import":
      return (
        <ImportMarkdownSheet
          board={props.board}
          schemas={props.schemas}
          defaultRepo={props.defaultRepo}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onImported={() => { props.onClose(); props.onBoardChanged(); }}
        />
      );
    case "board-settings":
      return (
        <BoardManageSheet
          board={props.board}
          csrf={props.csrf}
          trigger={overlay.trigger}
          onClose={props.onClose}
          onChanged={nextBoardId => { props.onClose(); props.onBoardChanged(nextBoardId); }}
        />
      );
  }
}
