/**
 * A task's full record, read-only (evidence-pack.ts): what was asked and approved, every agent that ran, the result,
 * and its sealed audit log entries. The same parts on the task page's Record section and on the full record page
 * (/t/<id>/evidence); each adds its own tools around them.
 */
import { useState, type ReactNode } from "react";
import type { EvidencePack } from "../../evidence-pack.js";
import { KChip, KDisclose, KFacts, KNote, KNotice } from "../ui/kit/index.js";
import { whenTitle } from "./when.js";

const sentenceCase = (words: string): string => words === "" ? "" : words.charAt(0).toUpperCase() + words.slice(1);
const at = (iso: string | null): ReactNode => iso === null ? "—" : <time dateTime={iso}>{whenTitle(iso)}</time>;
const shortHash = (hash: string | null): ReactNode => hash === null ? "—" : <span className="k-mono" title={hash}>{hash.slice(0, 12)}</span>;
const usd = (value: number | null): string => value === null ? "—" : `$${value.toFixed(value < 1 && value > 0 ? 4 : 2)}`;
const webLink = (url: string): ReactNode => /^https:\/\/[^\s"'<>]+$/.test(url) ? <a className="k-link" href={url}>{url}</a> : url;
/** An entry's detail as the audit log shows it (action-ledger.ts detailShown). */
const detailShown = (detail: string): string => detail.length <= 300 ? detail : `${detail.slice(0, 299)}…`;
const filerWords = (who: EvidencePack["versions"][number]["filedBy"]): string => who === null || who.name === null ? "automation" : who.kind === "person" ? who.name : `${who.name} (${who.kind})`;
const BASIS_WORDS: Record<NonNullable<NonNullable<EvidencePack["versions"][number]["scope"]>["approved"]>["basis"], string> = {
  person: "", mode: " (operating mode)", flow: " (the flow runs on its own)", lead: " (the lead, not a person)", "lead-for-owner": "", schedule: " (standing order)",
  carried: " (carried from their release approval)", unknown: " (no person's proof on record)",
};
const stateChip = (state: string): ReactNode =>
  <KChip word={sentenceCase(state)} tone={state === "done" ? "done" : state === "failed" ? "failed" : state === "running" ? "live" : ""} />;

function Sec({ title, children, ...attrs }: { title: string; children: ReactNode } & Record<`data-${string}`, string>) {
  return <section className="k-sec" {...attrs}><h3>{title}</h3>{children}</section>;
}

export function EvidenceRecordParts({ pack }: { pack: EvidencePack }) {
  const task = pack.task;
  const chain = pack.ledger.chain;
  const runs = pack.versions.flatMap(version => version.runs);
  const changed = runs.filter(run => run.role === "builder" || run.role === "repair");
  const entries = pack.ledger.entries.filter(one => one.source !== "request");
  const requests = pack.ledger.entries.length - entries.length;
  const result = pack.result;
  return <>
    {chain.ok ? null : <KNotice>The audit log's chain doesn't verify: {chain.problem ?? "an entry changed"}. The record below is what the log holds now.</KNotice>}
    <Sec title="Summary"><KFacts rows={[
      ["Task", <><span className="k-mono">{task.id}</span>{task.project === null ? "" : ` · ${task.project}`}</>],
      ["Status", stateChip(task.state)],
      ["Approval rules", pack.rules === null ? "None: every plan asks a person" : <>{sentenceCase(pack.rules.now)}{pack.rules.changes.length === 0 ? null
        : <KDisclose summary={`${pack.rules.changes.length} ${pack.rules.changes.length === 1 ? "change" : "changes"}`}>
          <ul className="h-notes">{pack.rules.changes.slice(-5).map(one => <li key={one.id}><span className="k-num k-muted">{at(one.at)}</span><span>{one.by}: {one.change ?? ""}</span></li>)}</ul>
        </KDisclose>}</>],
      ["Agents", pack.totals.runs === 0 ? "None ran" : `${pack.totals.runs} ${pack.totals.runs === 1 ? "run" : "runs"} · ${usd(pack.totals.costUsd)}`],
      ["Prepared", <>{at(pack.generatedAt)} for {pack.generatedBy}</>],
      ["Audit log", chain.ok
        ? <span data-evidence-chain="ok">Chain verified · {chain.entries} entries · head {shortHash(chain.head)}{pack.ledger.checkpoint === null ? "" : ` · last checkpoint at entry #${pack.ledger.checkpoint.through}`}</span>
        : <span data-evidence-chain="broken">Chain broken: {chain.problem ?? "it doesn't verify"}</span>],
    ]} /></Sec>
    {pack.versions.map((version, index) => {
      const scope = version.scope;
      const approved = scope?.approved ?? null;
      const approvals = scope === null ? [] : scope.approvals.filter(one => one.digest === (approved?.digest ?? scope.digest));
      const rows: [string, ReactNode][] = [["Filed", <>{at(version.filedAt)} by {filerWords(version.filedBy)}</>]];
      if (scope === null) rows.push(["Plan", "None written"]);
      else {
        rows.push(["Goal", scope.goal]);
        if (scope.outOfScope) rows.push(["Not in scope", scope.outOfScope]);
        if (scope.touches.length) rows.push(["Touches", <>{scope.touches.map((one, i) => <span key={one}>{i > 0 ? ", " : ""}<span className="k-mono">{one}</span></span>)}</>]);
        if (scope.acceptance.length) rows.push(["Requirements", <ol className="h-ol">{scope.acceptance.map(one => <li key={one.id}>{one.statement}</li>)}</ol>]);
        if (scope.budgetUsd !== null) rows.push(["Budget", usd(scope.budgetUsd)]);
        if (scope.writtenBy.length) rows.push(["Plan written by", [...new Set(scope.writtenBy.map(one => one.author))].join(", ")]);
        rows.push(["Approved", approved === null ? "Not approved" : approved.basis === "lead-for-owner" ? <>Approved by your lead for {approved.by} · {at(approved.at)}{approved.current ? "" : " · the plan changed after this"}</> : <>{approved.by}{BASIS_WORDS[approved.basis]} · {at(approved.at)}{approved.current ? "" : " · the plan changed after this"}</>]);
        if (approvals.length > 1) rows.push(["Approvals", <>{approvals.map((one, i) => <span key={`${one.approver}-${one.at}`}>{i > 0 ? <br /> : null}{one.approver} · {at(one.at)}</span>)}</>]);
        rows.push(["Plan version", shortHash(scope.digest)]);
      }
      return <Sec key={version.id} title={pack.versions.length === 1 || index === 0 ? "Request and approval" : `Revision ${index}`} data-evidence-version={version.id}>
        {pack.versions.length === 1 ? null : <p className="k-note k-mono">{version.id}</p>}
        <KFacts rows={rows} />
      </Sec>;
    })}
    <Sec title="Agents">
      {runs.length === 0 ? <KNote>No agent has run for this task yet.</KNote> : <div className="h-table" role="table" aria-label="Agents">
        <div className="h-tr h-th" role="row"><span role="columnheader">Run</span><span role="columnheader">Role</span><span role="columnheader">Agent</span><span role="columnheader">Outcome</span><span role="columnheader">Spend</span><span role="columnheader">Finished</span><span role="columnheader">Commit</span></div>
        {runs.map(run => <div key={run.id} className="h-tr" role="row">
          <span role="cell"><a className="k-mono k-link" href={`/r/${run.id}?record=1`}>#{run.id}</a></span><span role="cell">{run.role}</span>
          <span role="cell">{run.agent}{run.model ? <> <span className="k-mono">{run.modelChange?.line ?? run.model}</span></> : null}</span><span role="cell">{run.outcome === null ? "Running" : sentenceCase(run.outcome)}</span>
          <span role="cell" className="k-num">{usd(run.costUsd)}</span><span role="cell">{at(run.finishedAt)}</span><span role="cell">{shortHash(run.head)}</span>
        </div>)}
      </div>}
      {changed.length === 0 ? null : <KDisclose summary="Changed files"><div className="h-changes">{changed.map(run => <div key={run.id}>
        <p className="k-note">Run #{run.id}{run.diff === null ? "" : <> · diff {shortHash(run.diff.sha256)}{run.diff.complete ? "" : " (partial)"}</>}</p>
        {run.changedFiles === null ? <KNote>Its changed files couldn't be read.</KNote> : run.changedFiles.length === 0 ? <KNote>No files changed.</KNote>
          : <ul className="h-files">{run.changedFiles.map(file => <li key={file}><span className="k-mono">{file}</span></li>)}</ul>}
      </div>)}</div></KDisclose>}
    </Sec>
    <Sec title="Result" data-evidence-result="">
      {result === null ? <KNote>No result yet.</KNote> : <KFacts rows={[
        ["Checks", <>{result.checks.detail}{result.checks.command ? <> <span className="k-mono">{result.checks.command}</span></> : null}</>],
        ["Completed", result.completedBy === null ? "Not yet" : <>{result.completedBy} · {at(result.completedAt)}</>],
        ["Published", result.publication === null ? "Not published" : <>{sentenceCase(result.publication.state)}{result.publication.prUrl ? <> · {webLink(result.publication.prUrl)}</> : null}{result.publication.remoteState ? ` · ${result.publication.remoteState.toLowerCase()}` : ""}</>],
        ["Commit", <>{shortHash(result.base)} → {shortHash(result.head)}</>],
        ...(result.caveats.length ? [["Caveats", <>{result.caveats.map((one, i) => <span key={i}>{i > 0 ? <br /> : null}{one}</span>)}</>] as [string, ReactNode]] : []),
      ]} />}
    </Sec>
    <Sec title="Audit log">
      {entries.length === 0 ? <KNote>No entries.</KNote> : <ul className="h-log">{[...entries].reverse().map(one => <li key={one.id} data-ledger-id={one.id}>
        <span className="k-num k-muted">{at(one.at)}</span><span><b>{one.actor}</b> {one.action}{one.detail ? <span className="k-muted"> · {detailShown(one.detail)}</span> : null}</span>
        <span className="k-muted">{one.outcome}</span><span className="h-seal">{shortHash(one.seal?.hash ?? null)}</span>
      </li>)}</ul>}
      {requests > 0 ? <KNote>{`Plus ${requests} ${requests === 1 ? "request" : "requests"} made through the console (accepted or refused), listed in the JSON.`}</KNote> : null}
      {pack.ledger.truncated ? <KNote>{`This record holds ${entries.length} of the task's entries and the newest ${requests} requests; the audit log export has the rest.`}</KNote> : null}
    </Sec>
    <p className="k-note h-foot">Record digest <span className="k-mono">{pack.digest}</span>. Each entry's seal can be rechecked from the JSON: <span className="k-mono">{pack.ledger.recipe}</span>.</p>
  </>;
}

/** Raw patches use the run's verified download, rendered as text only. */
export function useLazyPatch(href: string, initial: string | null) {
  const [text, setText] = useState(initial);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const toggle = async (open: boolean) => {
    if (!open || text !== null || status === "loading") return;
    setStatus("loading");
    try {
      const response = await fetch(href, { credentials: "same-origin", redirect: "error", cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      setText(await response.text());
    } catch { setStatus("error"); }
  };
  return { toggle, text, message: status === "idle" ? null : status === "loading" ? "Loading patch…" : "Couldn’t load the patch. Close and reopen to retry." };
}
