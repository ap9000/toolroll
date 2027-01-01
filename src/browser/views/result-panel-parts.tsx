/** Native React result panel views (`Summary`, `Changes`, `Checks`, `FamilyHistory`, `RequestChanges`, `Learning`, `WorkspaceResult`). */
import { useLazyPatch } from "./evidence-record.js";
import { isToolDenied } from "../tool-denied.js";
import { Fragment, useEffect, useRef, useState } from "react";
import type {
  BrowserCompletionForm,
  BrowserFamilyHistory,
  BrowserResultChangesView,
  BrowserResultChecksView,
  BrowserResultIntent,
  BrowserResultLearning,
  BrowserResultNextControl,
  BrowserResultPanel,
  BrowserResultRequest,
  BrowserResultRequestComment,
  BrowserResultShot,
  BrowserResultSummaryView,
  BrowserResultTab,
} from "../../browser-workspace.js";
import type { ReviewDiffHunk } from "../../result-projection.js";
import { pairBeforeAfterShots } from "../../card-presentation.js";
import { ACCEPT_NEEDS_REASON, SEND_BACK_PUBLISHED } from "../../result-acts.js";
import { plural } from "../../design/kit.js";
import { BeforeAfterProof, PostForm } from "../ui/index.js";
import { TaskFamilyHistory } from "../ui/task-parts.js";
import { KButton, KLinkButton } from "../ui/kit/index.js";
import { StatusDetails, statusWhyLines } from "./status-summary.js";
import { threadWhen, whenTitle } from "./when.js";

function WhenText({ iso }: { iso: string }) {
  return <time dateTime={iso} title={whenTitle(iso)}>{threadWhen(iso)}</time>;
}

function AnnotateIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    <path d="M8 10h8" />
  </svg>;
}

function ResultPicture({ runId, shot }: { runId: number; shot: BrowserResultShot }) {
  return <figure className="result-image">
    <a className="receipt-shot" href={`/r/${runId}/evidence/${shot.artifactId}`}>
      <img src={`/r/${runId}/evidence/${shot.artifactId}`} alt={shot.caption} />
      <span>{shot.caption}</span>
    </a>
    {shot.commentable && shot.sha256 !== undefined && <button
      type="button"
      className="quiet"
      data-comment-image={JSON.stringify({ run: runId, artifact: shot.artifactId, sha256: shot.sha256 })}
      data-image-caption={shot.caption}
    >Comment</button>}
  </figure>;
}

function HiddenInputs({ fields }: { fields: Record<string, string | number | null | undefined> }) {
  return <>
    {Object.entries(fields).map(([name, value]) =>
      value === null || value === undefined ? null : <input key={name} type="hidden" name={name} value={String(value)} />)}
  </>;
}

export function ResultNextControl({ control, className }: { control: BrowserResultNextControl; className?: string }) {
  if (control.kind === "link") {
    return <KLinkButton href={control.href} label={control.label} className={className} />;
  }
  return <PostForm action={control.action} className={className}>
    <HiddenInputs fields={{ ...control.fields, ...(control.returnTo === undefined ? {} : { return: control.returnTo }) }} />
    <KButton type="submit" label={control.label} />
  </PostForm>;
}

export function ResultIntentBody({ intent, className }: { intent: BrowserResultIntent; className?: string }) {
  return <div className={className}>
    <p className="recap mt-1"><strong>Goal</strong> {intent.goal}</p>
    {intent.outOfScope === null
      ? <p className="meta">No boundary was stated</p>
      : <p className="recap"><strong>Not this</strong> {intent.outOfScope}</p>}
    {intent.touches.length === 0
      ? <p className="meta">No files were named in the plan, so every changed file is in bounds</p>
      : <p className="row"><span className="meta">Expected to touch</span> {intent.touches.map((one, idx) => <Fragment key={one}>{idx > 0 && " "}<span className="mono">{one}</span></Fragment>)}</p>}
    {intent.plan !== null && <p className="meta">Plan revision {intent.plan.revision} · <span className="mono">{intent.plan.shaShort}</span>{intent.plan.approach === null ? "" : ` — ${intent.plan.approach}`}</p>}
  </div>;
}

export const FamilyHistory = ({ history }: { history: BrowserFamilyHistory | null }) => <TaskFamilyHistory history={history} tight />;

function ResultScreenshotsBlock({ runId, shots, className }: { runId: number; shots: readonly BrowserResultShot[]; className?: string }) {
  const { pairs, rest } = pairBeforeAfterShots(shots.map(shot => ({
    ...shot,
    src: `/r/${runId}/evidence/${shot.artifactId}`,
    href: `/r/${runId}/evidence/${shot.artifactId}`,
    ...(shot.commentable && shot.sha256 !== undefined
      ? { commentPayload: JSON.stringify({ run: runId, artifact: shot.artifactId, sha256: shot.sha256 }) }
      : {}),
  })));
  return <>
    {pairs.map(pair => (
      <BeforeAfterProof
        key={pair.key}
        label={pair.label}
        before={{
          src: pair.before.src,
          href: pair.before.href,
          caption: pair.before.caption,
          ...(pair.before.commentPayload === undefined ? {} : { commentPayload: pair.before.commentPayload }),
        }}
        after={{
          src: pair.after.src,
          href: pair.after.href,
          caption: pair.after.caption,
          ...(pair.after.commentPayload === undefined ? {} : { commentPayload: pair.after.commentPayload }),
        }}
      />
    ))}
    {rest.length > 0 && <div className={className ?? "receipt-visuals"} aria-label="validated screenshots">
      {rest.map(shot => <ResultPicture key={shot.artifactId} runId={runId} shot={shot} />)}
    </div>}
  </>;
}

export function SummaryView({ summary }: { summary: BrowserResultSummaryView }) {
  const { report, screenshots, unavailableShots, filesLead, noChangeNote, agentAccount, followUps, details } = summary;
  const runId = details.runId;
  return <div className="so-result-view">
    {report !== null && (
      report.state === "missing" ? <p className="problem" data-result-report="missing">This investigation stored no report.</p>
      : report.state === "problem" ? <p className="problem" data-result-report="problem">The report cannot be shown: {report.problem}.</p>
      : <article className="result-report" data-result-report="ok">
          <h3>{report.title}</h3>
          {(report.items.length > 0 || report.shots.length > 0) && (() => {
            const shownFiles = new Set(report.items.map(one => one.image).filter((one): one is string => one !== null));
            const loose = report.shots.filter(one => !shownFiles.has(one.file));
            const renderShot = (shot: { artifactId: number | null; caption: string; problem: string | null }, key?: number) => (
              shot.artifactId === null
                ? <p key={key} className="meta">Screenshot unavailable: {shot.problem ?? "it can't be shown"}</p>
                : <a key={key} className="receipt-shot" href={`/r/${runId}/evidence/${shot.artifactId}`}>
                    <img src={`/r/${runId}/evidence/${shot.artifactId}`} alt={shot.caption} loading="lazy" />
                    <span>{shot.caption}</span>
                  </a>
            );
            return <div className="report-items" data-report-items={report.items.length}>
              {report.items.length > 0 && <>
                <p><strong>What it found</strong></p>
                <ol>{report.items.map((item, idx) => {
                  const shot = item.image === null ? undefined : report.shots.find(one => one.file === item.image);
                  return <li key={idx} data-report-item="">
                    <p><strong>{item.title}</strong></p>
                    <p className="meta">{item.why}</p>
                    <p className="meta"><a href={item.url} rel="noopener noreferrer nofollow" target="_blank" className="report-link">{item.url}</a></p>
                    {shot !== undefined && <div className="receipt-visuals">{renderShot(shot)}</div>}
                  </li>;
                })}</ol>
              </>}
              {loose.length > 0 && <>
                <p><strong>Screenshots</strong></p>
                <div className="receipt-visuals" aria-label="the scout's screenshots">{loose.map((shot, idx) => renderShot(shot, idx))}</div>
              </>}
            </div>;
          })()}
          <pre className="recap plan-doc">{report.document}</pre>
          <p className="meta">
            <a href={`/r/${runId}/evidence/${report.artifactId}`}>
              {report.truncated ? "Download the stored part of the report (shortened at storage — not the full report)" : "Download the report"}
            </a>
            {report.followUps > 0 && <> · {report.followUps} proposed follow-up{report.followUps === 1 ? "" : "s"} on <a href={report.taskHref}>the task</a></>}
          </p>
        </article>
    )}
    {summary.lead === "screenshots" && <ResultScreenshotsBlock runId={runId} shots={screenshots} className="receipt-visuals result-visuals" />}
    {filesLead !== null && <p className="result-files-lead">
      {filesLead.paths.length > 0 && <>
        {filesLead.paths.map((p, idx) => <Fragment key={p}>{idx > 0 && ", "}<span className="mono">{p}</span></Fragment>)}
        {filesLead.more > 0 && ` and ${filesLead.more} more`}
        {" — "}
      </>}
      <a href={filesLead.changesHref} data-result-goto="changes">see the diff</a>
    </p>}
    {noChangeNote !== null && <p className="meta">{noChangeNote}</p>}
    {agentAccount !== null && <details className="result-notes" data-result-notes-agent="">
      <summary>What the agent reported</summary>
      {agentAccount.conclusion !== null && <p className="recap">{agentAccount.conclusion}</p>}
      {agentAccount.changes.length > 0 && <ul className="result-changes">{agentAccount.changes.map((one, idx) => <li key={idx}>{one}</li>)}</ul>}
      {agentAccount.verification.length > 0 && <>
        <p className="meta">Checked by the agent:</p>
        <ul className="result-changes" data-cockpit-source="agent-words">{agentAccount.verification.map((one, idx) => <li key={idx}>{one}</li>)}</ul>
      </>}
      {agentAccount.reportNotes.length > 0 && <>
        <p className="meta">Its notes:</p>
        <ol className="result-changes" data-report-notes="">{agentAccount.reportNotes.map((one, idx) => <li key={idx} id={`report-note-${idx + 1}`}>{one}</li>)}</ol>
      </>}
    </details>}
    {followUps.length > 0 && <details className="result-notes" data-review-followups={followUps.length}>
      <summary>Suggested follow-ups · {followUps.length}</summary>
      <ul className="result-changes">
        {followUps.map((one, idx) => <li key={idx}>
          <span className="badge">{one.severity}</span> <span className="mono">{`${one.file}:${one.line}`}</span> {one.scenario}
          {one.sendAction !== null && <PostForm action={one.sendAction}>
            <HiddenInputs fields={{ act: "send", pointer: one.pointer }} />
            <button type="submit" className="secondary">Send to the agent</button>
          </PostForm>}
        </li>)}
      </ul>
    </details>}
    <details className="result-details" data-result-details="">
      <summary>Build details</summary>
      {unavailableShots.length > 0 && <ul className="result-unavailable meta" data-result-unavailable={unavailableShots.length}>
        {unavailableShots.map((one, idx) => <li key={idx}>Screenshot unavailable — <span className="mono">{one.path}</span>: {one.problem}</li>)}
      </ul>}
      <dl className="result-facts">
        <div><dt>Build</dt><dd>#{runId} · {details.runner}{details.agent === null ? ` · ${details.provider}` : ""}{details.finishedAt !== null && <> · <WhenText iso={details.finishedAt} /></>}</dd></div>
        {details.agent !== null && <div><dt>Agent</dt><dd>{details.agent}</dd></div>}
        <div><dt>Commits</dt><dd>
          {details.head === null
            ? details.base === null
              ? "no commit recorded"
              : <><span className="mono">{details.base.slice(0, 7)}</span> <span className="meta">base · no head recorded</span></>
            : <><span className="mono">{details.base === null ? "" : `${details.base.slice(0, 7)} → `}{details.head.slice(0, 7)}</span> <span className="meta">from the {details.headSource ?? "record"}</span></>}
        </dd></div>
        <div><dt>Saved files</dt><dd>{details.evidenceSources.length === 0 ? "nothing was captured" : details.evidenceSources.join(" · ")}</dd></div>
        <div><dt>Publication</dt><dd>
          <p className="result-publication" data-receipt-publication={details.publication.state}>
            {details.publication.words}
            {details.publication.prNumber !== null && <>
              {" "}
              {details.publication.prUrl === null
                ? <span className="mono">PR #{details.publication.prNumber}</span>
                : <a href={details.publication.prUrl}>PR #{details.publication.prNumber}</a>}
              <span className="meta" data-ci-observed={details.publication.ciState}>
                {" · "}
                {details.publication.ciFailing ? "CI failing at the last check"
                  : details.publication.ciState === "passing" && details.publication.lastCheckAt !== null
                    ? <>CI passing, observed <WhenText iso={details.publication.lastCheckAt} /></>
                  : details.publication.ciState === "running" ? "CI still running at the last check"
                  : "no CI checks found — verify on GitHub"}
              </span>
            </>}
          </p>
        </dd></div>
      </dl>
      <p className="result-links meta">{details.links.map(link => <a key={link.href} href={link.href}>{link.label}</a>)}</p>
    </details>
  </div>;
}

function DiffFileBody({ path, oldPath, hunks, anchor, commentable }: {
  path: string; oldPath: string | null; hunks: ReviewDiffHunk[]; anchor: string | null; commentable: boolean;
}) {
  return <>
    {oldPath !== null && oldPath !== "/dev/null" && oldPath !== path && <p className="diff-rename meta">from {oldPath}</p>}
    {hunks.map((hunk, hunkIdx) => {
      const first = hunk.lines.find(line => line.newLine !== null && line.kind !== "meta")?.newLine ?? null;
      const hunkId = anchor !== null && first !== null ? `${anchor}-L${first}` : undefined;
      return <section key={hunkIdx} className="diff-hunk" id={hunkId}>
        <div className="diff-hunk-head">{hunk.header}</div>
        <div className="diff-lines">
          {hunk.lines.map((line, lineIdx) => {
            const lineNumber = line.newLine ?? line.oldLine;
            const side = line.newLine === null && line.oldLine !== null ? "old" : "new";
            const canPick = commentable && lineNumber !== null && line.kind !== "meta";
            const marker = line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : line.kind === "context" ? " " : "·";
            const named = lineNumber !== null && line.kind !== "meta";
            return <div
              key={lineIdx}
              className={`diff-line diff-${line.kind}`}
              {...(named ? { "data-diff-file": path, "data-diff-line": lineNumber } : {})}
            >
              {canPick
                ? <button
                    type="button"
                    className="diff-annotate pick-line"
                    data-path={path}
                    data-line={lineNumber}
                    data-side={side}
                    aria-label={`Annotate ${path}, ${side} line ${lineNumber}`}
                    title="Annotate this line"
                  ><AnnotateIcon /></button>
                : <span className="diff-annotate-space" />}
              <span className="diff-gutter">{line.oldLine ?? ""}</span>
              <span className="diff-gutter">{line.newLine ?? ""}</span>
              <code><b aria-hidden="true">{marker}</b>{line.text}</code>
            </div>;
          })}
        </div>
      </section>;
    })}
  </>;
}

function LazyDiffFile({ file, defaultOpen, commentable }: {
  file: Extract<BrowserResultChangesView["diff"], { kind: "files" }>["files"][number];
  defaultOpen: boolean;
  commentable: boolean;
}) {
  const [loaded, setLoaded] = useState<{ oldPath: string | null; hunks: ReviewDiffHunk[]; anchor: string | null; commentable: boolean } | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [open, setOpen] = useState(defaultOpen);
  const fileRef = useRef<HTMLDetailsElement>(null);
  const requested = useRef(false);

  const loadJson = async () => {
    if (file.lazyHref === null || requested.current) return;
    requested.current = true;
    setStatus("loading");
    try {
      const separator = file.lazyHref.includes("?") ? "&" : "?";
      const response = await fetch(`${file.lazyHref}${separator}format=json`, {
        credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json() as { oldPath: string | null; hunks: ReviewDiffHunk[]; anchor: string | null; commentable: boolean };
      setLoaded(body);
      setStatus("idle");
    } catch {
      requested.current = false;
      setStatus("error");
    }
  };

  useEffect(() => {
    if (file.lazyHref === null || file.anchor === null) return;
    // Both the page script and the app switch sections by toggling hidden.
    // The first file starts open, so its initial toggle alone isn't a request.
    const section = fileRef.current?.closest<HTMLElement>("[data-result-view]");
    const observer = defaultOpen && section ? new MutationObserver(() => {
      if (!section.hidden && fileRef.current?.open) {
        observer?.disconnect();
        void loadJson();
      }
    }) : null;
    if (section && observer) {
      if (section.hidden) observer.observe(section, { attributeFilter: ["hidden"] });
      else void loadJson();
    }
    const matchesHash = () => {
      const hash = window.location.hash.slice(1);
      return hash === file.anchor || hash.startsWith(`${file.anchor}-L`);
    };
    const maybeOpen = () => {
      if (matchesHash()) {
        setOpen(true);
        void loadJson();
      }
    };
    maybeOpen();
    window.addEventListener("hashchange", maybeOpen);
    return () => { observer?.disconnect(); window.removeEventListener("hashchange", maybeOpen); };
  }, [file.lazyHref, file.anchor]);

  // A link to one of its lines: the line exists only now.
  useEffect(() => {
    const line = window.location.hash.slice(1);
    if (loaded !== null && file.anchor !== null && line.startsWith(`${file.anchor}-L`)) document.getElementById(line)?.scrollIntoView({ block: "start" });
  }, [loaded, file.anchor]);

  const counts = file.additions === null || file.deletions === null
    ? (file.additions === null && file.deletions === null ? null : <span className="diff-file-counts">binary</span>)
    : <span className="diff-file-counts"><b>+{file.additions}</b><i>−{file.deletions}</i></span>;

  return <details
    ref={fileRef}
    className="diff-file"
    id={file.anchor ?? undefined}
    open={open}
    {...(!defaultOpen && file.lazyHref !== null ? { "data-diff-lazy": file.lazyHref } : {})}
    {...(file.lazyHref !== null && loaded !== null ? { "data-diff-loaded": "" } : {})}
    onToggle={event => {
      const nextOpen = event.currentTarget.open;
      setOpen(nextOpen);
      if (nextOpen && !event.currentTarget.closest("[data-result-view][hidden]")) void loadJson();
    }}
  >
    <summary><span className="diff-file-name">{file.path}</span>{counts}</summary>
    {file.lazyHref === null
      ? <DiffFileBody path={file.path} oldPath={file.oldPath} hunks={file.hunks} anchor={file.anchor} commentable={commentable} />
      : loaded !== null
        ? <DiffFileBody path={file.path} oldPath={loaded.oldPath} hunks={loaded.hunks} anchor={loaded.anchor} commentable={loaded.commentable} />
        // No data-diff-body: the document's own loader (lazy-diff.ts) is for a result the server drew; this file reads itself.
        : <div>
            <p className="meta diff-lazy">
              {status === "loading" ? "Loading this file's changes…"
                : status === "error" ? <a href={file.lazyHref} data-full-load="">Could not load changes. Open directly</a>
                : <a href={file.lazyHref} data-full-load="" onClick={event => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                    event.preventDefault();
                    setOpen(true);
                    void loadJson();
                  }}>Show this file's changes</a>}
            </p>
          </div>}
  </details>;
}

function RawPatch({ diff }: { diff: Extract<BrowserResultChangesView["diff"], { kind: "raw" }> }) {
  const { text, toggle, message } = useLazyPatch(diff.downloadHref, diff.text);
  return <details onToggle={event => void toggle(event.currentTarget.open)}>
    <summary>The patch{diff.truncated ? " (TRUNCATED — the raw record says how much was cut)" : ""}</summary>
    {text !== null ? <pre data-patch="" className="mono overflow-x-auto">{text}</pre>
      : message !== null && <p className="meta">{message}</p>}
  </details>;
}

export function ChangesView({ changes }: { changes: BrowserResultChangesView }) {
  const [mode, setMode] = useState<"view" | "annotate">("view");
  const { stat, outsideTouches, files, canAnnotate, hasEditorLinks, diff } = changes;
  return <div className="so-result-view">
    {changes.noTerminal
      ? <p className="meta">No final diff or change summary was captured for this build{changes.scout ? " — an investigation changes nothing in the repository" : ""}.</p>
      : <>
          {stat === null ? <p className="meta">No change summary was captured.</p>
            : "problem" in stat ? <p className="problem">Change summary unavailable: {stat.problem}.</p>
            : <p className="row result-stat">
                <span className="mono">{stat.baseShort} → {stat.headShort}</span> — {stat.fileCount === 0
                  ? "no changes, verified"
                  : `${stat.fileCount} file${stat.fileCount === 1 ? "" : "s"} · +${stat.additions} −${stat.deletions}${stat.binaryCount > 0 ? ` · ${stat.binaryCount} binary` : ""}${stat.filesTruncated ? " · file list cut, counts complete" : ""}`}
              </p>}
          {outsideTouches.length > 0 && <p className="problem cockpit-drift" data-cockpit-drift={outsideTouches.length}>
            <strong>{outsideTouches.length} changed file{outsideTouches.length === 1 ? "" : "s"} outside the approved paths</strong>
            {" — "}
            {outsideTouches.map((p, idx) => <Fragment key={p}>{idx > 0 && ", "}<span className="mono">{p}</span></Fragment>)}
            . Review these files before accepting the result.
          </p>}
          {files.length > 0 && <>
            <ol className="cockpit-files result-files">
              {files.map(file => {
                const counts = file.additions === null || file.deletions === null ? "binary" : `+${file.additions} −${file.deletions}`;
                return <li key={file.path} data-file-priority={file.priorityBand}>
                  {file.editorHref !== null ? <a className="mono" href={file.editorHref}>{file.path}</a>
                    : file.anchor === null ? <span className="mono">{file.path}</span>
                    : <a className="mono" href={`#${file.anchor}`}>{file.path}</a>}
                  {file.renamedFrom !== null && <> <span className="meta">(was {file.renamedFrom})</span></>}
                  {" "}<span className="meta">{counts}</span>
                  {file.outsideTouches && <> <span className="badge badge-failed" data-outside-touches="1">Outside touches</span></>}
                  {file.cited && <> <span className="badge badge-done">Cited</span></>}
                  {canAnnotate && <> <button type="button" className="pick-file" data-path={file.path}>Comment</button></>}
                  {file.priorityReasons.length > 0 && <> <span className="meta">— {file.priorityReasons.join("; ")}</span></>}
                </li>;
              })}
            </ol>
            {hasEditorLinks && <p className="meta">File links open in VS Code on THIS device — if the build's worktree is gone, a link opens nothing.</p>}
          </>}
          {diff.kind === "none" ? <p className="meta">The final diff was not captured for this build.</p>
            : diff.kind === "problem" ? <p className="problem">Diff unavailable: {diff.problem}.</p>
            : diff.kind === "empty" ? <p className="meta">Empty diff — captured successfully, nothing changed.</p>
            : diff.kind === "raw" ? <>
                <RawPatch key={diff.downloadHref} diff={diff} />
                <p className="meta"><a href={diff.downloadHref}>{diff.downloadLabel}</a></p>
              </>
            : <>
                <div className="diff-review" data-review-diff="" data-mode={diff.commentable ? mode : undefined}>
                  {diff.commentable && <>
                    <div className="diff-review-bar">
                      <span className="meta">{diff.files.length} changed file{diff.files.length === 1 ? "" : "s"}</span>
                      <div className="diff-modes" role="group" aria-label="diff mode">
                        <button type="button" data-diff-mode="view" aria-pressed={mode === "view" ? "true" : "false"} onClick={() => setMode("view")}>View</button>
                        <button type="button" data-diff-mode="annotate" aria-pressed={mode === "annotate" ? "true" : "false"} onClick={() => setMode("annotate")}>Annotate</button>
                      </div>
                    </div>
                    <p className="diff-review-help">Select a line, then describe what should change. Nothing is revised until you create the revision below.</p>
                  </>}
                  {diff.files.map((file, idx) => <LazyDiffFile key={file.lazyHref ?? file.path} file={file} defaultOpen={idx === 0} commentable={diff.commentable} />)}
                  {diff.patchTruncated
                    ? <p className="diff-cut">The saved diff was shortened when it was stored: the rest of the change was never captured, here or in the download.</p>
                    : diff.linesTruncated
                      ? <p className="diff-cut">This visual diff is shortened. Review the saved patch before approving.</p>
                      : null}
                </div>
                <p className="meta"><a href={diff.downloadHref}>{diff.downloadLabel}</a></p>
              </>}
        </>}
  </div>;
}

function ReviewerNotesList({ items }: { items: BrowserResultChecksView["reviewerFindings"] }) {
  return <ul>
    {items.map((one, idx) => <li key={idx}>
      <span className={`badge${one.isProblem ? " badge-failed" : ""}`}>{one.severity}</span>
      {" "}
      {one.path !== null && <><span className="mono">{one.path}{one.line === null ? "" : `:${one.line}`}</span>{" "}</>}
      {one.note}
      {" "}<span className="meta">— {one.author}</span>
      {one.canRequestChange && <> <button
        type="button"
        className="pick-file"
        data-path={one.path ?? ""}
        data-line={one.line === null ? "" : String(one.line)}
        data-review-note={one.note}
      >Request change</button></>}
    </li>)}
  </ul>;
}

export function ChecksView({ checks, runId }: { checks: BrowserResultChecksView; runId: number }) {
  const { repairChain } = checks;
  const chainWords = repairChain === null ? null
    : repairChain.outcome === "drafted" ? (repairChain.draftTask === null ? "No fix could be prepared" : `Targeted fix ${repairChain.basis === "mode" ? "approved automatically" : "ready for your approval"}`)
    : repairChain.outcome === "resolved" ? `Completed on attempt ${repairChain.attempt}`
    : repairChain.outcome === "attempts-spent" ? `Stopped after ${repairChain.attempt} attempt${repairChain.attempt === 1 ? "" : "s"}`
    : repairChain.outcome === "no-progress" ? "Stopped because two attempts made no progress"
    : "Stopped because what the build reported may not match the approved work";

  return <div className="so-result-view">
    {!checks.hasProof && checks.previousAssessment.length > 0 && <div className="result-section" data-cockpit-source="reviewer">
      <strong>Previous assessment</strong>
      <ReviewerNotesList items={checks.previousAssessment} />
    </div>}
    {checks.noChangeNoDirect && <p className="meta">The build concluded that no repository change was needed. With no change, its handoff and the saved diff are the record.</p>}
    {!checks.hasProof ? (
      !checks.noChangeNoDirect && <p className="meta" data-proof-verdict="none">This build has no check result or saved files. Review its changes yourself.</p>
    ) : <>
      {checks.verdictLine !== null && <p
        className="row result-verdict"
        data-proof-verdict={checks.verdictLine.token}
        {...(checks.verdictLine.checkNow !== null ? { "data-check-now": checks.verdictLine.checkNow } : {})}
      ><span className="meta">{checks.verdictLine.words}</span></p>}
      {checks.acceptedLine !== null && <p className="meta">
        {checks.acceptedLine.humanReview ? "Accepted after human review" : "Accepted with an exception"} by <span className="mono">{checks.acceptedLine.by}</span>
        {" · "}<WhenText iso={checks.acceptedLine.at} />
        {checks.acceptedLine.note !== null && ` — ${checks.acceptedLine.note}`}
      </p>}
      {checks.matrix.length === 0 ? (
        <p className="meta">
          {checks.signedCriteriaCount > 0
            ? `The approved plan has ${checks.signedCriteriaCount} requirement${checks.signedCriteriaCount === 1 ? "" : "s"}, but this build wasn't checked requirement by requirement.`
            : "This plan names no requirements to check."}
        </p>
      ) : (
        <div className="result-section criterion-matrix">
          <strong>Requirements · {checks.matrix.length}</strong>
          <ol className="requirement-list">
            {checks.matrix.map((row, idx) => <li key={row.id} className="requirement" data-criterion-id={row.id}>
              <div className="requirement-heading">
                <span>Requirement {idx + 1}</span>
                <span className={`badge ${row.badgeClass}`} data-matrix-state={row.state}>{row.label}</span>
              </div>
              <p className="requirement-statement">{row.statement}</p>
              {row.upheldOnly && <p className="requirement-review" data-review-judgement="upholds">Reviewer confirmed</p>}
              {!row.awaitingAssessment && row.state !== "pass" && row.label !== "Met" && row.label !== "Checked at release" && row.detail.length > 0 && (
                <ul className="requirement-issues">{row.detail.map((line, i) => <li key={i}>{line}</li>)}</ul>
              )}
              {row.review !== null && row.review.judgement !== "upholds" && (
                <div className="requirement-warning" data-review-judgement={row.review.judgement}>
                  <strong>{row.review.judgement === "contradicts" ? "Reviewer found a problem" : "Reviewer could not confirm this"}</strong>
                  <p>{row.review.note}</p>
                </div>
              )}
              {row.coverage !== null && (row.coverage.state === "gap" || row.coverage.gaps.length > 0) && (
                <div className="requirement-warning" data-context-coverage={row.coverage.state}>
                  <strong>Review context is missing</strong>
                  {row.coverage.gaps.length === 0 ? <p>The saved context cannot support this requirement.</p>
                    : <ul>{row.coverage.gaps.map((g, i) => <li key={i}>{g}</li>)}</ul>}
                  {row.coverage.priorSupport === "invalid" && <p>The earlier review no longer supports this requirement.</p>}
                </div>
              )}
              <details className="requirement-evidence">
                <summary>How it was shown</summary>
                <div className="requirement-evidence-body">
                  <p className="meta">Required: {row.requiredLabels}</p>
                  {row.answered.length === 0
                    ? <p className="meta">Nothing was saved to show this requirement.</p>
                    : row.answered.map(group => <div key={group.kindLabel} className="requirement-evidence-group">
                        <strong>{group.kindLabel} · {group.refs.length}</strong>
                        <ul>{group.refs.map((ref, i) => <li key={i}>
                          {ref.anchor !== null ? <a href={`#${ref.anchor}`}><code>{ref.ref}</code></a>
                            : ref.artifactId !== null ? <a href={`/r/${runId}/evidence/${ref.artifactId}`}><code>{ref.ref}</code></a>
                            : <code>{ref.ref}</code>}
                        </li>)}</ul>
                      </div>)}
                  {row.state === "pass" && row.detail.length > 0 && <div className="requirement-evidence-group">
                    <strong>Verification notes</strong>
                    <ul>{row.detail.map((line, i) => <li key={i}>{line}</li>)}</ul>
                  </div>}
                  {row.review !== null && <div className="requirement-evidence-group">
                    <strong>Previous assessment</strong>
                    <p>{row.review.judgement === "upholds" ? `${row.review.note} ` : ""}<span className="meta">{row.review.author}</span></p>
                  </div>}
                  {row.coverage !== null && <p
                    className="meta"
                    {...(row.coverage.state === "gap" ? {} : { "data-context-coverage": row.coverage.state })}
                  >Review context: {row.coverage.words}</p>}
                  {row.coverage?.assets !== undefined && <p className="meta" data-context-assets="">{row.coverage.assets}</p>}
                  <p className="meta">Requirement ID: <code>{row.id}</code></p>
                </div>
              </details>
            </li>)}
          </ol>
        </div>
      )}
      {checks.semanticCoverage !== null && <details
        className="result-section semantic-coverage"
        data-semantic-coverage={checks.semanticCoverage.satisfied}
        data-coverage-policy={checks.semanticCoverage.policy}
      >
        <summary>Previous assessment</summary>
        <p className="meta">The saved assessment confirmed {checks.semanticCoverage.upheldCount} of {checks.semanticCoverage.total} requirements.</p>
      </details>}
      {checks.reviewConflict && <p className="meta">An independent review found the report doesn't match the changes.</p>}
      {repairChain !== null && chainWords !== null && <div className="card repair-chain" data-repair-outcome={repairChain.outcome}>
        <p className="row">
          <strong>Automatic recovery</strong> — {chainWords}
          {repairChain.draftTask !== null && <> <a href={`/t/${encodeURIComponent(repairChain.draftTask)}`}>{repairChain.draftTask}</a></>}
        </p>
        {repairChain.unresolved.length > 0 && <details>
          <summary>What it is fixing</summary>
          <p className="meta">{repairChain.unresolved.join(", ")}</p>
        </details>}
      </div>}
      {checks.reviewerFindings.length > 0 && <div className="result-section" data-cockpit-source="reviewer">
        <strong>Independent review</strong>
        <ReviewerNotesList items={checks.reviewerFindings} />
      </div>}
      {checks.proofProblem !== null && <p className="problem">Verification details are unavailable: {checks.proofProblem}</p>}
      {checks.checkLog !== null && (
        checks.checkLog.state === "none"
          ? <p className="meta" data-cockpit-source="machine">{checks.checkLog.off ? "Checks were off for this build." : "No automated check was configured for this build."}</p>
          : checks.checkLog.state === "damaged"
            ? <p className="problem" data-check-log="damaged" data-cockpit-source="machine">The check log no longer verifies ({checks.checkLog.problem}). Its output is not shown, and there is nothing to download.</p>
            : <>
                <details data-check-log={checks.checkLog.truncated ? "shortened" : "ok"} data-cockpit-source="machine">
                  <summary>Check output{checks.checkLog.truncated ? ` (shortened — ${checks.checkLog.bytesStored} of ${checks.checkLog.bytesOriginal} bytes stored)` : ""}</summary>
                  <pre className="mono overflow-x-auto max-h-72">
                    {checks.checkLog.lines.map((line, i) => <Fragment key={i}>{i > 0 && "\n"}<span id={`check-log-L${i + 1}`}>{line}</span></Fragment>)}
                  </pre>
                </details>
                <p className="meta"><a href={checks.checkLog.downloadHref}>{checks.checkLog.downloadLabel}</a></p>
              </>
      )}
      {checks.agentChecks !== null && (
        checks.agentChecks.items.length === 0
          ? (!checks.agentChecks.hideWhenEmpty && <p className="meta" data-cockpit-source="agent">The agent reported no checks.</p>)
          : <details className="cockpit-proof-group" data-cockpit-source="agent">
              <summary>Agent checks · {checks.agentChecks.items.length}</summary>
              <div className="result-section">
                <ul>{checks.agentChecks.items.map((one, i) => <li key={i}><span className="mono">{one.command}</span> <span className="meta">(exit {one.exitCode}) — {one.summary}</span></li>)}</ul>
              </div>
            </details>
      )}
      {checks.screenshots !== null && (
        checks.screenshots.totalCount === 0
          ? (!checks.screenshots.hideWhenEmpty && <p className="meta" data-cockpit-source="screenshots">
              No screenshots{checks.screenshots.required ? " were captured, although one was required" : " were needed"}.
            </p>)
          : checks.screenshots.leadIsScreenshots
            ? <p className="meta" data-cockpit-source="screenshots">
                {checks.screenshots.shownCount} validated screenshot{checks.screenshots.shownCount === 1 ? "" : "s"} shown in Summary
                {checks.screenshots.unavailableCount > 0 ? `; ${checks.screenshots.unavailableCount} unavailable` : ""}.
              </p>
            : <details className="cockpit-proof-group" data-cockpit-source="screenshots">
                <summary>Screenshots · {checks.screenshots.shownCount}{checks.screenshots.unavailableCount > 0 ? ` (${checks.screenshots.unavailableCount} unavailable)` : ""}</summary>
                <ResultScreenshotsBlock runId={runId} shots={checks.screenshots.shown} />
              </details>
      )}
      {checks.caveats !== null && (
        checks.caveats.items.length === 0
          ? (!checks.caveats.hideWhenEmpty && <p className="meta" data-cockpit-source="caveats">The agent noted no limitations.</p>)
          : <details className="cockpit-proof-group" data-cockpit-source="caveats">
              <summary>Limitations the agent noted · {checks.caveats.items.length}</summary>
              <ul>{checks.caveats.items.map((one, i) => <li key={i}>{one}</li>)}</ul>
            </details>
      )}
    </>}
    {checks.followUps !== null && <section className="result-section follow-ups" id="follow-ups" data-follow-ups="">
      <strong>Follow-ups</strong>
      {checks.followUps.checks.length > 0 && <ul className="follow-up-list">
        {checks.followUps.checks.map((one, i) => <li key={i} data-follow-up-check={one.state} {...(one.batchMode !== null ? { "data-batch": one.batchMode } : {})}>
          {one.text} on <span className="mono">{one.commitShort}</span><span className="meta"> · {one.meta}</span>
          {one.logHref !== null && <> <a href={one.logHref}>Log</a></>}
        </li>)}
      </ul>}
      {!(checks.followUps.quick || checks.followUps.full) && checks.followUps.setupHref !== null && <p className="meta">
        No approved check to run. <a href={checks.followUps.setupHref}>Set one up</a>.
      </p>}
      {(checks.followUps.canAct || checks.followUps.testsTask !== null || checks.followUps.addTestsAction !== null) && <div className="follow-up-acts">
        {checks.followUps.canAct && <PostForm action={checks.followUps.action} className="follow-up-act">
          <HiddenInputs fields={{ return: checks.followUps.returnTo }} />
          {checks.followUps.quick && checks.followUps.full
            ? <>
                <button type="submit" name="level" value="quick">Run quick checks</button>
                <button type="submit" name="level" value="full" className="secondary">Run full checks</button>
              </>
            : <button type="submit" name="level" value={checks.followUps.quick ? "quick" : "full"}>Run checks</button>}
        </PostForm>}
        {checks.followUps.testsTask !== null
          ? <p className="meta">Tests task: <a href={`/t/${encodeURIComponent(checks.followUps.testsTask)}`}>{checks.followUps.testsTask}</a></p>
          : checks.followUps.addTestsAction !== null && <PostForm action={checks.followUps.addTestsAction} className="follow-up-act">
              <HiddenInputs fields={{ return: checks.followUps.returnTo }} />
              <button type="submit" className="secondary">Add tests</button>
            </PostForm>}
      </div>}
    </section>}
    {checks.agentOwnAccount.length > 0 && <div className="result-section" data-cockpit-source="agent-words">
      <strong>The agent's own account</strong>
      <ul>{checks.agentOwnAccount.map((one, i) => <li key={i}>{one}</li>)}</ul>
    </div>}
    {checks.reviewRetry !== null && <details className="review-history" data-review-state={checks.reviewRetry.state}>
      <summary>Previous assessments</summary>
      <p className="meta">Saved history; no separate review will be started.</p>
      {checks.reviewRetry.attempts.length > 0 && <ol aria-label="previous assessments">
        {checks.reviewRetry.attempts.map(one => <li key={one.runId} data-review-attempt={one.attempt} data-review-outcome={one.outcome ?? "open"}>
          <a href={`/r/${one.runId}`}>Build #{one.runId}</a> · {one.outcome ?? "unfinished"}{one.reason !== null && ` · ${one.reason}`}
        </li>)}
      </ol>}
    </details>}
  </div>;
}

function RequestCommentRow({ comment }: { comment: BrowserResultRequestComment }) {
  return <div className="diff-comment">
    {comment.image !== null && <figure className="feedback-image">
      {comment.image.caption === null
        ? <figcaption>Screenshot {comment.image.artifact} is unavailable.</figcaption>
        : <>
            <a href={`/r/${comment.image.run}/evidence/${comment.image.artifact}`}>
              <img src={`/r/${comment.image.run}/evidence/${comment.image.artifact}`} alt={comment.image.caption} />
            </a>
            <figcaption>{comment.image.caption} · Screenshot {comment.image.artifact}</figcaption>
          </>}
      {comment.image.dropAction !== null && <PostForm
        action={comment.image.dropAction}
        className="feedback-image-drop"
      >
        <HiddenInputs fields={{ return: comment.image.returnTo, tab: comment.image.dropTab, intent: "drop-image", comment: String(comment.id) }} />
        <button type="submit" className="quiet">Keep note without screenshot</button>
      </PostForm>}
    </figure>}
    <span className="diff-comment-pin" aria-hidden="true" />
    <p>
      {comment.path !== null && <>
        {comment.editorHref !== null
          ? <a className="mono" href={comment.editorHref}>{`${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}</a>
          : <span className="mono">{`${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}</span>}
        {" "}
      </>}
      {comment.note}
    </p>
    <span className="meta">{comment.author} · <WhenText iso={comment.createdAt} /></span>
  </div>;
}

export function RequestChangesSection({ request, className }: { request: BrowserResultRequest; className?: string }) {
  return <div className={className}>
    <h3 className="so-sr-only">What should change?</h3>
    {request.comments.length > 0 && <>
      <p className="meta">Saved for later · {request.comments.length}</p>
      <div className="diff-comments" data-result-notes={request.comments.length}>
        {request.comments.map(one => <RequestCommentRow key={one.id} comment={one} />)}
      </div>
      {request.reviseFromComments !== null && <PostForm
        action={request.reviseFromComments.action}
        className="card revision-from-comments"
      >
        <HiddenInputs fields={{ return: request.reviseFromComments.returnTo, batch: request.reviseFromComments.batch, source: request.reviseFromComments.source, approve: request.reviseFromComments.buildNow ? "1" : "0" }} />
        <div><strong>{plural(request.comments.length, "note", "notes")} ready</strong></div>
        <KButton type="submit" label={request.reviseFromComments.buildNow ? "Send back and build" : "Send back"} />
      </PostForm>}
    </>}
    {request.pastComments.length > 0 && <details className="result-feedback-history">
      <summary>Earlier feedback</summary>
      <div className="diff-comments" data-past-feedback="">
        {request.pastComments.map(one => <RequestCommentRow key={one.id} comment={one} />)}
      </div>
    </details>}
    {request.revisions.map(rev => <p
      key={rev.id}
      className="result-revision"
      data-result-revision={rev.id}
      data-result-revision-approved={rev.approved ? "1" : "0"}
      data-tone={rev.tone}
    >
      <strong>Revision</strong> <a href={`/t/${encodeURIComponent(rev.id)}`}>{rev.title}</a> <span className="meta">· {rev.standing}</span>
    </p>)}
    {request.availability === "signed-out"
      ? <p className="meta">Sign in with a browser session to send it back.</p>
      : request.availability !== "ok"
        ? <p className="meta" data-result-feedback="unavailable">
            {request.availability === "no-diff" ? "This result has no saved diff to attach notes to." : "The saved diff no longer checks out, so notes can't attach to it."}
            {" "}<a href={request.chatHref}>Discuss in chat →</a>
          </p>
        : request.form !== null && <details className="result-request-open result-request-form" open={request.comments.length > 0 ? true : undefined}>
            <summary>What should change?</summary>
            <PostForm
              action={request.form.action}
              className="diff-comment-form"
              id="comment-form"
            >
              <HiddenInputs fields={{ return: request.form.returnTo, batch: request.form.batch, source: request.form.source, tab: request.form.tab, request: request.form.requestToken }} />
              <input type="hidden" data-recorded-requests="" defaultValue={request.form.recordedKeys} />
              <input type="hidden" name="image" />
              <figure className="feedback-image" data-feedback-image="" hidden>
                <img alt="Selected screenshot" hidden />
                <figcaption />
                <button type="button" className="quiet" data-remove-image="">Remove image</button>
              </figure>
              <input type="hidden" name="context" />
              <div className="meta" data-request-context-line="" hidden />
              <textarea
                name="note"
                rows={2}
                maxLength={request.form.noteMaxLength}
                placeholder="Describe the change…"
                aria-label="review comment"
                aria-describedby="comment-note-limit"
                autoFocus={request.form.noted}
              />
              <span className="meta diff-comment-limit" id="comment-note-limit">up to {request.form.noteMaxLength} characters</span>
              <details className="result-pin">
                <summary>Attach to a file or line</summary>
                <div className="diff-comment-target">
                  <label>File<input type="text" name="path" placeholder="src/…" aria-label="file" className="mono" /></label>
                  <label>Line<input type="text" name="line" placeholder="—" aria-label="line" inputMode="numeric" /></label>
                </div>
              </details>
              {request.form.buildNowOnSendBack && <label className="meta result-build-now">
                <input type="checkbox" name="approve" value="1" data-build-now="" defaultChecked /> Build again right away, on the same terms with these notes
              </label>}
              <div className="result-feedback-actions">
                <button type="submit" name="intent" value="revise" data-request-changes="">Send back</button>
                <button type="submit" name="intent" value="note" className="quiet" data-save-feedback="">Save for later</button>
              </div>
            </PostForm>
          </details>}
  </div>;
}

export function LearningSection({ learning, className }: { learning: BrowserResultLearning; className?: string }) {
  const { skillsSnapshot, knowledgeSnapshot, skillTest, learning: lessons } = learning;
  return <div className={className}>
    {learning.contextProblem !== null && <p className="problem" role="alert">{learning.contextProblem}</p>}
    {skillsSnapshot !== null && skillsSnapshot.packages.length > 0 && <details className="skills">
      <summary>Skills supplied ({skillsSnapshot.packages.length})</summary>
      <p className="meta">Exact versions supplied to this run. This does not confirm the agent read or applied them.</p>
      {skillsSnapshot.packages.map(s => <details key={`${s.name}:${s.shaShort}`}>
        <summary>{s.name} · {s.shaShort}</summary>
        <p className="skill-source">{s.source} · {s.shaShort}</p>
        <p>{s.fileCountLabel} · {s.kb} KB</p>
        <pre>{s.skillMd}</pre>
        <details><summary>Package files</summary><ul className="skill-files">{s.files.map(f => <li key={f}>{f}</li>)}</ul></details>
      </details>)}
    </details>}
    {knowledgeSnapshot !== null && <details className="knowledge result-knowledge">
      <summary>Context used</summary>
      <p className="meta">Project knowledge · version {knowledgeSnapshot.revision}{knowledgeSnapshot.inheritedFrom === null ? "" : ` · from run #${knowledgeSnapshot.inheritedFrom}`}</p>
      {knowledgeSnapshot.instructions
        ? <details><summary>Instructions</summary><pre>{knowledgeSnapshot.instructions}</pre></details>
        : <p>No project instructions were supplied.</p>}
      {knowledgeSnapshot.references.map(r => <details key={`${r.title}:${r.path ?? ""}`}>
        <summary>{r.title}</summary>
        {r.path !== null && <p className="meta">{r.path} · {r.sourceRevision}</p>}
        <pre>{r.content}</pre>
      </details>)}
      {knowledgeSnapshot.omitted.length > 0 && <details>
        <summary>Not included ({knowledgeSnapshot.omitted.length})</summary>
        <ul>{knowledgeSnapshot.omitted.map(r => <li key={r.title}>{r.title} — {r.reason}</li>)}</ul>
      </details>}
    </details>}
    {learning.skillTestProblem !== null && <p role="alert">{learning.skillTestProblem}</p>}
    {skillTest !== null && <section className="skills" id="skill-test-feedback">
      <h2>Improve this test</h2>
      {skillTest.sourceRun !== null && <p>Revises test run #{skillTest.sourceRun}.</p>}
      {skillTest.feedback !== null && <details><summary>Feedback for this test</summary><p>{skillTest.feedback}</p></details>}
      {skillTest.revisions.length > 0 && <p>
        {skillTest.revisions.map((id, i) => <Fragment key={id}>{i > 0 && " · "}<a href={`/t/${encodeURIComponent(id)}`}>Test revision {i + 1}</a></Fragment>)}
      </p>}
      {skillTest.canRevise && skillTest.nonce !== null && <PostForm action="/settings/skills/revise">
        <HiddenInputs fields={{ repo: skillTest.repo, run: String(skillTest.run), nonce: skillTest.nonce }} />
        <label>What should change?<textarea name="feedback" required maxLength={500} rows={3} placeholder="Try a clearer action label and explain why it fits the user’s goal." /></label>
        <p className="meta">Creates another report task with this skill version and your feedback. Review its scope before it runs.</p>
        <button>Create revision</button>
      </PostForm>}
    </section>}
    {lessons !== null && lessons.lessons.length > 0 && <details className="learning result-learning">
      <summary>Learned from this task</summary>
      {lessons.lessons.map(l => <article key={l.id} className="card" data-lesson={l.id}>
        <p><strong>{l.observation}</strong></p>
        <p>{l.action}</p>
        <p className="meta">{l.lastIncluded}</p>
        <p className="meta">{l.kindLabel}</p>
        <details>
          <summary>Source and use</summary>
          <p><a href={`/r/${l.source}`}>Result #{l.source}</a> · <a href={`/r/${l.reviewer}`}>Review #{l.reviewer}</a></p>
          <p>{l.metaSummary}</p>
          <ul>{l.evidence.map((one, idx) => <li key={idx}>
            <a href={`/r/${String(one.runId ?? l.source)}/evidence/${one.artifactId}`}>Source #{one.artifactId}</a>
            <blockquote>{one.excerpt}</blockquote>
            <code>{one.sha256}</code>
          </li>)}</ul>
          {l.isProject && <>
            <p className="meta">
              {l.status === "proposed"
                ? "Save permits advisory reuse when enabled and applicable. It does not prove a remedy works."
                : "Disabling affects future runs. Active snapshots, code and approvals stay unchanged."}
            </p>
            {l.status === "proposed" && lessons.canManage && <PostForm action="/settings/learning/change">
              <HiddenInputs fields={{ repo: lessons.repo, identity: lessons.identity, revision: String(lessons.revision), action: "adopt", lesson: l.id, version: String(l.version), sha: l.sha }} />
              <button type="submit">Save lesson</button>
            </PostForm>}
          </>}
        </details>
        {l.isProject && l.status === "adopted" && lessons.canManage && <PostForm action="/settings/learning/change">
          <HiddenInputs fields={{ repo: lessons.repo, identity: lessons.identity, revision: String(lessons.revision), action: "disable", lesson: l.id, version: String(l.version), sha: l.sha }} />
          <button type="submit">Disable lesson</button>
        </PostForm>}
      </article>)}
      <a href={`/settings/learning?repo=${encodeURIComponent(lessons.repo)}`}>Learning settings</a>
    </details>}
  </div>;
}

function CompletionForm({ completion }: { completion: BrowserCompletionForm }) {
  const hidden: Record<string, string | number | null | undefined> = {
    receipt: completion.receipt,
    run: completion.run,
    accept: completion.accept === null ? null : "1",
  };
  return <PostForm action={completion.action} className="card result-complete">
    <HiddenInputs fields={hidden} />
    {completion.accept?.note != null && <>
      <label className="meta" htmlFor={`complete-reason-${completion.run}`}>{ACCEPT_NEEDS_REASON}</label>
      <input type="text" id={`complete-reason-${completion.run}`} name="note" maxLength={500} required placeholder={completion.accept.note} />
    </>}
    {completion.pullRequestTo !== null
      ? <>
          <p className="meta">Finishes the task. A pull request opens on {completion.pullRequestTo} from this exact commit when you ask for one.</p>
          <div className="result-complete-actions">
            <button type="submit" name="publish" value="1" className="min-h-11">Accept and open a pull request</button>
            <button type="submit" className="secondary min-h-11">Accept</button>
          </div>
        </>
      : <>
          <p className="meta">Finishes the task. Checks stay unchanged; nothing is published or deployed.</p>
          <button type="submit" className="min-h-11">Accept</button>
        </>}
  </PostForm>;
}

/** Full native workspace result panel + optional completion form for chat's result host. */
export function WorkspaceResult({ result }: { result: { runId: number; panel: BrowserResultPanel; completion: BrowserCompletionForm | null } }) {
  const { panel, completion } = result;
  const initialTab: BrowserResultTab = panel.tabs.find(t => t.active)?.key ?? "summary";
  const [activeTab, setActiveTab] = useState<BrowserResultTab>(initialTab);
  const canRequest = panel.canRequest;
  const need = panel.need;
  const failed = panel.failed ?? null;
  const status = panel.status;
  const reviewHistory = panel.reviewHistory;

  const renderNeedControl = () => {
    if (need === null) return null;
    if (need.accept != null) {
      return <PostForm action={need.accept.action} className="accept-result">
        <HiddenInputs fields={{ return: need.accept.returnTo, run: need.accept.run }} />
        {need.accept.note !== null && <input type="text" name="note" maxLength={500} required placeholder={need.accept.note} aria-label={need.accept.note} />}
        <button type="submit" data-primary-action="" data-accept-result="" className="min-h-11">{need.label}</button>
      </PostForm>;
    }
    if (need.rebuild != null) {
      return <PostForm action={need.rebuild.action} className="rebuild">
        <button type="submit" data-primary-action="" data-rebuild="" className="min-h-11">{need.label}</button>
      </PostForm>;
    }
    if (need.confirm !== null) {
      return <PostForm action={need.confirm.action} id="recheck-stopped" className="recheck-stopped">
        <HiddenInputs fields={{ return: need.confirm.returnTo, run: need.confirm.run }} />
        <button type="submit" data-primary-action="" className="min-h-11">{need.label}</button>
      </PostForm>;
    }
    return <a className="button-link" href={need.href ?? "#"} data-primary-action="">{need.label}</a>;
  };

  const statusToken = panel.headVerdict?.statusToken ?? "";

  return <>
    <section className="card result-panel" id="result" {...panel.attributes}>
      {panel.back != null && <p className="result-back"><a href={panel.back.href} data-result-back="">← {panel.back.label}</a></p>}
      <FamilyHistory history={panel.history} />
      {failed !== null
        ? <header className="result-head" data-result-failed="">
            <div data-headline-tone="danger">
              <h2 className="status-headline" data-work-status="failed"><i aria-hidden="true" />Failed</h2>
              <p className="status-sentence" data-failure-reason="">{isToolDenied(failed) ? <span data-tool-denied=""><strong>Blocked tool.</strong> {failed.line}</span> : failed.line}</p>
              {(failed.evidence !== null || failed.link !== null) && <p className="meta" data-failure-evidence="">
                {failed.evidence ?? ""}{failed.evidence !== null && failed.link !== null ? " " : ""}
                {failed.link !== null && <a href={failed.link.href} data-failure-log="">{failed.link.label}</a>}
              </p>}
            </div>
          </header>
        : status !== null && panel.showHeadStatus !== false
          ? <header className="result-head">
              <div data-headline-tone={status.tone}>
                <h2 className="status-headline" data-work-status={statusToken}><i aria-hidden="true" />{status.headline}</h2>
                <p className="status-sentence">{status.sentence}</p>
              </div>
            </header>
          : <header className="result-head"><div><h2>{panel.heading}</h2></div></header>}
      {failed === null && <p className="result-summary">{panel.outcome}</p>}
      {panel.headVerdict?.hasCurrentOutcome && panel.headVerdict.status !== null && (
        <div className="verdict" data-current-outcome="" data-headline={panel.headVerdict.status.headline}>
          <StatusDetails status={panel.headVerdict.status} />
          {statusWhyLines(panel.headVerdict.status).map((line, i) => <p key={i} className="status-why meta">{line}</p>)}
        </div>
      )}
      {panel.attention.length > 0 && <div className="result-attention" data-result-attention={panel.attention.length}>
        <ul>{panel.attention.map((one, i) => <li key={i}>{one}</li>)}</ul>
      </div>}
      {panel.youCheck !== null && <div className="result-you-check" data-result-you-check={panel.youCheck.lines.length}>
        <ul>{panel.youCheck.lines.map((one, i) => <li key={i}>{one}</li>)}</ul>
        {panel.youCheck.accept !== null && completion === null && <PostForm action={panel.youCheck.accept.action}>
          <HiddenInputs fields={{ return: panel.youCheck.accept.returnTo, run: panel.youCheck.accept.run }} />
          <button type="submit" data-accept-result="">Accept</button>
        </PostForm>}
      </div>}
      {panel.showPanelAction !== false && need !== null && <div className="result-action" data-result-action="need">
        {renderNeedControl()}
        {canRequest && <a className="result-feedback-link" href="#request-changes">Send back</a>}
      </div>}
      {panel.showPanelAction !== false && panel.summary.details.publication.ciFailing && <div className="result-action" data-result-action="draft-repair">
        <PostForm action={`/r/${result.runId}/draft-repair`}><p className="meta">{SEND_BACK_PUBLISHED}</p><button type="submit">Send back</button></PostForm>
      </div>}
      {reviewHistory !== null && <details className="receipt-history">
        <summary>Review history</summary>
        <p className="receipt-review meta" data-receipt-review={statusToken}>{reviewHistory}</p>
      </details>}
      <nav className="result-tabs" role="tablist" aria-label="result views">
        {panel.tabs.map(tab => {
          const on = tab.key === activeTab;
          return <a
            key={tab.key}
            role="tab"
            href={tab.href}
            data-result-tab={tab.key}
            aria-selected={on ? "true" : "false"}
            tabIndex={on ? 0 : -1}
            onClick={event => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              setActiveTab(tab.key);
            }}
          >
            {tab.label}{tab.count !== "" && <span className="count">{tab.count}</span>}
          </a>;
        })}
      </nav>
      <div className="result-view" role="tabpanel" data-result-view="summary" hidden={activeTab !== "summary"}>
        <SummaryView summary={panel.summary} />
      </div>
      <div className="result-view" role="tabpanel" data-result-view="changes" hidden={activeTab !== "changes"}>
        <ChangesView changes={panel.changes} />
      </div>
      <div className="result-view" role="tabpanel" data-result-view="checks" hidden={activeTab !== "checks"}>
        <ChecksView checks={panel.checks} runId={result.runId} />
      </div>
      {panel.learning !== null && <LearningSection learning={panel.learning} />}
      {panel.request !== null && <section className="result-request" id="request-changes">
        <RequestChangesSection request={panel.request} />
      </section>}
    </section>
    {completion !== null && <CompletionForm completion={completion} />}
  </>;
}
