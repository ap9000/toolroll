/**
 * The steering composer's shared parts (docs/plans/agents-cockpit.md §4), for every live view of a running attempt —
 * the Agents board, a task page, a flow card's task: one plain sentence for what the attempt takes, Pause / Resume and
 * Stop for the exact run each names, and a note box with its draft kept per attempt in this tab (a refused send loses
 * nothing; only that draft's own successful send — the page coming back with its key — clears it).
 */
import type { BrowserAgentControls } from "../../browser-workspace.js";
import { Button } from "../ui/index.js";
import { PostForm } from "../ui/index.js";
import { KButton, KComposer } from "../ui/kit/index.js";
import { useBrowserState } from "../render-env.js";

export type SteerDraft = { text: string; key: string; submitted: boolean };
const draftStore = (run: number) => `toolroll:steer-draft:${run}`;
export function freshDraft(): SteerDraft {
  const key = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return { text: "", key, submitted: false };
}
/** This run's saved draft, unless the page says that very draft was just sent. */
export function loadDraft(run: number): SteerDraft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftStore(run)) ?? "null") as Partial<SteerDraft> | null;
    if (saved === null || typeof saved.text !== "string" || typeof saved.key !== "string") return freshDraft();
    if (new URLSearchParams(location.search).get("sent") === saved.key) { sessionStorage.removeItem(draftStore(run)); return freshDraft(); }
    return { text: saved.text, key: saved.key, submitted: saved.submitted === true };
  } catch { return freshDraft(); }
}
export function saveDraft(run: number, draft: SteerDraft): void {
  try { if (draft.text === "" && !draft.submitted) sessionStorage.removeItem(draftStore(run)); else sessionStorage.setItem(draftStore(run), JSON.stringify(draft)); } catch { /* a convenience only */ }
}


/** Where a form goes back to: the Agents board, the task page, or a flow card ("flow:<flow>:<card>"). */
export type SteerBack = "agents" | "task" | `flow:${number}:${number}`;

/** What the attempt takes, said plainly, with Pause / Resume and Stop for the exact run each names. */
export function SteerControls({ controls, back }: { controls: BrowserAgentControls; back: SteerBack }) {
  const pause = controls.pause;
  return <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 phone:px-4" data-agent-controls={controls.send ?? "none"}>
    <p className="min-w-0 flex-1 text-caption text-muted-foreground" data-agent-capability>{controls.words}</p>
    {pause !== null && (pause.state === "paused"
      ? <PostForm action={pause.action} data-agent-resume>
          <input type="hidden" name="run" value={String(pause.run)} /><input type="hidden" name="request" value={pause.requests[2]} />
          <input type="hidden" name="mode" value="resume" /><input type="hidden" name="return" value={back} />
          <Button type="submit" variant="secondary" size="sm" className="h-9 phone:h-11">Resume</Button>
        </PostForm>
      : <PostForm action={pause.action} data-agent-pause>
          <input type="hidden" name="run" value={String(pause.run)} /><input type="hidden" name="request" value={pause.requests[0]} />
          <input type="hidden" name="return" value={back} />
          <Button type="submit" variant="secondary" size="sm" className="h-9 phone:h-11" disabled={pause.state === "pausing"}>{pause.state === "pausing" ? "Pausing…" : "Pause"}</Button>
        </PostForm>)}
    {controls.stop !== null && <PostForm action={controls.stop.action} data-agent-stop={controls.stop.run}>
      <input type="hidden" name="run" value={String(controls.stop.run)} /><input type="hidden" name="return" value={back} />
      <Button type="submit" variant="secondary" size="sm" className="h-9 phone:h-11">{controls.stop.label}</Button>
    </PostForm>}
  </div>;
}

/** The note box for a running attempt that takes notes (the task page's work panel, a flow card's task): the kit's
 * message box, its label naming who gets the note; Send, and Pause and send when it takes live input and is not paused;
 * the draft kept per attempt. The box can only send a note: it approves nothing. */
export function SteerNote({ steer, controls, back, label = "A note for the agent", note }: { steer: { action: string; run: number }; controls: BrowserAgentControls; back: SteerBack;
  /** Names the receiver ("Message Claude Sonnet"). */
  label?: string;
  /** One line under the box: how the note travels. */
  note?: string }) {
  // The server has no tab to read: its box (and the hydrating render's) is empty, with no key; the saved draft and a fresh
  // key arrive once the page has hydrated (render-env.ts).
  const [draft, setDraft] = useBrowserState<SteerDraft>(unsavedDraft, () => loadDraft(steer.run));
  const setText = (value: string) => setDraft(previous => {
    const next = previous.submitted ? { ...freshDraft(), text: value } : { ...previous, text: value };
    saveDraft(steer.run, next);
    return next;
  });
  const pauseAndSend = controls.pause !== null && controls.pause.state === null ? controls.pause : null;
  const empty = draft.text.trim() === "";
  return <PostForm action={steer.action} data-steer-note={steer.run}
    onSubmit={event => { if (empty) { event.preventDefault(); return; } setDraft(previous => { const sent = { ...previous, submitted: true }; saveDraft(steer.run, sent); return sent; }); }}>
    <input type="hidden" name="return" value={back} /><input type="hidden" name="run" value={String(steer.run)} /><input type="hidden" name="key" value={draft.key} />
    {/* Pause and send's request is this draft's own: an edited draft is a new request, never a repeat of the last. */}
    {pauseAndSend !== null && <input type="hidden" name="request" value={`steer-${draft.key}`} />}
    <KComposer id={`steer-note-${steer.run}`} label={label} placeholder={label} name="note" maxLength={4000} submit value={draft.text} onChange={setText} onSend={() => {}}
      sendLabel="Send" note={note}
      before={pauseAndSend !== null ? <KButton sm type="submit" formAction={pauseAndSend.action} label="Pause and send" disabled={empty} data-steer-pause-send="" /> : undefined} />
  </PostForm>;
}

/** A note this tab wrote for one of these attempts, which ended before it went: shown with Send to the next attempt
 * (filed for the task's next attempt, named by the attempt it was written for) or Discard. Nothing when there is none. */
export function UnsentNote({ runs, action, back }: { runs: readonly number[]; action: string; back: SteerBack }) {
  const [found, setFound] = useBrowserState<{ run: number; draft: SteerDraft } | null>(nothingUnsent, () => {
    for (const run of runs) { const draft = loadDraft(run); if (draft.text.trim() !== "") return { run, draft }; }
    return null;
  });
  if (found === null) return null;
  const discard = () => { saveDraft(found.run, { ...freshDraft(), text: "" }); setFound(null); };
  return <PostForm action={action} className="flex flex-col gap-2 border-t border-border pt-3" data-steer-unsent={found.run}>
    <p className="text-caption font-medium text-muted-foreground">Your note wasn't sent: its attempt ended first.</p>
    <p className="rounded-md border border-border bg-muted px-3 py-2 text-body whitespace-pre-wrap break-words" data-steer-unsent-text>{found.draft.text}</p>
    <input type="hidden" name="note" value={found.draft.text} /><input type="hidden" name="after" value={String(found.run)} />
    <input type="hidden" name="key" value={found.draft.key} /><input type="hidden" name="return" value={back} />
    <div className="flex flex-wrap gap-2">
      <Button type="submit" className="h-11 w-auto">Send to the next attempt</Button>
      <Button type="button" variant="ghost" className="h-11 w-auto" onClick={discard}>Discard</Button>
    </div>
  </PostForm>;
}

/** What a server or hydrating render shows before this tab's own drafts are read: an empty box, no unsent note. */
function unsavedDraft(): SteerDraft { return { text: "", key: "", submitted: false }; }
function nothingUnsent(): null { return null; }
