import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { infer as Infer } from "zod";
import type { directChatStepsSchema } from "../../contracts/engine-api.js";
import { FormToken } from "../ui/index.js";
import { KButton, KIcon, KLinkButton, useKMenu } from "../ui/kit/index.js";
import { changeChat, readChat, type Guardrails } from "./turbo-api.js";
import { alwaysAsks, displayName, projectCode } from "./turbo-words.js";

type Page = Infer<typeof directChatStepsSchema>;
type Step = Page["steps"][number];

/** The header's Usage disclosure, shared with Turbo. A dismissed activity list reloads on next open. */
export function HeaderPopover({ label, summary, children, turbo, paused }: {
  label: string; summary: ReactNode; children: ReactNode; turbo?: boolean; paused?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const el = ref.current!;
    function outside(event: Event) {
      if (el.open && event.target instanceof Node && !el.contains(event.target)) el.open = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !el.open) return;
      event.preventDefault();
      el.open = false;
      el.querySelector("summary")?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return <details ref={ref} className={turbo ? "dc-usage dc-turbo" : "dc-usage"} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className={turbo ? "dc-turbo-line" : "k-btn k-btn-ghost k-btn-sm dc-usage-btn"}
      aria-label={label} data-paused={paused || undefined}>{summary}</summary>
    {(!turbo || open) && <div className="dc-usage-pop" role="region" aria-label={label + " details"}>{children}</div>}
  </details>;
}

function outcome(step: Step) {
  switch (step.outcome) {
    case "allowed": return step.by ? "Allowed by " + displayName(step.by) : "Allowed";
    case "denied": return "Not allowed";
    case "expired": return "Expired";
    case "withdrawn": return "Withdrawn";
    case "pending": return "Needs you";
    default: return step.scopeLabel ?? "Automatic";
  }
}

const day = (step: Step) => new Date(step.at).toLocaleDateString(undefined, { dateStyle: "medium" });

function Activity({ thread }: { thread: string }) {
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [cursor, setCursor] = useState({ before: "" });
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    readChat<Page>(`/${thread}/steps${cursor.before}`, controller.signal).then(next => {
      if (!Array.isArray(next.steps)) throw Error();
      if (!controller.signal.aborted) setPage(prev => ({ ...next, steps: [...(prev?.steps ?? []), ...next.steps] }));
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [thread, cursor]);

  const steps = page?.steps ?? [];
  const grouped = new Set(steps.map(day)).size > 1;
  return <div className="dc-activity" aria-label="Activity" role="region" aria-busy={loading}>
    {steps.map((step, i) => {
      const date = new Date(step.at);
      const words = Array.from(step.summary);
      const end = Math.min(12, Math.floor(words.length / 2));
      return <div key={step.id}>
        {grouped && (!i || day(steps[i - 1]!) !== day(step)) && <h4>{day(step)}</h4>}
        <div className="dc-activity-step" title={step.summary}>
          <span>{words.slice(0, words.length - end).join("")}</span><span>{words.slice(words.length - end).join("")}</span>
        </div>
        <div className="dc-turbo-note">{outcome(step)} · <time dateTime={step.at}>
          {date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
        </time></div>
      </div>;
    })}
    {loading ? <span role="status">Loading…</span> : failed ? <div role="alert">
      Couldn’t load activity. <KButton sm label="Try again" onClick={() => setCursor({ ...cursor })} />
    </div> : !steps.length ? "Nothing yet." : page?.next != null &&
      <KButton sm label="Show more" onClick={() => setCursor({ before: "?before=" + page.next })} />}
  </div>;
}

export function useTurboControl(thread: string, rails: Guardrails | null | undefined, refresh: () => void) {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const menu = useKMenu();
  const action = !rails?.governed ? null : rails.canPause ? "pause" : rails.canResume ? "resume" : null;
  const label = action === "resume" ? "Resume" : "Pause";
  useEffect(() => setProblem(""), [thread, action]);
  async function run() {
    if (busy || !action) return;
    setBusy(true);
    setProblem("");
    const result = await changeChat(thread, csrf, { action });
    setBusy(false);
    if (result) setProblem(result.message);
    if (!result || result.conflict) refresh();
  }
  const button = rails?.governed && <KButton label={label} disabled={!action || busy} busy={busy && "Saving…"} onClick={() => void run()} />;
  const more = action && <KButton variant="ghost" sm iconOnly="more" label="More" aria-haspopup="dialog" disabled={busy}
    onClick={e => menu(e.currentTarget, "More", [{ label: label + " Turbo mode", act: () => void run() }])} />;
  return { button, more, problem };
}

type DetailsProps = { rails: Guardrails; thread: string; button: ReactNode };

function Details({ rails, thread, button }: DetailsProps) {
  const [expanded, setExpanded] = useState(false);
  const paused = rails.state === "paused";
  return <>
    {rails.note && <p className="dc-turbo-note">{rails.note}</p>}
    {rails.canResume && <strong>Every step asks until you resume.</strong>}
    {(rails.canPause || rails.canResume) && <div>
      <h4>{paused ? "Runs on its own when resumed" : "Runs on its own"}</h4>
      {rails.scopes.length ? rails.scopes.map(s => <div key={s.id}>{s.label}</div>) : "No routine steps selected."}
      {rails.scopes.some(s => s.id === "checks") && <p className="dc-turbo-note">{projectCode}</p>}
    </div>}
    <div>
      <h4>Always asks</h4>
      <p className="dc-turbo-note">{alwaysAsks}</p>
    </div>
    <button type="button" className="dc-activity-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      Activity <span className="tabular-nums">{rails.autoCount < 1000 ? rails.autoCount : "1,000+"} automatic</span><KIcon name="chevron" small />
    </button>
    {expanded && <Activity key={JSON.stringify([thread, rails.autoCount, rails.pending.map(p => p.id)])} thread={thread} />}
    <div className="dc-turbo-actions">
      {button}
      <KLinkButton href="/settings/projects" variant="ghost" label="Project settings" />
    </div>
  </>;
}

export function TurboHeader(props: DetailsProps) {
  const { rails } = props;
  return <HeaderPopover turbo paused={rails.state === "paused"} label={rails.line} summary={<>{rails.line}<KIcon name="chevron" small /></>}>
    {rails.governed ? <Details {...props} /> : rails.note ?? "Turbo mode covers Claude chats only for now."}
  </HeaderPopover>;
}
