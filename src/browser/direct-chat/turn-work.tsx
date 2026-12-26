/**
 * Turn work & answer renderer for Direct Chat, built from Lead chat's WorkFold and LiveRow (src/browser/lead-work.tsx).
 * - While working: steps are open in order between words, ending with one live row naming the current step and elapsed time.
 * - Once done: steps (and any intermediate timeline commentary before the final answer) fold into one line
 *   ("Worked for 16s, 7 steps"), while the answer sits plainly below and any failed step stays visible without opening.
 * - Supports optional `turn.timeline` ({ kind: "text", text } | { kind: "tool", id }); without it, renders steps then answer.
 */
import type { ReactNode } from "react";
import { VOCABULARY } from "../../design/vocabulary.js";
import type { BrowserDirectChatTimelineEntry, BrowserDirectChatTool } from "../views/extra-types.js";
import { LiveRow, WorkFold } from "../lead-work.js";
import { KIcon, RowStatusGlyph } from "../ui/kit/index.js";
import {
  formatToolStep,
  isWebSearchTool,
  liveActivityForTurn,
  turnDurationMs,
  workFoldLabel,
  type DirectChatTurnItem,
} from "./helpers.js";
import { DirectChatMarkdown } from "./markdown.js";

function StepRow({ tool, active }: { tool: BrowserDirectChatTool; active: boolean }) {
  const failed = tool.status === "error";
  const label = formatToolStep(tool, active && tool.status === "running");
  const isSearch = isWebSearchTool(tool.name);
  if (failed) {
    return (
      <p className="lc-failed dc-step-failed" data-work-failed="" data-tool-status="error" data-direct-chat-step={tool.id} data-direct-chat-search={isSearch ? "" : undefined}>
        <KIcon mark={VOCABULARY.marks.failed} />
        <span><span>{label}.</span> Failed</span>
      </p>
    );
  }
  return (
    <p className="lc-row dc-step" data-tool-status={tool.status} data-direct-chat-step={tool.id} data-direct-chat-search={isSearch ? "" : undefined}>
      <span className="lc-row-label">{label}</span>
    </p>
  );
}

function FailedStepsList({ tools }: { tools: readonly BrowserDirectChatTool[] }) {
  const failed = tools.filter(t => t.status === "error");
  if (failed.length === 0) return null;
  return (
    <div className="dc-failed-steps">
      {failed.map(tool => <StepRow key={tool.id} tool={tool} active={false} />)}
    </div>
  );
}

function LegacySearchRows({ searches, folded, durationMs }: { searches: readonly string[]; folded: boolean; durationMs: number | null }) {
  if (searches.length === 0) return null;
  const rows = (
    <div className="dc-step-list">
      {searches.map((line, idx) => (
        <p key={idx} className="lc-row dc-step" data-direct-chat-search="">
          <span className="lc-row-label">{line}</span>
        </p>
      ))}
    </div>
  );
  if (!folded) return rows;
  return <WorkFold label={workFoldLabel(searches.length, durationMs)}>{rows}</WorkFold>;
}

/**
 * Split a finished turn's timeline into work items (folded behind "Worked for ...") and final answer text (shown below).
 * If the timeline ends with one or more text entries after the last tool, those trailing text entries form the answer.
 */
function splitFinishedTimeline(timeline: readonly BrowserDirectChatTimelineEntry[]): {
  workEntries: readonly BrowserDirectChatTimelineEntry[];
  finalTexts: string[];
} {
  let lastToolIdx = -1;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    if (timeline[i]!.kind === "tool") { lastToolIdx = i; break; }
  }
  if (lastToolIdx === -1) {
    return {
      workEntries: [],
      finalTexts: timeline.filter((e): e is Extract<BrowserDirectChatTimelineEntry, { kind: "text" }> => e.kind === "text" && e.text.trim() !== "").map(e => e.text),
    };
  }
  const workEntries = timeline.slice(0, lastToolIdx + 1);
  const finalTexts = timeline
    .slice(lastToolIdx + 1)
    .filter((e): e is Extract<BrowserDirectChatTimelineEntry, { kind: "text" }> => e.kind === "text" && e.text.trim() !== "")
    .map(e => e.text);
  return { workEntries, finalTexts };
}

export function TurnWork({
  turn,
  running,
  waiting,
  hydrated,
  paths,
  onOpenFile,
}: {
  turn: DirectChatTurnItem;
  running: boolean;
  waiting?: boolean;
  hydrated: boolean;
  paths: Map<string, number>;
  onOpenFile: (path: string, offset: number) => void;
}) {
  const tools = turn.tools ?? [];
  const searches = turn.searches ?? [];
  const timeline = turn.timeline;
  const durationMs = turnDurationMs(turn);
  const startedAtMs = turn.createdAt ? Date.parse(turn.createdAt) : NaN;
  const liveSince = hydrated && Number.isFinite(startedAtMs) ? startedAtMs : undefined;
  const status = waiting
    ? <p className="lc-row" role="status"><RowStatusGlyph tone="ask" small />{VOCABULARY.groups.you}</p>
    : <LiveRow label={liveActivityForTurn(turn)} since={liveSince} />;

  // The single tool currently represented in LiveRow while running (avoid duplicating it as a plain row right above LiveRow).
  let activeLiveToolId: string | null = null;
  if (running) {
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      if (tools[i]!.status === "running") { activeLiveToolId = tools[i]!.id; break; }
    }
  }

  const toolById = new Map(tools.map(t => [t.id, t] as const));

  // ---- Case 1: Turn carries an ordered `timeline` ----
  if (timeline !== undefined && timeline.length > 0) {
    const referencedToolIds = new Set(timeline.filter((e): e is { kind: "tool"; id: string } => e.kind === "tool").map(e => e.id));
    const extraTools = tools.filter(t => !referencedToolIds.has(t.id));

    if (running) {
      return (
        <div className="dc-turn-work" data-direct-chat-work="open">
          {timeline.map((entry, idx) => {
            if (entry.kind === "text") {
              if (entry.text.trim() === "") return null;
              return <div key={`t-${idx}`} className="lc-body"><DirectChatMarkdown text={entry.text} paths={paths} onOpenFile={onOpenFile} /></div>;
            }
            const tool = toolById.get(entry.id);
            if (!tool || tool.id === activeLiveToolId) return null;
            return <StepRow key={`tool-${tool.id}-${idx}`} tool={tool} active />;
          })}
          {extraTools.filter(t => t.id !== activeLiveToolId).map(tool => <StepRow key={`extra-${tool.id}`} tool={tool} active />)}
          {status}
        </div>
      );
    }

    const { workEntries, finalTexts } = splitFinishedTimeline(timeline);
    const stepCount = workEntries.filter(e => e.kind === "tool" && toolById.has(e.id)).length + extraTools.length;
    const answerText = finalTexts.length > 0 ? finalTexts.join("\n\n") : (workEntries.length === 0 ? turn.assistantText : "");

    const foldedNodes: ReactNode[] = [];
    for (let idx = 0; idx < workEntries.length; idx += 1) {
      const entry = workEntries[idx]!;
      if (entry.kind === "text") {
        if (entry.text.trim() === "") continue;
        foldedNodes.push(<div key={`wt-${idx}`} className="dc-fold-text"><DirectChatMarkdown text={entry.text} paths={paths} onOpenFile={onOpenFile} /></div>);
      } else {
        const tool = toolById.get(entry.id);
        if (tool) foldedNodes.push(<StepRow key={`wtool-${tool.id}-${idx}`} tool={tool} active={false} />);
      }
    }
    for (const tool of extraTools) {
      foldedNodes.push(<StepRow key={`wextra-${tool.id}`} tool={tool} active={false} />);
    }

    return (
      <div className="dc-turn-work" data-direct-chat-work="folded">
        {stepCount > 0 && (
          <div className="lc-work" data-direct-chat-work-fold="">
            <WorkFold label={workFoldLabel(stepCount, durationMs)}>
              <div className="dc-step-list">{foldedNodes}</div>
            </WorkFold>
            <FailedStepsList tools={tools} />
          </div>
        )}
        {answerText.trim() !== "" && (
          <div className="lc-body">
            <DirectChatMarkdown text={answerText} paths={paths} onOpenFile={onOpenFile} />
          </div>
        )}
      </div>
    );
  }

  // ---- Case 2: No `timeline` — steps, then the answer ----
  if (running) {
    const visibleTools = tools.filter(t => t.id !== activeLiveToolId);
    return (
      <div className="dc-turn-work" data-direct-chat-work="open">
        {visibleTools.length > 0 ? (
          <div className="dc-step-list">
            {visibleTools.map(tool => <StepRow key={tool.id} tool={tool} active />)}
          </div>
        ) : (
          <LegacySearchRows searches={searches} folded={false} durationMs={null} />
        )}
        {turn.assistantText.trim() !== "" && (
          <div className="lc-body">
            <DirectChatMarkdown text={turn.assistantText} paths={paths} onOpenFile={onOpenFile} />
          </div>
        )}
        {status}
      </div>
    );
  }

  return (
    <div className="dc-turn-work" data-direct-chat-work="folded">
      {tools.length > 0 ? (
        <div className="lc-work" data-direct-chat-work-fold="">
          <WorkFold label={workFoldLabel(tools.length, durationMs)}>
            <div className="dc-step-list">
              {tools.map(tool => <StepRow key={tool.id} tool={tool} active={false} />)}
            </div>
          </WorkFold>
          <FailedStepsList tools={tools} />
        </div>
      ) : (
        <LegacySearchRows searches={searches} folded durationMs={durationMs} />
      )}
      {turn.assistantText.trim() !== "" && (
        <div className="lc-body">
          <DirectChatMarkdown text={turn.assistantText} paths={paths} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  );
}
