import { useEffect, useState } from "react";
import type { TaskResult } from "../contracts/engine-api.js";
import { KButton, KDisclose } from "./ui/kit/index.js";

type Target = { task: string; run: number };

export function ResultProof({ task, run }: Target) {
  const [open, setOpen] = useState(false);
  return <div data-result-proof={run} className="min-w-0 [overflow-wrap:anywhere]">
    <KDisclose summary="Checks and screenshots" onToggle={setOpen}>
      {open && <Evidence key={run} task={task} run={run} />}
    </KDisclose>
  </div>;
}

function Evidence({ task, run }: Target) {
  const [attempt, retry] = useState(0);
  const [read, show] = useState<TaskResult | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/t/${encodeURIComponent(task)}/result?run=${run}`, {
      signal: controller.signal, cache: "no-store", redirect: "error",
    }).then(async response => {
      if (!response.ok) throw Error();
      const data: TaskResult = await response.json();
      if (data.run !== run || !Array.isArray(data.screenshots)) throw Error();
      if (!controller.signal.aborted) show(data);
    }).catch(() => { if (!controller.signal.aborted) show(null); });
    return () => controller.abort();
  }, [task, run, attempt]);
  if (read === undefined) return <p role="status">Loading…</p>;
  if (!read) return <div role="status">Couldn’t load this result. <KButton sm label="Retry" onClick={() => { show(undefined); retry(attempt + 1); }} /></div>;
  const prefix = `/r/${run}/evidence/`;
  const screens = [...read.screenshots, ...(read.report?.ok ? read.report.shots.flatMap(one =>
    one.artifactUrl && !one.problem ? [{ caption: one.caption || one.file, url: one.artifactUrl }] : []) : [])];
  const link = "k-link flex min-h-11 items-center sm:min-h-8";
  return <>
    <p className="k-muted">Build #{run}{read.revision && ` · ${read.revision.slice(0, 8)}`}</p>
    {read.proof?.map(({ label, result, artifact }, i) => {
      const text = `${label} — ${result}`;
      return artifact == null ? <p key={i}>{text}</p> : <a key={i} className={link} href={prefix + artifact} data-full-load="">{text}</a>;
    }) ?? (read.role === "builder" && <p>Check details unavailable</p>)}
    {screens.map((one, i) => one.url.startsWith(prefix) && /^\d+$/.test(one.url.slice(prefix.length)) &&
      <a key={i} className={link} href={one.url} target="_blank" rel="noopener noreferrer">{one.caption}</a>)}
    {read.unavailableScreens ? <p>Screenshots unavailable ({read.unavailableScreens})</p> : !screens.length && <p>No screenshots saved</p>}
  </>;
}
