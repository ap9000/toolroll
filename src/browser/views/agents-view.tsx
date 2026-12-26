/** Agents (UI revamp wave B, on the kit): who is working, in one list — Needs you, Working, Not responding, Finished in a window you
 * pick — then, for a person with access to the whole installation, how many computers build (Settings → Computers
 * registers, retires and details them) and which model runs each phase. A row opens that agent's own reading page (/agents?run=N):
 * where it stands with Pause and Stop, its conversation and changes, and one composer — Reply while it asks,
 * otherwise a note that steers it. The page follows the workspace and the opened agent's own room, so it updates in
 * place; forms keep what is being typed. Every act posts to the handler it always had; the server proves it again. */
import { FileOverlap } from "./file-overlap.js";
import { Suspense, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AgentLaneWindow, BrowserAgentDetail, BrowserAgentRow, BrowserAgentsView, BrowserComputer, BrowserComputers, BrowserLivePeek } from "../../browser-workspace.js";
import type { ChipTone } from "../../design/kit.js";
import {
  KActs, KButton, KChip, KComposer, KCount, KDisclose, KDoc, KDocHeader, KEmpty, KGroup, KInfoLine,
  KLinkButton, KNote, KNotice, KOverlay, KPageHeader, KPhoneHeader, KRow, KSeg, KSelect, KSlots, KTabs, KWorkConversation, RowStatusGlyph, usePasswordAsked,
} from "../ui/kit/index.js";
import { useLiveRoom } from "../live.js";
import { useNow, WORKSPACE_NUDGE } from "../live-task.js";
import { FormToken, PostForm } from "../ui/index.js";
import type { ComponentType } from "react";
import { freshDraft, loadDraft, saveDraft, type SteerDraft } from "./steer-composer.js";
import { markAgentSeen, watchAgent } from "../mutation-key.js";
import { pageHeld } from "../navigate.js";

import { elapsedWords } from "./elapsed-words.js";
import { clockWords, HydrationMark, sameDay, useBrowserState, weekdayClockWords } from "../render-env.js";

/** "Running 4 min", or "Ran 25 min · finished 45 min ago": how long it ran, and when it ended, each labelled. */
function timeWords(row: Pick<BrowserAgentRow, "startedAt" | "endedAt">, now: number): string {
  if (row.endedAt === null) return `Running ${elapsedWords(row.startedAt, now)}`;
  const since = now - Date.parse(row.endedAt);
  return `Ran ${elapsedWords(row.startedAt, Date.parse(row.endedAt))} · finished ${since < 60_000 ? "just now" : `${elapsedWords(row.endedAt, now)} ago`}`;
}

const clock = (iso: string): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : clockWords(at);
};
/** A time today as its clock, an older one with its day. */
const when = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  return sameDay(at, now) ? clock(iso) : weekdayClockWords(at);
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Finished and unread are independent. Only a connected worker can report live progress. */
function chipOf({ group, label }: Pick<BrowserAgentRow, "group" | "label">): { word: string; tone: ChipTone } {
  const word = label === "Done" ? "Finished" : label;
  const tone = label === "Failed" ? "failed" : group === "needs-you" ? "ask" : group === "working" ? "live"
    : label === "Done" || label === "No changes" ? "done" : "";
  return { word, tone };
}

function Elapsed({ row }: { row: Pick<BrowserAgentRow, "startedAt" | "endedAt"> }) {
  const now = useNow();
  return <time dateTime={row.endedAt ?? row.startedAt} className="k-num" data-agent-time>{timeWords(row, now)}</time>;
}

/** A command to run, selected whole with one click, and Copy beside it. A refused clipboard says so. */
function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const copy = () => {
    if (navigator.clipboard?.writeText === undefined) { setCopied("failed"); return; }
    void navigator.clipboard.writeText(text).then(() => setCopied("yes"), () => setCopied("failed"));
  };
  return <span className="agents-copy"><code className="k-code">{text}</code><KButton sm label={copied === "yes" ? "Copied" : "Copy command"} onClick={copy} />
    {copied === "failed" && <span className="k-note" role="status">Couldn't copy. Select it and copy it yourself.</span>}</span>;
}

// ---- the list ------------------------------------------------------------------------------------------------------

const WINDOW_MS: Record<AgentLaneWindow, number> = { "30m": 30 * 60_000, "2h": 2 * 60 * 60_000, "24h": 24 * 60 * 60_000 };
const WINDOW_WORDS: Record<AgentLaneWindow, string> = { "30m": "the last 30 minutes", "2h": "the last 2 hours", "24h": "the last 24 hours" };

function AgentListRow({ row }: { row: BrowserAgentRow }) {
  const finished = row.endedAt !== null && row.group !== "needs-you";
  const action = row.group === "needs-you"
    ? row.label === "Question" ? <KLinkButton sm href={row.href} label="Answer" /> : <KLinkButton sm href={`/t/${encodeURIComponent(row.taskId)}`} label="Open task" />
    : finished ? <KLinkButton sm href={`/r/${row.runId}`} label="Open record" /> : <KLinkButton sm href={row.href} label="Watch" />;
  const { word, tone } = chipOf(row);
  const note = row.line ?? (finished && row.diff !== word ? row.diff : null);
  const continues = word !== "Working" && note !== null && note.startsWith(word + " ");
  const line = [continues ? note.slice(word.length + 1) : note, row.agent].filter(Boolean).join(" · ");
  const activity = <span data-agent-line title={row.line ?? undefined}>{line}</span>;
  return <div data-agent-row={row.runId} data-agent-group={row.group}>
    <KRow href={row.href} wait={row.group === "needs-you"} chip={<RowStatusGlyph tone={tone} word={word} />} title={row.title}
      aria-label={row.group === "done" ? `${row.title}, unread` : undefined}
      desc={word === "Working" ? <span data-agent-state={row.label}>{activity}</span>
        : <><span data-agent-state={row.label}><KChip word={word} tone={tone} /></span>{continues ? " " : " · "}{activity}</>}
      meta={<>{row.project && <span>{row.project}</span>}{!row.quiet && <Elapsed row={row} />}{row.diff !== null && !finished && <span className="k-num" data-agent-diff>{row.diff}</span>}</>}
      message={row.fileOverlap && <FileOverlap line={row.fileOverlap} />} action={action} />
  </div>;
}

function Group({ id, label, rows, ink, right }: { id: string; label: ReactNode; rows: readonly BrowserAgentRow[]; ink?: boolean; right?: ReactNode }) {
  return <section data-agent-group-section={id} aria-labelledby={`agents-${id}`}>
    <KGroup id={`agents-${id}`} label={label} count={<KCount n={rows.length} ink={ink === true} />} right={right} />
    {rows.map(row => <AgentListRow key={row.runId} row={row} />)}
  </section>;
}

/** Keep recovery available even when the clipboard is unavailable. */
function OfflineBox({ one }: { one: BrowserComputer }) {
  const now = useNow(30_000);
  return <section data-computer-offline={one.name} className="agents-offline">
    <h2>{one.name} <KChip word="Offline" tone="failed" /></h2>
    <p>Last contact {when(one.heardAt, now)} · Work assigned here stays queued.</p>
    <CopyLine text="toolroll up" />
    <KDisclose summary="How to reconnect">
      Run the command in the project folder on {one.host} and leave it running. If you no longer use this computer,{" "}
      <a className="k-link" href={`/settings/computers?section=builders&open=1&computer=${encodeURIComponent(one.name)}#builders`}>retire it in Settings</a>.
    </KDisclose>
  </section>;
}

/** No computer builds yet: approved tasks wait until one is connected. */
function StartBox() {
  return <div data-computer-none><KSlots status={<h2>No computer is building yet</h2>}
    text="Approved tasks wait until one is connected. On the computer where the project lives, open the project's folder in a terminal and run:"
    acts={<CopyLine text="toolroll up" />} terms="Keep it running. The console alone (toolroll serve) doesn't build." /></div>;
}

/** The computers that build live in Settings → Computers (settings plan F2): register, retire, details and reserved
 * work are there. Agents keeps the count, the way there, and (above) what to do about one that stopped answering;
 * #computers keeps old links landing here. */
function ComputersLink({ computers }: { computers: BrowserComputers }) {
  const taking = computers.list.filter(one => !one.retired && one.state !== "offline").length;
  return <section id="computers" className="agents-sec" aria-labelledby="agents-computers" data-computers>
    <KGroup id="agents-computers" label="Computers that build" count={<KCount n={computers.list.length} />}
      right={<KLinkButton sm variant="ghost" href="/settings/computers?section=builders" label="Manage" />} />
    {computers.list.length === 0 ? <StartBox />
      : <p className="agents-line">{taking === 0 ? "None is taking work now." : `${plural(taking, "computer", "computers")} taking work.`}</p>}
  </section>;
}

const PHASE_WORDS: Record<string, readonly [string, string]> = {
  plan: ["Plan", "Writes the plan you approve"], build: ["Build", "Does the work inside the approved plan"],
  repair: ["Repair", "Fixes a malformed handoff in the same session"], review: ["Review", "Reads the result against the requirements"],
};

function Models({ view }: { view: BrowserAgentsView }) {
  const [open] = useBrowserState(() => false, () => location.hash === "#models");
  const system = view.system ?? null;
  const more = system !== null && (system.workspaces.length > 0 || system.service !== null || system.outbox > 0 || system.external.length > 0);
  return <section id="models" className="agents-sec agents-models" data-agent-phases>
    <KDisclose summary="Model per phase" open={open}>
      <div className="agents-phases">
        {(view.phases ?? []).map(one => <div key={one.phase} className="agents-phase" data-phase={one.phase}>
          <b>{PHASE_WORDS[one.phase]?.[0] ?? one.phase}</b><span className="k-muted">{PHASE_WORDS[one.phase]?.[1] ?? ""}</span>
          {one.model === null ? <span>{one.problem}</span> : <span>{one.model}{one.noDollars && <span className="k-muted"> · reports tokens, not dollars</span>}</span>}
          <span className="k-muted">{one.source}</span>
        </div>)}
        <KNote>Repair always stays on the provider that built; only its model can differ. <a className="k-link" href="/settings/agents">Change in Settings → Agents and models</a></KNote>
      </div>
    </KDisclose>
    {more && system !== null && <KDisclose summary="Workspaces and sync">
      <div className="agents-phases">
        {system.service !== null && <p>{system.service.running ? `The background service is running, since ${clock(system.service.at)}.` : `The background service last ran: ${system.service.built} built, ${system.service.broke} broke · ended ${clock(system.service.at)}.`}</p>}
        {system.workspaces.length > 0 && <ul className="agents-list">{system.workspaces.map(one => <li key={one.name}><span className="k-mono">{one.name}</span><span className="k-muted">{one.branch} · {one.state}</span></li>)}</ul>}
        {system.outbox > 0 && <p>{plural(system.outbox, "notification waits", "notifications wait")} to be delivered.</p>}
        {system.external.map(one => <p key={one.repo}><span className="k-mono">{one.repo}</span> · {one.state}</p>)}
      </div>
    </KDisclose>}
  </section>;
}

function AgentsList({ view, leadsHref }: { view: BrowserAgentsView; leadsHref?: string | undefined }) {
  const now = useNow(30_000);
  const [range, setRange] = useState<AgentLaneWindow>(view.window ?? "24h");
  const choose = (next: string) => {
    const key: AgentLaneWindow = next === "30m" || next === "2h" ? next : "24h";
    setRange(key);
    try { const url = new URL(location.href); if (key === "24h") url.searchParams.delete("window"); else url.searchParams.set("window", key); history.replaceState(history.state, "", url); } catch { /* the address is a convenience */ }
  };
  const rows = view.groups.flatMap(group => group.rows);
  const needs = rows.filter(row => row.group === "needs-you");
  const working = rows.filter(row => row.group === "working");
  const interrupted = rows.filter(row => row.group === "offline" || row.group === "stuck");
  const finished = rows.filter(row => row.endedAt !== null && row.group !== "needs-you" && now - Date.parse(row.endedAt) <= WINDOW_MS[range])
    .sort((a, b) => Number(b.group === "done") - Number(a.group === "done"));
  const offline = (view.computers?.list ?? []).filter(one => one.state === "offline" && !one.retired);
  const seg = <KSeg label="Finished in" current={range} onChange={choose} items={[{ key: "30m", label: "30 min" }, { key: "2h", label: "2 h" }, { key: "24h", label: "24 h" }]} />;
  const links = <><KLinkButton sm variant="ghost" href="/agents?view=live" label="Live view" />{view.terminals === true && <KLinkButton sm variant="ghost" href="/agents/terminals" label="Terminals" />}</>;
  const right = <>{seg}{links}</>;
  return <div className="agents-page" id="agents-view" data-agents-board>
    <KPageHeader title="Agents" ctx="All projects" right={right} />
    <div className="so-inset">
    <KActs>
      {leadsHref && <KLinkButton sm variant="ghost" href={leadsHref} label="Leads" />}
      {view.computers != null && <KLinkButton sm variant="ghost" href="/settings/lead/subagents" label="Subagents" />}
    </KActs>
    {view.computerSaid && <div data-computer-said>{view.computerSaid.tone === "error" ? <KNotice>{view.computerSaid.text}</KNotice> : <KInfoLine>{view.computerSaid.text}</KInfoLine>}</div>}
    {offline.map(one => <OfflineBox key={one.name} one={one} />)}
    {rows.length === 0 && <div data-agents-empty><KEmpty title="No recent agents"
      action={<KLinkButton sm href="/" label="Open Work" />} /></div>}
    {needs.length > 0 && <Group id="needs-you" label="Needs you" rows={needs} ink />}
    {working.length > 0 && <Group id="working" label="Working" rows={working} />}
    {interrupted.length > 0 && <Group id="interrupted" label="Not responding" rows={interrupted} />}
    {rows.length > 0 && <Group id="finished" label={<><span className="k-desk-only">Finished in {WINDOW_WORDS[range]}</span><span className="k-phone-only">Finished</span></>} rows={finished}
      right={<span className="k-phone-only"><KSelect sm aria-label="Finished in" value={range} onChange={event => choose(event.target.value)} items={[["30m", "Last 30 min"], ["2h", "Last 2 h"], ["24h", "Last 24 h"]]} /></span>} />}
    {rows.length > 0 && finished.length === 0 && <p className="agents-none">Nothing finished in {WINDOW_WORDS[range]}.</p>}
    {view.computers != null && <ComputersLink computers={view.computers} />}
    {view.phases != null && <Models view={view} />}
    <div className="agents-line k-phone-only"><KActs>{links}</KActs></div>
    </div>
  </div>;
}

// ---- one agent -----------------------------------------------------------------------------------------------------

/** The changes so far while it runs: the run page's live look at its checkout, every 10 s while open. */
function useLiveChanges(url: string | null, open: boolean): BrowserLivePeek | null {
  const [peek, setPeek] = useState<BrowserLivePeek | null>(null);
  useEffect(() => {
    setPeek(null);
    if (url === null || !open) return;
    const jsonUrl = `${url}${url.includes("?") ? "&" : "?"}format=json`;
    let stopped = false, timer = 0;
    const once = async () => {
      let keepPolling = true;
      try {
        const answer = await fetch(jsonUrl, { cache: "no-store", credentials: "same-origin", redirect: "manual" });
        if (answer.ok && !stopped) {
          const data = await answer.json() as BrowserLivePeek;
          setPeek(data);
          if (data.kind === "note" && data.final) keepPolling = false;
        }
      } catch { /* the next look */ }
      if (!stopped && keepPolling) timer = window.setTimeout(() => void once(), 10_000);
    };
    void once();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [url, open]);
  return peek;
}

function LiveCheckoutDiff({ peek }: { peek: BrowserLivePeek }) {
  if (peek.kind === "note") {
    return <p className="meta" {...(peek.final ? { "data-region-stop": "" } : {})}>{peek.message}</p>;
  }
  if (peek.oversized) {
    return <div className="so-native-region">
      <p className="meta">Best-effort look at {peek.stamp} UTC</p>
      <p className="row">{peek.counts.changed} changed · {peek.counts.deleted} deleted · {peek.counts.added} new · {peek.counts.unchecked} unverified — too much to render live; the final diff will hold the detail</p>
    </div>;
  }
  return <div className="so-native-region">
    <p className="meta">Best-effort look at {peek.stamp} UTC — files can change mid-read</p>
    {peek.empty && <p className="row">nothing has changed against the starting point yet</p>}
    {peek.changed.map((row, index) => <p key={`c-${index}`} className="row mono">~ {row.href ? <a href={row.href}>{row.path}</a> : row.path} <span className="meta">{row.detail}</span></p>)}
    {peek.deleted.map((row, index) => <p key={`d-${index}`} className="row mono">− {row.href ? <a href={row.href}>{row.path}</a> : row.path} <span className="meta">{row.detail}</span></p>)}
    {peek.added.total > 0 && <>
      <p className="meta">New files · {peek.added.total}</p>
      {peek.added.rows.map((row, index) => row.collapsed
        ? <p key={`a-${index}`} className="row mono">+ {row.label} <span className="meta">collapsed names — {plural(row.count, "file", "files")}</span></p>
        : <p key={`a-${index}`} className="row mono">+ {row.label}</p>)}
      {peek.added.omitted > 0 && <p className="meta">…and {peek.added.omitted} more ({peek.added.total} new files total)</p>}
    </>}
    {peek.unchecked.length > 0 && <>
      <p className="meta">Not verified this look — absence above does not mean unchanged:</p>
      {peek.unchecked.map((row, index) => <p key={`u-${index}`} className="row mono">? {row.href ? <a href={row.href}>{row.path}</a> : row.path} <span className="meta">{row.detail}</span></p>)}
    </>}
    {peek.partial !== null && <p className="meta">{peek.partial}</p>}
  </div>;
}

function ChangesPane({ detail, open }: { detail: BrowserAgentDetail; open: boolean }) {
  // Its own tab: the live look at the checkout is read only while the tab is in front.
  const peek = useLiveChanges(detail.peek, open);
  return <div data-agent-changes className="agents-changes">
    {detail.live
      ? detail.peek === null ? <KNote>Output from other computers isn't shown yet.</KNote>
        : peek === null ? <KNote>Looking at the checkout…</KNote>
        : <><LiveCheckoutDiff peek={peek} /><KNote>A live look at its working copy, refreshed every 10 seconds. Not yet a result: the record is sealed when the build ends.</KNote></>
      : detail.files.length === 0 ? <KNote>No saved changes.</KNote>
      : <ul className="agents-files">
        {detail.files.map(file => <li key={file.path}><span className="k-mono" title={file.path}>{file.path}</span>
          <span className="k-num agents-add">{file.added === null ? "" : `+${file.added}`}</span>
          <span className="k-num agents-del">{file.removed === null ? "" : `−${file.removed}`}</span></li>)}
        {detail.filesMore > 0 && <li className="k-muted">{detail.filesMore} more in the result</li>}
      </ul>}
  </div>;
}

/** This running attempt's files, on this computer (cockpit E): the words first, then the path, "Copy the command"
 * (a cd to paste into your own terminal) and Show in Finder. Toolroll launches nothing in them. A phone shows the path. */
export function CheckoutActions({ checkout }: { checkout: NonNullable<BrowserAgentDetail["checkout"]> }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  // A clipboard that isn't there or refuses says so: the command is shown to select by hand instead.
  const copy = () => {
    if (navigator.clipboard?.writeText === undefined) { setCopied("failed"); return; }
    void navigator.clipboard.writeText(checkout.cd).then(() => setCopied("yes"), () => setCopied("failed"));
  };
  return <section aria-label="Its files" className="k-sec agents-checkout" data-agent-checkout>
    <h3>Its files</h3>
    <KNote>These files were written by an agent. Your shell's startup scripts and prompt tools (git status in the prompt, direnv, .envrc) can run code from them when you open a terminal there.</KNote>
    <code className="k-code" data-agent-checkout-path>{checkout.path}</code>
    <div className="k-acts k-desk-only">
      <KButton sm onClick={copy} data-agent-copy-cd label={copied === "yes" ? "Copied" : "Copy the command"} />
      {checkout.reveal !== null && <PostForm action={checkout.reveal} data-agent-reveal><input type="hidden" name="return" value="agents" /><KButton sm type="submit" label="Show in Finder" /></PostForm>}
    </div>
    {copied === "failed" && <div role="status" className="agents-checkout" data-agent-copy-failed>
      <KNote>Couldn't copy. Select the command and copy it yourself:</KNote>
      <code className="k-code">{checkout.cd}</code>
    </div>}
  </section>;
}

/** Pause or Resume, and Stop behind its confirm, for the exact run each names. None asks for a password. */
function Controls({ controls }: { controls: NonNullable<BrowserAgentDetail["controls"]> }) {
  const pause = controls.pause;
  const stop = controls.stop;
  const [stopping, setStopping] = useState<HTMLElement | null>(null);
  return <>
    {pause !== null && (pause.state === "paused"
      ? <PostForm action={pause.action} data-agent-resume>
          <input type="hidden" name="run" value={String(pause.run)} /><input type="hidden" name="request" value={pause.requests[2]} />
          <input type="hidden" name="mode" value="resume" /><input type="hidden" name="return" value="agents" />
          <KButton type="submit" label="Resume" />
        </PostForm>
      : <PostForm action={pause.action} data-agent-pause>
          <input type="hidden" name="run" value={String(pause.run)} /><input type="hidden" name="request" value={pause.requests[0]} />
          <input type="hidden" name="return" value="agents" />
          <KButton type="submit" label="Pause" busy={pause.state === "pausing" ? "Pausing…" : false} disabled={pause.state === "pausing"} />
        </PostForm>)}
    {stop !== null && <>
      <KButton variant="ghost" label={stop.label} aria-haspopup="dialog" data-agent-stop-open={stop.run} onClick={event => setStopping(event.currentTarget)} />
      {stopping !== null && <KOverlay kind="popover" title={`${stop.label}?`} trigger={stopping} onClose={() => setStopping(null)}>
        <p className="k-pop-terms">It ends now and keeps the work so far. The task waits for you: retry it, or change the plan.</p>
        <PostForm action={stop.action} data-agent-stop={stop.run}>
          <input type="hidden" name="run" value={String(stop.run)} /><input type="hidden" name="return" value="agents" />
          <KActs><KButton type="submit" variant="danger" label={stop.label} /><KButton variant="ghost" label="Cancel" data-k-close="" /></KActs>
        </PostForm>
      </KOverlay>}
    </>}
  </>;
}

/** Where the agent stands: the slots box, the same four slots in every state. */
function StatusBox({ detail }: { detail: BrowserAgentDetail }) {
  const now = useNow();
  const controls = detail.canAct && detail.controls != null ? detail.controls : null;
  const acts = controls !== null ? <div className="k-acts" data-agent-controls={controls.send ?? "none"}><Controls controls={controls} /></div> : null;
  if (detail.question !== null) {
    return <KSlots wait status={<><KChip word="Question" tone="ask" /><h2>{detail.agent} asks</h2></>}
      text={<span data-agent-question={detail.question.key}>{detail.question.text}</span>} acts={acts}
      terms={detail.canAct ? "Answer below. It reads your reply at its next check." : "An approver answers it."} />;
  }
  if (detail.live) {
    if (detail.quiet) return <KSlots status={<h2>{detail.label}</h2>} text={<span data-agent-line>{detail.line}</span>}
      acts={acts} terms={controls?.pause?.state === "paused" ? "Paused" : controls?.words} />;
    const paused = controls?.pause?.state === "paused";
    const { word, tone } = paused ? { word: "Paused", tone: "" as const } : chipOf(detail);
    return <KSlots status={<>{word !== "Working" && <KChip word={word} tone={tone} />}<h2>{timeWords(detail, now)}</h2></>}
      text={<span data-agent-line>{detail.line}</span>} acts={acts}
      terms={controls === null ? "" : <span data-agent-capability>{controls.words}</span>} />;
  }
  const { word, tone } = chipOf(detail);
  return <KSlots status={<><KChip word={word} tone={tone} /><h2>{timeWords(detail, now)}</h2></>}
    text={<span data-agent-line>{detail.line ?? detail.diff ?? "It has finished."}</span>}
    acts={<KLinkButton href={detail.open?.href ?? detail.taskHref} label={detail.open ? `Open ${detail.open.label.toLowerCase()}` : "Open task"} />}
    terms={detail.diff ?? ""} />;
}

/** Whether the composer box shows for this agent (so a refusal is said under it, not twice). */
const composes = (detail: BrowserAgentDetail): boolean => detail.canAct
  && (detail.question !== null || (detail.steer !== null && !(detail.live && detail.controls != null && detail.controls.send === null)));

/** The one composer: Reply while the agent asks, otherwise a note that steers it. Neither asks for a password. */
function Composer({ detail }: { detail: BrowserAgentDetail }) {
  const question = detail.question;
  const form = useRef<HTMLFormElement>(null);
  // A steering note's draft survives a refused send (live-conversation.md §6): kept for this run in this tab with its
  // own key, so a double submit files it once. Only that draft's own successful send clears it; editing after a send
  // makes it a new draft with a new key.
  const [draft, setDraft] = useBrowserState<SteerDraft>(() => ({ text: "", key: "", submitted: false }), () => question !== null ? freshDraft() : loadDraft(detail.runId));
  const text = draft.text;
  const setText = (value: string) => setDraft(previous => {
    const next = previous.submitted ? { ...freshDraft(), text: value } : { ...previous, text: value };
    saveDraft(detail.runId, next);
    return next;
  });
  if (!detail.canAct) {
    if (!detail.live) return null;
    return <section className="k-sec agents-steer" aria-label="Send a note"><h3>Send a note</h3>
      <KNote>Your sign-in can watch this agent. Sending it a note takes an approver; ask an operator to change your role in Settings → People and sign-in.</KNote></section>;
  }
  // A running attempt that takes no notes: the box above says why, and nothing here pretends otherwise.
  if (question === null && detail.live && detail.controls != null && detail.controls.send === null) return null;
  // The attempt ended with a note still unsent: it is shown, and can go to the task's next attempt instead.
  if (question === null && detail.steer === null) {
    if (text.trim() === "") return null;
    const discard = () => { saveDraft(detail.runId, { ...freshDraft(), text: "" }); setDraft(freshDraft()); };
    // Kept until the page comes back saying this very draft was sent (loadDraft): a refusal loses nothing.
    return <PostForm action={`${detail.taskHref}/steer`} data-agent-unsent className="k-sec agents-steer">
      <h3>Your note wasn't sent: this attempt ended first</h3>
      <p className="agents-unsent" data-agent-unsent-text>{text}</p>
      <input type="hidden" name="note" value={text} /><input type="hidden" name="after" value={String(detail.runId)} /><input type="hidden" name="key" value={draft.key} />
      <KActs><KButton type="submit" variant="primary" label="Send to the next attempt" /><KButton variant="ghost" label="Discard" onClick={discard} /></KActs>
      <KNote>The task's next attempt reads it before starting. No password needed.</KNote>
    </PostForm>;
  }
  const reply = question !== null;
  // A live agent that is not paused: the note can also stop its turn first and go at once (one request, atomic).
  const pauseAndSend = detail.controls?.pause != null && detail.controls.pause.state === null ? detail.controls.pause : null;
  const words = reply ? "It reads your reply at its next check." : "Notes reach the agent; it answers in the conversation above.";
  return <PostForm ref={form} action={reply ? question.action : detail.steer!.action} data-agent-composer={reply ? "reply" : "steer"} className="k-sec agents-steer"
    onSubmit={event => { if (text.trim() === "") { event.preventDefault(); return; } if (!reply) setDraft(previous => { const sent = { ...previous, submitted: true }; saveDraft(detail.runId, sent); return sent; }); }}>
    <h3>{reply ? `Reply to ${detail.agent}` : `Send a note to ${detail.agent}`}</h3>
    {reply ? <input type="hidden" name="question" value={String(question.id)} />
      : <><input type="hidden" name="return" value="agents" /><input type="hidden" name="run" value={String(detail.steer!.run)} /><input type="hidden" name="key" value={draft.key} />
        {pauseAndSend !== null && <input type="hidden" name="request" value={`steer-${draft.key}`} />}</>}
    <KComposer id={`agent-composer-${detail.runId}`} label={reply ? `Reply to: ${question.text}` : `Send a note to ${detail.agent}`} name={reply ? "answer" : "note"} maxLength={reply ? 1500 : 4000} rows={3}
      value={text} onChange={value => { if (reply) setDraft(previous => ({ ...previous, text: value })); else setText(value); }}
      placeholder={reply ? "Your answer" : "For example: keep the flag off in staging until Wednesday."}
      sendLabel={reply ? "Reply" : "Send note"} onSend={() => form.current?.requestSubmit()} error={detail.said?.tone === "error" ? detail.said.text : null}
      before={!reply && pauseAndSend !== null ? <KButton sm type="submit" formAction={pauseAndSend.action} label="Pause and send" disabled={text.trim() === ""} data-agent-pause-send /> : undefined}
      note={`${words} No password needed.`} />
  </PostForm>;
}

/** The agent's own tabs: its conversation (with the terminal view inside it) and its changes, both kept mounted. */
function AgentTabs({ detail }: { detail: BrowserAgentDetail }) {
  const [tab, setTab] = useState<"conversation" | "changes">("conversation");
  // A password asked on this page (a ceremony, or its popover open) pauses the reader: no request until it is gone.
  const paused = usePasswordAsked();
  return <div className="agents-tabs" data-agent-tabs>
    <KTabs label="Agent" current={tab} onChange={key => setTab(key === "changes" ? "changes" : "conversation")}
      items={[{ key: "conversation", label: "Conversation" }, { key: "changes", label: detail.diff === null ? "Changes" : `Changes · ${detail.diff}` }]} />
    <div role="tabpanel" aria-label="Conversation" hidden={tab !== "conversation"}><KWorkConversation url={detail.transcript} live={detail.live} paused={paused} runId={detail.runId} /></div>
    <div role="tabpanel" aria-label="Changes" hidden={tab !== "changes"}>
      <div className="agents-changes-wrap">
        <ChangesPane detail={detail} open={tab === "changes"} />
        {detail.checkout != null && detail.canAct && <CheckoutActions checkout={detail.checkout} />}
      </div>
    </div>
  </div>;
}

function AgentPage({ detail }: { detail: BrowserAgentDetail }) {
  // The opened agent's own room: a change reads the page again in place; while open, this person is watching it.
  useLiveRoom(detail.room, event => { if (event === "change" || event === "reload") window.dispatchEvent(new Event(WORKSPACE_NUDGE)); });
  // Easy-start C2: viewing is a keyed act, never a page read's side effect: a finished agent opened here is seen; a
  // running one is watched (chat pings hold off) while this page stays open.
  const csrf = useContext(FormToken);
  // Never from a page shown ahead of its own read (navigate.ts): the confirmed page is a fresh mount, and acts then.
  useEffect(() => pageHeld() ? undefined : detail.live ? watchAgent(detail.runId, csrf) : (markAgentSeen(detail.runId, csrf), undefined), [detail.runId, detail.live, csrf]);
  const meta = [detail.project, `run ${detail.runId}`, detail.agent].filter(Boolean).join(" · ");
  const task = detail.task ?? null;
  // A task can still be in its build phase after its worker stops answering.
  const showTaskState = !detail.quiet || task?.tone !== "live";
  return <div className="agents-agent" id="agents-view" data-agent-detail={detail.runId}>
    <KPhoneHeader title={detail.project ?? "Agent"} back="/agents" />
    <KDoc>
      <KDocHeader back={["/agents", "Agents"]} title={detail.title} meta={meta}
        right={<KLinkButton variant="ghost" sm href={detail.taskHref} label="Open task" data-agent-open="Task" />} />
      {detail.said && detail.said.tone === "info" && <div data-agent-said><KInfoLine>{detail.said.text}</KInfoLine></div>}
      {/* A refused send says so under the box that kept the words; anything else, here. */}
      {detail.said && detail.said.tone === "error" && !composes(detail) && <div data-agent-said><KNotice>{detail.said.text}</KNotice></div>}
      <div id="agents-box"><StatusBox detail={detail} /></div>
      <FileOverlap line={detail.fileOverlap} />
      {task !== null && (showTaskState || task.action.href !== detail.taskHref) && <p className="agents-task">
        {showTaskState && <span data-agent-task={task.headline}>The task: <b>{task.headline}</b>. {task.sentence} </span>}
        <a className="k-link" href={task.action.href} data-agent-task-action>{task.action.label}</a>
      </p>}
      <AgentTabs detail={detail} />
      <Composer key={`${detail.runId}:${detail.question?.id ?? "steer"}`} detail={detail} />
    </KDoc>
  </div>;
}

// ---- the Live grid -------------------------------------------------------------------------------------------------

/** `LiveGrid`: the Live grid, handed in by the view host (views/index.tsx), which loads it as its own chunk: this view
 * never imports the loader (lazy-views.tsx), so no chunk imports back into the one that loads it. */
function LivePage({ LiveGrid }: { LiveGrid: ComponentType }) {
  return <div className="agents-page" id="agents-view" data-agents-board>
    <KPageHeader title="Live" back="/agents" ctx="Every running agent — inspect, steer, and view live diffs" right={<KLinkButton sm variant="ghost" href="/agents" label="Back to Agents" />} />
    <div className="agents-live"><Suspense fallback={null}><HydrationMark /><LiveGrid /></Suspense></div>
  </div>;
}

export function AgentsView({ view, LiveGrid, leadsHref }: { view: BrowserAgentsView; LiveGrid: ComponentType; leadsHref?: string | undefined }) {
  if (view.live === true) return <LivePage LiveGrid={LiveGrid} />;
  if (view.selected !== null) return <AgentPage key={view.selected.runId} detail={view.selected} />;
  return <AgentsList view={view} leadsHref={leadsHref} />;
}
