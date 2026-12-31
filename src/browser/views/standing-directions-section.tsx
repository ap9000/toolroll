import React, { useCallback, useContext, useEffect, useState } from "react";
import { keyed } from "../mutation-key.js";
import { FormToken } from "../ui/post-form.js";
import { KActs, KButton, KNote } from "../ui/kit/index.js";
import { KSettingsRecord, KSettingsSection, SettingsAnswer } from "./settings-form.js";

export type BrowserStandingDirection = {
  id: string;
  scope: string;
  text: string;
  enabled: boolean;
  source: "user" | "lead";
  /** Missing on one saved before Toolroll kept who added it. */
  by?: "person" | "lead" | "program";
  /** Stands for what this shows; sent back with a change, so the change is about these words. */
  digest?: string;
  createdAt: string;
  updatedAt: string;
};

const MAX_CHARS = 500;

/**
 * Standing directions Settings section (never the warning colour).
 * Users can view, add, toggle, and delete global or project-scoped plain-English rules
 * backed by GET/POST /api/directions and PATCH/DELETE /api/directions/:id.
 */
export function StandingDirectionsSection({
  projects = [],
  initialDirections,
}: {
  projects?: readonly string[];
  initialDirections?: readonly BrowserStandingDirection[];
}): React.ReactElement {
  const csrf = useContext(FormToken);
  const [directions, setDirections] = useState<BrowserStandingDirection[]>(() =>
    initialDirections ? [...initialDirections] : [],
  );
  const [loading, setLoading] = useState<boolean>(initialDirections === undefined);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [scopeChoices, setScopeChoices] = useState(() => [...new Set(["global", ...projects])]);
  const [scope, setScope] = useState<string>("global");
  const [text, setText] = useState<string>("");
  const [editing, setEditing] = useState<{ id: string; text: string; saw: string | undefined } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/directions?options=1", {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        setError("Could not load standing directions.");
        return;
      }
      const data = (await response.json()) as { directions?: BrowserStandingDirection[]; scopes?: string[] };
      if (data.scopes) {
        setScopeChoices(data.scopes);
        setScope(data.scopes[0] ?? "");
      }
      setDirections(Array.isArray(data.directions) ? data.directions : []);
      setError(null);
    } catch {
      setError("Could not load standing directions.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialDirections === undefined && typeof window !== "undefined") {
      void load();
    }
  }, [initialDirections, load]);

  const handleAdd = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!scope || loading || trimmed === "" || trimmed.length > MAX_CHARS) return;
    setSubmitting(true);
    setError(null);
    setStatusNote(null);
    try {
      const response = await fetch("/api/directions", {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({
          "content-type": "application/json",
          accept: "application/json",
          ...(csrf ? { "x-csrf-token": csrf } : {}),
        }),
        body: JSON.stringify({ scope, text: trimmed, ...(csrf ? { csrf } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        direction?: BrowserStandingDirection;
        error?: string;
      };
      if (!response.ok || !data.direction) {
        setError(data.error ?? "Could not save standing direction.");
        return;
      }
      setDirections(prev => [...prev, data.direction!]);
      setText("");
      setStatusNote("Standing direction saved.");
    } catch {
      setError("Could not save standing direction.");
    } finally {
      setSubmitting(false);
    }
  };

  const change = async (dir: BrowserStandingDirection, fields: { enabled?: boolean; keep?: true; text?: string }, saw = dir.digest): Promise<void> => {
    setBusyId(dir.id);
    setError(null);
    setStatusNote(null);
    try {
      const response = await fetch(`/api/directions/${encodeURIComponent(dir.id)}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: keyed({
          "content-type": "application/json",
          accept: "application/json",
          ...(csrf ? { "x-csrf-token": csrf } : {}),
        }),
        body: JSON.stringify({ ...fields, ...(saw === undefined ? {} : { saw }), ...(csrf ? { csrf } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        direction?: BrowserStandingDirection;
        error?: string;
      };
      if (!response.ok || !data.direction) {
        setError(data.error ?? "Could not update standing direction.");
        // It changed since it was shown: show it as it is now, and keep what is being typed.
        if (response.status === 409 && data.direction) {
          setDirections(prev => prev.map(one => (one.id === dir.id ? data.direction! : one)));
          setEditing(open => open?.id === dir.id ? { ...open, saw: data.direction!.digest } : open);
        }
        return;
      }
      setDirections(prev => prev.map(one => (one.id === dir.id ? data.direction! : one)));
      if (fields.text !== undefined) setEditing(null);
    } catch {
      setError("Could not update standing direction.");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (dir: BrowserStandingDirection): Promise<void> => {
    setBusyId(dir.id);
    setError(null);
    setStatusNote(null);
    try {
      const response = await fetch(`/api/directions/${encodeURIComponent(dir.id)}`, {
        method: "DELETE",
        credentials: "same-origin",
        headers: keyed({
          "content-type": "application/json",
          accept: "application/json",
          ...(csrf ? { "x-csrf-token": csrf } : {}),
        }),
        body: JSON.stringify(csrf ? { csrf } : {}),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "Could not delete standing direction.");
        return;
      }
      setDirections(prev => prev.filter(one => one.id !== dir.id));
    } catch {
      setError("Could not delete standing direction.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <KSettingsSection
      id="standing-directions"
      title="Standing directions"
      lead="These rules apply to Lead chat and every plan, build and review."
    >
      <SettingsAnswer said={statusNote} problem={error} />

      <form onSubmit={e => { void handleAdd(e); }} className="k-form" data-standing-directions-form="">
        <div className="k-row">
          <label className="k-label" htmlFor="standing-direction-scope">
            Applies to
          </label>
          <select
            id="standing-direction-scope"
            className="k-select"
            value={scope}
            onChange={e => setScope(e.target.value)}
            disabled={submitting}
          >
            {scopeChoices.length === 0 && <option value="">No projects available</option>}
            {scopeChoices.map(choice => (
              <option key={choice} value={choice}>
                {choice === "global" ? "All projects" : choice}
              </option>
            ))}
          </select>
        </div>

        <div className="k-row">
          <label className="k-label" htmlFor="standing-direction-text">
            Rule ({text.trim().length}/{MAX_CHARS})
          </label>
          <textarea
            id="standing-direction-text"
            className="k-textarea"
            rows={2}
            maxLength={MAX_CHARS}
            placeholder="For example, run the tests before committing."
            value={text}
            onChange={e => setText(e.target.value)}
            disabled={submitting}
          />
        </div>

        <KActs>
          <KButton
            variant="primary"
            type="submit"
            label={submitting ? "Saving…" : "Add direction"}
            disabled={submitting || loading || !scope || text.trim() === ""}
          />
        </KActs>
      </form>

      {loading ? (
        <KNote>Loading standing directions…</KNote>
      ) : directions.length === 0 ? (
        <KNote>No standing directions yet. Add one above, or tell Lead “Always remember: …” in chat.</KNote>
      ) : (
        <div className="k-srecs" data-standing-directions-list="">
          {directions.map(dir => {
            const busy = busyId === dir.id;
            return (
              <KSettingsRecord
                key={dir.id}
                data-direction-id={dir.id}
                title={
                  <>
                    <span>{dir.text}</span>
                    <span>{dir.enabled ? "On" : "Off"} · {dir.scope === "global" ? "All projects" : dir.scope}</span>
                  </>
                }
                sub={editing?.id === dir.id || dir.enabled && dir.by === undefined ? (
                  <div data-standing-direction-unknown="">
                    {editing?.id === dir.id ? (
                      <textarea className="k-textarea" rows={2} maxLength={MAX_CHARS} aria-label="Direction" value={editing.text} disabled={busy}
                        onChange={e => setEditing({ ...editing, text: e.target.value })} />
                    ) : "Saved before Toolroll kept who added it. Check that it\u2019s yours."}
                    <KActs>
                      {editing?.id === dir.id ? <>
                        <KButton sm type="button" label="Save" disabled={busy || editing.text.trim() === ""} onClick={() => { void change(dir, { text: editing.text, keep: true }, editing.saw); }} />
                        <KButton sm variant="ghost" type="button" label="Cancel" disabled={busy} onClick={() => setEditing(null)} />
                      </> : <>
                        <KButton sm type="button" label="Keep" disabled={busy} onClick={() => { void change(dir, { keep: true }); }} />
                        <KButton sm variant="ghost" type="button" label="Edit" disabled={busy} onClick={() => setEditing({ id: dir.id, text: dir.text, saw: dir.digest })} />
                      </>}
                    </KActs>
                  </div>
                ) : dir.by === undefined ? "Saved before Toolroll kept who added it" : dir.by === "program" ? "Saved by a program" : dir.source === "lead" ? "Saved by Lead" : "Saved by you"}
                action={
                  <KActs>
                    <KButton
                      sm
                      variant="ghost"
                      type="button"
                      label={dir.enabled ? "Turn off" : "Turn on"}
                      disabled={busy}
                      onClick={() => { void change(dir, { enabled: !dir.enabled }); }}
                    />
                    <KButton
                      sm
                      variant="danger"
                      type="button"
                      label="Delete"
                      disabled={busy}
                      onClick={() => { void handleDelete(dir); }}
                    />
                  </KActs>
                }
              />
            );
          })}
        </div>
      )}
    </KSettingsSection>
  );
}
