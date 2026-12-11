/**
 * Move to Roadmap dialog (v220, loaded on demand from Work multi-select and Task More menu).
 * Lets an approver move one or more non-running tasks to either a new Roadmap Inbox item or
 * an existing Roadmap item searched by title, bound to the server's preview digest.
 */
import { useEffect, useRef, useState } from "react";
import { KButton, KField, KInput, KNote, KNotice, KOverlay, KRadios, KSeg } from "../ui/kit/index.js";
import { keyed } from "../mutation-key.js";

export type MoveTaskRef = { id: string; title: string };

type PreviewItem = { taskId: string; rootId: string; title: string; versionsCount: number };
type SkippedItem = { taskId: string; reason: string; message: string };
type PreviewData = {
  digest: string;
  target: { kind: "new"; boardId: string } | { kind: "existing"; itemId: string; itemTitle: string };
  reason: string;
  eligible: PreviewItem[];
  skipped: SkippedItem[];
};
type RoadmapHit = { id: string; title: string; columnName: string; projectName: string | null };

export function MoveToRoadmapDialog({
  tasks,
  csrf,
  trigger,
  onClose,
  onMoved,
}: {
  tasks: readonly MoveTaskRef[];
  csrf: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onMoved: (result: { moved: { rootId: string; itemId: string; title: string }[]; itemId: string; itemHref: string }) => void;
}) {
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<RoadmapHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string>("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taskIdsKey = tasks.map(t => t.id).join("\0");
  const previewSeq = useRef(0);

  useEffect(() => {
    if (mode !== "existing") return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      const qs = new URLSearchParams({ perColumnLimit: "12" });
      if (search.trim() !== "") qs.set("q", search.trim());
      void fetch(`/engine/roadmap?${qs.toString()}`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: controller.signal,
      })
        .then(async res => {
          if (!res.ok) return [];
          const data = await res.json() as { columns?: { name: string; items: { id: string; title: string; projectName: string | null }[] }[] };
          const found: RoadmapHit[] = [];
          for (const col of data.columns ?? []) {
            for (const item of col.items ?? []) {
              found.push({ id: item.id, title: item.title, columnName: col.name, projectName: item.projectName });
            }
          }
          return found.slice(0, 20);
        })
        .then(found => {
          setHits(found);
          setSelectedItemId(prev => (prev !== "" && found.some(one => one.id === prev) ? prev : found[0]?.id ?? ""));
        })
        .catch(() => {})
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [mode, search]);

  useEffect(() => {
    const ids = taskIdsKey === "" ? [] : taskIdsKey.split("\0");
    if (ids.length === 0) return;
    if (mode === "existing" && selectedItemId === "") { setPreview(null); return; }
    const seq = ++previewSeq.current;
    const controller = new AbortController();
    const run = () => {
      setPreviewLoading(true);
      setError(null);
      void fetch("/work/move-to-roadmap/preview", {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
        body: JSON.stringify({ taskIds: ids, itemId: mode === "existing" ? selectedItemId : null, reason }),
        signal: controller.signal,
      })
        .then(async res => {
          const data = await res.json().catch(() => null) as { ok?: boolean; preview?: PreviewData; message?: string } | null;
          if (seq !== previewSeq.current) return;
          if (!res.ok || !data?.ok || !data.preview) {
            setPreview(null);
            setError(data?.message ?? "Could not preview this move.");
            return;
          }
          setPreview(data.preview);
        })
        .catch(() => {
          if (seq === previewSeq.current && !controller.signal.aborted) setError("Could not reach Toolroll to preview.");
        })
        .finally(() => { if (seq === previewSeq.current) setPreviewLoading(false); });
    };
    const delay = reason === "" ? 0 : 150;
    const timer = delay === 0 ? null : window.setTimeout(run, delay);
    if (delay === 0) run();
    return () => { if (timer !== null) window.clearTimeout(timer); controller.abort(); };
  }, [taskIdsKey, mode, selectedItemId, reason, csrf]);

  const submit = async () => {
    if (submitting || !preview || preview.eligible.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const ids = tasks.map(t => t.id);
      const res = await fetch("/work/move-to-roadmap", {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
        body: JSON.stringify({
          taskIds: ids,
          itemId: mode === "existing" ? selectedItemId : null,
          reason,
          digest: preview.digest,
        }),
      });
      const data = await res.json().catch(() => null) as {
        ok?: boolean;
        message?: string;
        preview?: PreviewData;
        moved?: { rootId: string; itemId: string; title: string }[];
        itemId?: string;
        itemHref?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        if (data?.preview) setPreview(data.preview);
        setError(data?.message ?? "Could not move to Roadmap. Nothing changed.");
        return;
      }
      const moved = data.moved ?? [];
      const firstId = data.itemId ?? moved[0]?.itemId ?? "";
      onMoved({ moved, itemId: firstId, itemHref: data.itemHref ?? `/roadmap/${encodeURIComponent(firstId)}` });
    } catch {
      setError("Could not reach Toolroll. Nothing changed; try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const count = tasks.length;
  const subtitle = count === 1
    ? `${tasks[0]!.title} — leaves Work and Needs you; history stays intact.`
    : `${count} tasks — leave Work and Needs you; history stays intact.`;
  const canConfirm = !submitting && !previewLoading && preview !== null && preview.eligible.length > 0 && (mode === "new" || selectedItemId !== "");

  return (
    <KOverlay kind="sheet" title="Move to Roadmap" sub={subtitle} trigger={trigger} onClose={onClose}>
      <div className="so-move-dialog" data-move-to-roadmap-dialog="">
        <KField label="Destination">
          {() => (
            <KSeg
              label="Destination"
              current={mode}
              onChange={key => { setMode(key as "new" | "existing"); setError(null); }}
              items={[
                { key: "new", label: count === 1 ? "New Inbox item" : "New Inbox items" },
                { key: "existing", label: "Link to existing item" },
              ]}
            />
          )}
        </KField>

        {mode === "existing" && (
          <KField label="Roadmap item">
            {({ id }) => (
              <>
                <KInput
                  id={id}
                  type="search"
                  placeholder="Search Roadmap items by title…"
                  aria-label="Search Roadmap items"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
                {searching ? (
                  <KNote>Searching…</KNote>
                ) : hits.length === 0 ? (
                  <KNote>{search.trim() === "" ? "No open Roadmap items yet." : "No matching Roadmap items."}</KNote>
                ) : (
                  <KRadios
                    name="roadmap-target"
                    legend="Choose a Roadmap item"
                    current={selectedItemId}
                    onChange={setSelectedItemId}
                    items={hits.map(hit => ({
                      value: hit.id,
                      label: `${hit.id} · ${hit.title}`,
                      text: [hit.columnName, hit.projectName].filter(Boolean).join(" · "),
                    }))}
                  />
                )}
              </>
            )}
          </KField>
        )}

        <KField label="Note (optional)">
          {({ id }) => (
            <KInput
              id={id}
              placeholder="Why this is moving to the Roadmap"
              aria-label="Move note"
              maxLength={240}
              value={reason}
              onChange={event => setReason(event.target.value)}
            />
          )}
        </KField>

        {preview && preview.skipped.length > 0 && (
          <KNotice>
            {preview.skipped.map(one => one.message).join(" ")}
          </KNotice>
        )}

        {error && <KNotice>{error}</KNotice>}

        <div className="k-acts">
          <KButton
            variant="primary"
            label={mode === "existing" && selectedItemId !== "" ? `Move to ${selectedItemId}` : "Move to Roadmap"}
            busy={submitting ? "Moving…" : false}
            disabled={!canConfirm}
            onClick={() => { void submit(); }}
            data-confirm-move-to-roadmap=""
          />
          <KButton variant="ghost" label="Cancel" onClick={onClose} />
        </div>
      </div>
    </KOverlay>
  );
}
