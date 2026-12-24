import { Fragment, useContext, useLayoutEffect, useRef, useState } from "react";
import { FormToken } from "../ui/index.js";
import { KButton } from "../ui/kit/index.js";
import type { changeChat, RequestStep } from "./turbo-api.js";

// Render the entire input as inert text, including optional arguments and nested tool inputs.
function readable(value: unknown, indent = ""): string {
  if (value === "") return "(empty text)";
  if (value === null || typeof value !== "object") return String(value);
  const entries = Object.entries(value);
  if (!entries.length) return Array.isArray(value) ? "(empty list)" : "(no fields)";
  return entries.map(([key, item]) => {
    const label = Array.isArray(value) ? String(Number(key) + 1) : key;
    const nested = item !== null && typeof item === "object";
    return indent + label + (nested ? ":\n" : ": ") + readable(item, indent + "  ");
  }).join("\n");
}

export function stepText(step: RequestStep) {
  const unavailable = { main: step.title, extra: "", hidden: true };
  if (step.hidden) return { ...unavailable, reason: step.reason || step.detail };
  try {
    const parsed = JSON.parse(step.detail);
    const { tool, input } = parsed;
    if (typeof tool !== "string" || !tool || !Object.hasOwn(parsed, "input")) throw Error();
    if (tool === "Bash" && typeof input?.command === "string" && input.command) {
      const { command, ...other } = input;
      return { main: command + (Object.keys(other).length ? "\n" + readable(other) : ""), extra: "", reason: step.reason, hidden: false };
    }
    if (["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool) && typeof input?.file_path === "string") {
      const { file_path, ...other } = input;
      return { main: tool + " " + file_path, extra: Object.keys(other).length ? readable(other) : "", reason: step.reason, hidden: false };
    }
    return { main: tool + "\n" + readable(input), extra: "", reason: step.reason, hidden: false };
  } catch {
    return { ...unavailable, reason: "Toolroll couldn’t show the full input." };
  }
}

// The page passes `change` in: importing it here would give every chat one more file to download.
type Props = { thread: string; pending: RequestStep[]; refresh: () => void; change: typeof changeChat };

function Step({ thread, change, step, count, refresh, leaving, report }: Omit<Props, "pending"> & {
  step: RequestStep; count: number; leaving: boolean; report: (error: string) => void;
}) {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [stale, setStale] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const [below, setBelow] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLPreElement>(null);
  const { main, extra, reason, hidden } = stepText(step);
  useLayoutEffect(() => {
    const el = preview.current!;
    if (!expanded) el.scrollTop = 0;
    const measure = () => {
      if (!expanded) setClipped(el.scrollHeight > el.clientHeight);
      const hasMore = expanded && el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (!hasMore && document.activeElement === more.current) el.focus({ preventScroll: true });
      setBelow(hasMore);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); el.removeEventListener("scroll", measure); };
  }, [main, expanded]);

  function pageCommand() {
    const el = preview.current!;
    const line = Math.ceil(parseFloat(getComputedStyle(el).lineHeight));
    more.current?.focus({ preventScroll: true });
    el.scrollTop += Math.max(1, el.clientHeight - line);
  }

  async function decide(decision: "allow" | "deny") {
    if (busy || stale || leaving || (hidden && decision === "allow")) return;
    setBusy(decision);
    report("");
    const result = await change(thread, csrf, { step, decision });
    if (result) {
      report(result.message);
      setStale(result.conflict);
      setBusy(null);
    }
    refresh();
  }
  const command = expanded && extra ? main + "\n" + extra : main;
  const disabled = !!busy || stale || leaving;
  return <>
    <div className="dc-ask-title">
      <strong>Allow this step?</strong>{count > 1 && <span className="dc-turbo-note tabular-nums">1 of {count}</span>}
    </div>
    <pre ref={preview} data-expanded={expanded} tabIndex={expanded ? 0 : undefined}>{
      // Allow wrapping without inserting invisible characters into selected or copied commands.
      command.split(/(?<=[/-])(?=[^/-])/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)
    }</pre>
    {(clipped || extra) && <div className="dc-ask-more">
      <button type="button" className="k-link" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show all"}</button>
      {below && <button ref={more} type="button" className="k-link" onClick={pageCommand}>More below</button>}
    </div>}
    <p className="dc-turbo-note">{reason}</p>
    <div className="dc-ask-buttons">
      {!hidden && <KButton label="Allow once" variant="primary" disabled={disabled} busy={busy === "allow" && "Allowing…"}
        onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} onClick={() => void decide("allow")} />}
      <KButton label="Don't allow" disabled={disabled} busy={busy === "deny" && "Sending…"} onClick={() => void decide("deny")} />
    </div>
  </>;
}

export function TurboCard({ thread, pending, refresh, change }: Props) {
  const [shown, setShown] = useState(pending);
  const [error, setError] = useState<{ id: number; message: string }>();
  const card = useRef<HTMLDivElement>(null);
  const step = shown[0];
  const next = pending[0];
  const leaving = step?.id !== next?.id || step?.digest !== next?.digest;
  // Fade only after the server removes this exact request. Never act on the departing card.
  useLayoutEffect(() => {
    if (!leaving || !card.current || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(pending);
      return;
    }
    const animation = card.current.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150 });
    animation.onfinish = () => setShown(pending);
    return () => animation.cancel();
  }, [leaving, pending]);
  const problem = error && <p role="alert" className="dc-ask-error">{error.message}</p>;
  return <div aria-live="polite">
    {error && error.id !== step?.id && problem}
    {step && <div ref={card} className="dc-ask" data-step={step.id}>
      <Step key={step.id + step.digest} thread={thread} change={change} step={step} count={shown.length} refresh={refresh}
        leaving={leaving} report={message => setError(message ? { id: step.id, message } : undefined)} />
      {error?.id === step.id && problem}
    </div>}
  </div>;
}
